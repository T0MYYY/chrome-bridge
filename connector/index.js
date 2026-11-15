#!/usr/bin/env node
// Chrome Bridge MCP connector
//
// One end speaks MCP (stdio, for any agent that supports MCP); the other reaches the Chrome extension through core.js.
// The extension provides CDP through chrome.debugger, so no --remote-debugging-port is needed
// and the everyday default profile can be controlled directly.
//
// Besides the convenience tools, chrome_cdp / chrome_api / chrome_events cover any CDP method,
// any chrome.* API and any event, so new needs don't require code changes.
//
// Multiple sessions: each agent session starts its own connector on the first free port from 9333.
// The extension scans the whole range and keeps one independent connection per connector. When a session
// ends, its connection drops and the extension releases its debugger attachments and event subscriptions.
//
// Note: stdout belongs to the MCP protocol; all logs must go to stderr.

import fs from 'node:fs/promises';
import path from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createBridge, exitWithParent } from './core.js';

const VERSION = '3.0.0';
const RING = 2000;

const err = (...a) => console.error('[connector]', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------- Network and console records ----------------

const netByTab = new Map(); // tabId -> Map<requestId, rec>
const logByTab = new Map(); // tabId -> rec[]
const chromeEvents = []; // subscribed chrome.* events
const eventWaiters = new Set(); // pending chrome_wait_event calls
let eventSeq = 0;

// Whether an event is the one being waited for: its path matches; with tabId, the arguments mention that tab
// (first argument of tabs.onUpdated, or the tabId field of object arguments as in webNavigation);
// with contains, the serialized arguments include that text (e.g. "complete", "/success")
function eventMatches(ev, w) {
  if (!w.paths.includes(ev.path)) return false;
  const args = Array.isArray(ev.args) ? ev.args : [ev.args];
  if (w.tabId !== undefined) {
    const hit = args.some((x) => x === w.tabId || (x && typeof x === 'object' && (x.tabId === w.tabId || x.id === w.tabId)));
    if (!hit) return false;
  }
  if (w.contains && !JSON.stringify(args).includes(w.contains)) return false;
  return true;
}

function ringPush(arr, item) {
  arr.push(item);
  if (arr.length > RING) arr.shift();
}

function record(tabId, sessionId, method, p, from) {

  if (method.startsWith('Network.')) {
    if (!netByTab.has(tabId)) netByTab.set(tabId, new Map());
    const m = netByTab.get(tabId);
    if (!p.requestId) return;
    // Events of one request can be split between the main and a child session (documents of cross-site iframes
    // start in the parent frame and finish in the child), so merge by requestId only, not per session.
    const key = p.requestId;
    // Skip requests whose start was not seen (sent before attaching): neither URL nor duration is known
    if (!m.has(key) && method !== 'Network.requestWillBeSent') return;
    const rec = m.get(key) || { requestId: p.requestId };
    if (from) rec.from = `${from.type || 'child'} ${String(from.url || '').slice(0, 70)}`;
    switch (method) {
      case 'Network.requestWillBeSent':
        rec.url = p.request?.url;
        rec.method = p.request?.method;
        rec.type = p.type;
        rec.startedAt = p.timestamp;
        break;
      case 'Network.responseReceived':
        rec.status = p.response?.status;
        rec.mimeType = p.response?.mimeType;
        rec.fromCache = p.response?.fromDiskCache || false;
        break;
      case 'Network.loadingFinished':
        rec.done = true;
        rec.bytes = p.encodedDataLength;
        if (rec.startedAt) rec.durationMs = Math.round((p.timestamp - rec.startedAt) * 1000);
        break;
      case 'Network.loadingFailed':
        rec.done = true;
        // Blocked requests have an empty errorText; the reason is in blockedReason
        rec.failed = p.errorText || (p.blockedReason ? 'blocked: ' + p.blockedReason : 'failed');
        if (p.canceled) rec.canceled = true;
        if (rec.startedAt) rec.durationMs = Math.round((p.timestamp - rec.startedAt) * 1000);
        break;
      default:
        return;
    }
    m.set(key, rec);
    if (m.size > RING) m.delete(m.keys().next().value);
    return;
  }

  if (!logByTab.has(tabId)) logByTab.set(tabId, []);
  const logs = logByTab.get(tabId);
  const tag = from ? { from: `${from.type || 'child'} ${String(from.url || '').slice(0, 70)}` } : {};

  if (method === 'Runtime.consoleAPICalled') {
    ringPush(logs, {
      kind: 'console',
      level: p.type,
      ...tag,
      text: (p.args || [])
        .map((a) => (a.value !== undefined ? String(a.value) : a.description || a.type))
        .join(' ')
        .slice(0, 800),
    });
  } else if (method === 'Log.entryAdded') {
    ringPush(logs, {
      kind: 'log',
      level: p.entry?.level,
      ...tag,
      text: String(p.entry?.text || '').slice(0, 800),
      url: p.entry?.url,
    });
  } else if (method === 'Runtime.exceptionThrown') {
    ringPush(logs, {
      kind: 'exception',
      level: 'error',
      ...tag,
      text: String(p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || 'unknown exception').slice(0, 800),
    });
  }
}

const bridge = createBridge({
  name: 'chrome-bridge',
  version: VERSION,
  onCdpEvent: record,
  onChromeEvent: (ev) => {
    ev = { ...ev, seq: ++eventSeq };
    ringPush(chromeEvents, ev);
    for (const w of eventWaiters) if (eventMatches(ev, w)) w.resolve(ev);
  },
});
const { callExt, cdp } = bridge;

const READY_RANK = { loading: 0, interactive: 1, complete: 2 };

async function waitReadyState(tabId, want, timeoutMs) {
  const t0 = Date.now();
  let last = 'unknown';
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await cdp(tabId, 'Runtime.evaluate', { expression: 'document.readyState', returnByValue: true });
      last = r?.result?.value || last;
      if ((READY_RANK[last] ?? -1) >= READY_RANK[want]) return { reached: last, elapsedMs: Date.now() - t0 };
    } catch {}
    await sleep(200);
  }
  return { reached: last, timedOut: true, elapsedMs: Date.now() - t0 };
}

// ---------------- MCP tools ----------------

const tabIdProp = { type: 'number', description: 'Tab id, from chrome_tabs' };

const TOOLS = [
  {
    name: 'chrome_tabs',
    description:
      'List all Chrome tabs (tabId, windowId, title, URL, incognito). attached: whether this session has the debugger attached; ' +
      'otherSessions > 0: another agent session is working in this tab, leave it alone.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'chrome_status',
    description: "Show the bridge status: this session's agent identity, pairing state (with the pairing code while unpaired), port, and all connected agent sessions.",
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'chrome_new_tab',
    description:
      'Open a new tab and return its tabId. Without windowId it always opens in a normal (non-incognito) window; pass windowId for a specific window (e.g. an incognito one created with chrome_api).',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Default about:blank' },
        active: { type: 'boolean', description: 'Bring the tab to the front, default true' },
        windowId: { type: 'number' },
      },
    },
  },
  {
    name: 'chrome_close_tab',
    description: 'Close a tab.',
    inputSchema: { type: 'object', properties: { tabId: tabIdProp }, required: ['tabId'] },
  },
  {
    name: 'chrome_navigate',
    description:
      'Navigate a tab to a URL. Attaches the debugger first, so network and console records are complete from the first byte (including cross-site iframes). ' +
      'Returns the readyState actually reached.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: tabIdProp,
        url: { type: 'string' },
        waitFor: {
          type: 'string',
          enum: ['none', 'interactive', 'complete'],
          description: 'readyState to wait for, default interactive',
        },
        timeoutMs: { type: 'number', description: 'Maximum wait for readyState, default 15000' },
        waitMs: { type: 'number', description: 'Extra milliseconds to wait afterwards, max 300000' },
      },
      required: ['tabId', 'url'],
    },
  },
  {
    name: 'chrome_eval',
    description: "Run JavaScript in the page's context and return the result. Top-level await works. The result must be JSON-serializable.",
    inputSchema: {
      type: 'object',
      properties: {
        tabId: tabIdProp,
        expression: { type: 'string', description: 'The value of the last expression is returned' },
      },
      required: ['tabId', 'expression'],
    },
  },
  {
    name: 'chrome_screenshot',
    description: 'Take a screenshot of a tab, returned as PNG.',
    inputSchema: {
      type: 'object',
      properties: { tabId: tabIdProp, fullPage: { type: 'boolean', description: 'Capture the full page; by default only the visible area' } },
      required: ['tabId'],
    },
  },
  {
    name: 'chrome_network',
    description:
      'Read the network requests recorded for a tab, including those of cross-site iframes and workers (marked with "from"). ' +
      'Recording starts when the debugger is attached: to see a full page load, use chrome_navigate first.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: tabIdProp,
        urlPattern: { type: 'string', description: 'Only requests whose URL contains this text' },
        onlyPending: { type: 'boolean', description: 'Only requests that have not finished' },
        sort: {
          type: 'string',
          enum: ['slowest', 'earliest', 'latest'],
          description: 'Default slowest (longest first; unfinished ones count by time waited so far)',
        },
        limit: { type: 'number', description: 'Default 40' },
      },
      required: ['tabId'],
    },
  },
  {
    name: 'chrome_console',
    description: 'Read the console output, logs and uncaught exceptions recorded for a tab (including iframes and workers).',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: tabIdProp,
        pattern: { type: 'string', description: 'Only entries matching this regular expression' },
        limit: { type: 'number', description: 'Default 50' },
      },
      required: ['tabId'],
    },
  },
  {
    name: 'chrome_detach',
    description:
      "Detach this session's debugger from a tab. The yellow bar goes away unless another session still uses the tab; " +
      "in that case only this session's hold is released and the other is not affected (stillUsedBy is the number of sessions still using it).",
    inputSchema: { type: 'object', properties: { tabId: tabIdProp }, required: ['tabId'] },
  },
  {
    name: 'chrome_cdp',
    description:
      'Generic: send any Chrome DevTools Protocol method to a tab or any target and return the raw result. ' +
      'Examples: Network.setBlockedURLs, Emulation.setCPUThrottlingRate, Input.dispatchMouseEvent, ' +
      'Tracing.start, Page.addScriptToEvaluateOnNewDocument. Pass sessionId to address a child session (OOPIF).',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: tabIdProp,
        targetId: { type: 'string', description: 'Attach to a target instead of a tab (see chrome_targets)' },
        sessionId: { type: 'string', description: 'Send to a child session' },
        method: { type: 'string', description: 'CDP method, e.g. Network.setBlockedURLs' },
        params: { type: 'object', description: 'CDP parameters' },
      },
      required: ['method'],
    },
  },
  {
    name: 'chrome_targets',
    description: 'List all debuggable targets (pages, iframes, service workers, extension backgrounds...) with their targetId.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'chrome_api',
    description:
      'Generic: call any chrome.* extension API; path is the part after "chrome.". ' +
      'Examples: windows.create [{"incognito":true}], cookies.getAll [{"domain":"example.com"}], ' +
      'browsingData.remove, extension.isAllowedIncognitoAccess []. If path is a property rather than a function, its value is returned.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'e.g. windows.create' },
        args: { type: 'array', description: 'Array of arguments, default []' },
      },
      required: ['path'],
    },
  },
  {
    name: 'chrome_events',
    description:
      'Generic: subscribe to, unsubscribe from or read any chrome.* event, e.g. tabs.onUpdated, webNavigation.onCompleted, ' +
      'webRequest.onErrorOccurred. Subscriptions belong to this session: restored when the extension reconnects, removed when the session ends.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['subscribe', 'unsubscribe', 'list', 'read', 'clear'] },
        path: { type: 'string', description: 'Required for subscribe/unsubscribe; optional filter for read' },
        limit: { type: 'number', description: 'For read: how many of the latest events to return, default 50' },
      },
      required: ['action'],
    },
  },
  {
    name: 'chrome_wait_event',
    description:
      'Wait until a chrome.* event happens: returns at once on a match, or {timeout:true}. Use it instead of polling when you can\'t know ' +
      'when something finishes, e.g. the user solving a CAPTCHA, logging in or submitting. Subscribes to the paths automatically. Only events after the call count. ' +
      'Typical: path=["tabs.onUpdated","webNavigation.onCompleted"] + tabId, optionally narrowed with contains (e.g. "complete", "success").',
    inputSchema: {
      type: 'object',
      properties: {
        path: { description: 'Event path, a string or an array, e.g. "tabs.onUpdated"' },
        tabId: { type: 'number', description: 'Only events of this tab (optional)' },
        contains: { type: 'string', description: 'Text the serialized event arguments must contain (optional)' },
        timeout: { type: 'number', description: 'Milliseconds, default 300000, max 600000' },
      },
      required: ['path'],
    },
  },
  {
    name: 'chrome_wait',
    description: 'Wait a number of milliseconds (max 300000), e.g. for something asynchronous on the page to finish.',
    inputSchema: { type: 'object', properties: { ms: { type: 'number' } }, required: ['ms'] },
  },
];

// ---------------- Saving to a file ----------------
// With saveTo the result goes straight to a file and the agent only sees its size: keeps large data out of the context and secrets out of the conversation.

const SAVE_TO = {
  type: 'string',
  description: 'Absolute path. Writes the result to this new file (readable only by the user; fails if it exists) and returns only its size, not the content',
};
for (const t of TOOLS) {
  if (['chrome_eval', 'chrome_screenshot', 'chrome_network', 'chrome_console', 'chrome_cdp', 'chrome_api'].includes(t.name)) {
    t.inputSchema.properties.saveTo = SAVE_TO;
  }
}

// Runs in the page: binary objects can only be passed out as base64
const TO_PLAIN = `async function () {
  const v = this instanceof Response ? await this.blob() : this;
  if (!(v instanceof Blob || v instanceof ArrayBuffer || ArrayBuffer.isView(v))) return { json: v };
  const url = await new Promise((ok, no) => {
    const r = new FileReader();
    r.onload = () => ok(r.result);
    r.onerror = () => no(r.error);
    r.readAsDataURL(new Blob([v]));
  });
  return { base64: url.slice(url.indexOf(',') + 1) };
}`;

const evaluated = (r) => {
  if (r?.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r?.result;
};

async function bytesOf(name, a) {
  if (name === 'chrome_eval') {
    let v = evaluated(await cdp(a.tabId, 'Runtime.evaluate', { expression: a.expression, awaitPromise: true, allowUnsafeEvalBlockedByCSP: true }));
    if (v?.objectId) {
      const call = { objectId: v.objectId, functionDeclaration: TO_PLAIN, returnByValue: true, awaitPromise: true };
      const plain = evaluated(await cdp(a.tabId, 'Runtime.callFunctionOn', call)).value;
      if (plain.base64 !== undefined) return Buffer.from(plain.base64, 'base64');
      v = { value: plain.json };
    }
    return Buffer.from(typeof v?.value === 'string' ? v.value : JSON.stringify(v?.value ?? null, null, 1));
  }
  const [c] = (await dispatch(name, a)).content;
  if (c.type === 'image') return Buffer.from(c.data, 'base64');
  if (name === 'chrome_cdp') {
    const r = JSON.parse(c.text);
    if (r && 'base64Encoded' in r) return Buffer.from(r.body ?? r.data, r.base64Encoded ? 'base64' : 'utf8');
    if (['Page.captureScreenshot', 'Page.printToPDF'].includes(a.method) && r?.data) return Buffer.from(r.data, 'base64');
  }
  return Buffer.from(c.text);
}

async function save(name, { saveTo, ...a }) {
  if (!path.isAbsolute(saveTo)) throw new Error('saveTo must be an absolute path');
  // Claim the file before running: if it can't be saved, nothing with side effects should happen
  const file = await fs.open(saveTo, 'wx', 0o600).catch((e) => {
    throw new Error(e.code === 'EEXIST' ? `${saveTo} already exists and will not be overwritten` : `Cannot write ${saveTo}: ${e.code}`);
  });
  try {
    const bytes = await bytesOf(name, a);
    await file.writeFile(bytes);
    await file.close();
    return text({ saved: saveTo, bytes: bytes.length });
  } catch (e) {
    await file.close().catch(() => {});
    await fs.rm(saveTo, { force: true });
    throw e;
  }
}

const text = (v) => ({
  content: [{ type: 'text', text: typeof v === 'string' ? v : JSON.stringify(v, null, 1) }],
});

async function dispatch(name, a = {}) {
  switch (name) {
    case 'chrome_tabs':
      return text(await callExt('tabs.list'));

    case 'chrome_status':
      return text(await bridge.status());

    case 'chrome_new_tab':
      return text(await callExt('tabs.create', { url: a.url, active: a.active, windowId: a.windowId }));

    case 'chrome_close_tab':
      return text(await callExt('tabs.close', { tabId: a.tabId }));

    case 'chrome_navigate': {
      await callExt('cdp.attach', { tabId: a.tabId });
      netByTab.delete(a.tabId);
      logByTab.delete(a.tabId);
      await cdp(a.tabId, 'Page.navigate', { url: a.url });
      const want = a.waitFor || 'interactive';
      const state = want === 'none' ? { reached: 'not waited' } : await waitReadyState(a.tabId, want, a.timeoutMs || 15000);
      if (a.waitMs) await sleep(Math.min(a.waitMs, 300000));
      return text({ navigated: a.url, waitFor: want, ...state });
    }

    case 'chrome_eval': {
      const r = await cdp(a.tabId, 'Runtime.evaluate', {
        expression: a.expression,
        returnByValue: true,
        awaitPromise: true,
        allowUnsafeEvalBlockedByCSP: true,
      });
      if (r?.exceptionDetails) {
        return text({ error: r.exceptionDetails.exception?.description || r.exceptionDetails.text });
      }
      return text(r?.result?.value ?? null);
    }

    case 'chrome_screenshot': {
      const r = await cdp(
        a.tabId,
        'Page.captureScreenshot',
        a.fullPage ? { format: 'png', captureBeyondViewport: true } : { format: 'png' }
      );
      if (!r?.data) return text({ error: 'Screenshot failed' });
      return { content: [{ type: 'image', data: r.data, mimeType: 'image/png' }] };
    }

    case 'chrome_network': {
      const m = netByTab.get(a.tabId);
      if (!m || m.size === 0) {
        return text({ hint: 'Nothing recorded yet. Requests are only collected once the debugger is attached: navigate with chrome_navigate first.' });
      }
      const nowTs = Math.max(0, ...[...m.values()].map((r) => r.startedAt || 0));
      let list = [...m.values()].map((r) =>
        r.done ? r : { ...r, pending: true, waitedMs: r.startedAt ? Math.round((nowTs - r.startedAt) * 1000) : null }
      );
      if (a.urlPattern) list = list.filter((r) => (r.url || '').includes(a.urlPattern));
      if (a.onlyPending) list = list.filter((r) => !r.done);
      const sort = a.sort || 'slowest';
      if (sort === 'slowest') list.sort((x, y) => (y.durationMs ?? y.waitedMs ?? 0) - (x.durationMs ?? x.waitedMs ?? 0));
      else if (sort === 'earliest') list.sort((x, y) => (x.startedAt || 0) - (y.startedAt || 0));
      else list.sort((x, y) => (y.startedAt || 0) - (x.startedAt || 0));
      return text({
        total: m.size,
        pending: [...m.values()].filter((r) => !r.done).length,
        requests: list.slice(0, a.limit || 40),
      });
    }

    case 'chrome_console': {
      let list = logByTab.get(a.tabId) || [];
      if (a.pattern) {
        const re = new RegExp(a.pattern, 'i');
        list = list.filter((r) => re.test(r.text || ''));
      }
      return text({ total: list.length, entries: list.slice(-(a.limit || 50)) });
    }

    case 'chrome_detach':
      return text(await callExt('cdp.detach', { tabId: a.tabId }));

    case 'chrome_cdp': {
      const params = { cdpMethod: a.method, cdpParams: a.params || {} };
      if (a.tabId !== undefined) params.tabId = a.tabId;
      else if (a.targetId !== undefined) params.targetId = a.targetId;
      else throw new Error('tabId or targetId is required');
      if (a.sessionId) params.sessionId = a.sessionId;
      return text(await callExt('cdp.send', params));
    }

    case 'chrome_targets':
      return text(await callExt('cdp.targets'));

    case 'chrome_api':
      return text(await callExt('api.call', { path: a.path, args: a.args || [] }));

    case 'chrome_events': {
      switch (a.action) {
        case 'subscribe':
          return text(await bridge.subscribe(a.path));
        case 'unsubscribe':
          return text(await bridge.unsubscribe(a.path));
        case 'list':
          return text(await callExt('events.list'));
        case 'clear':
          chromeEvents.length = 0;
          return text({ cleared: true });
        case 'read': {
          const list = a.path ? chromeEvents.filter((e) => e.path === a.path) : chromeEvents;
          return text({ total: list.length, events: list.slice(-(a.limit || 50)) });
        }
        default:
          throw new Error('Unknown action: ' + a.action);
      }
    }

    case 'chrome_wait_event': {
      const paths = (Array.isArray(a.path) ? a.path : [a.path]).filter(Boolean).map(String);
      if (!paths.length) throw new Error('path is required');
      for (const p of paths) await bridge.subscribe(p); // subscribing twice is harmless
      const timeout = Math.min(Math.max(1000, a.timeout || 300000), 600000);
      const started = Date.now();
      const w = { paths, tabId: a.tabId, contains: a.contains };
      const ev = await new Promise((resolve) => {
        const t = setTimeout(() => resolve(null), timeout);
        w.resolve = (e) => { clearTimeout(t); resolve(e); };
        eventWaiters.add(w);
      }).finally(() => eventWaiters.delete(w));
      const waited = Date.now() - started;
      return text(ev ? { matched: true, waited, event: ev } : { timeout: true, waited });
    }

    case 'chrome_wait': {
      const ms = Math.min(Math.max(0, a.ms || 0), 300000);
      await sleep(ms);
      return text({ waited: ms });
    }

    default:
      throw new Error('Unknown tool: ' + name);
  }
}

const INSTRUCTIONS = `Controls the Chrome the user works in every day (default profile, with their extensions and logins), through chrome.debugger in the local Chrome Bridge extension.
This is the user's real browser, in use right now: don't close or reload their tabs. When you need a page, open your own with chrome_new_tab and close it with chrome_close_tab when done.
If you need the user's cooperation (keep a tab in front, leave the mouse alone...), explain it before you start.

Basics:
1. Get a tabId from chrome_tabs, or open a tab with chrome_new_tab (active:false opens it in the background without disturbing the user).
2. To record a full page load (network/console, including cross-site iframes and workers), use chrome_navigate: it attaches the debugger before navigating. Requests made before attaching can't be seen.
3. chrome_eval runs JS in the page; chrome_network / chrome_console read the records; chrome_screenshot takes a screenshot.
4. While the debugger is attached, Chrome shows a yellow bar at the top; remove it with chrome_detach when done.

Advanced:
- Inject code before anything else runs: chrome_cdp Page.addScriptToEvaluateOnNewDocument, then chrome_navigate.
- Look inside a cross-site iframe: find its targetId with chrome_targets, then chrome_cdp {targetId, method:"Runtime.evaluate"}.
- Block requests for comparison: chrome_cdp Network.setBlockedURLs (affects subresources and fetch/XHR, not top-level navigation).
- Incognito window: chrome_api windows.create [{"incognito":true, "focused":false}] returns a windowId, then chrome_new_tab {windowId}; when done, chrome_api windows.remove [windowId].
- Any chrome.* API or event: chrome_api / chrome_events.
- To wait, use chrome_wait instead of a shell.
- To download a file, or when the result is large or secret (keys etc.), pass saveTo: it goes straight to a file and you only see its size. For binary files, have chrome_eval return a fetch() result or a Blob.
- When the user has to do something in a tab (CAPTCHA, login, submit), wait with chrome_wait_event instead of polling.

Multiple sessions:
- Several agent sessions may use the same Chrome at once without taking over from each other. Tabs with otherSessions > 0 in chrome_tabs are in use by another session: don't touch them.
- chrome_detach only releases this session's hold; when a session ends, its attachments and event subscriptions are released automatically.
- On "Extension not connected", check this session's port and the connected sessions with chrome_status.

Pairing:
- Each agent has to be paired once by the user, on first use: a tool returns an 8-character pairing code. Give it to the user exactly as is and ask them to click the Chrome Bridge icon in Chrome's toolbar and enter it. Retry once they say it's done.
- Don't try to complete the pairing yourself, and don't keep calling tools to get new codes.`;

const server = new Server(
  { name: 'chrome-bridge', version: VERSION },
  { capabilities: { tools: {} }, instructions: INSTRUCTIONS }
);

server.oninitialized = () => {
  bridge.setClientInfo(server.getClientVersion());
};

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  try {
    const { name, arguments: a = {} } = req.params;
    return await (a.saveTo ? save : dispatch)(name, a);
  } catch (e) {
    return { isError: true, content: [{ type: 'text', text: 'Failed: ' + String((e && e.message) || e) }] };
  }
});

await server.connect(new StdioServerTransport());
err('MCP connector started');
exitWithParent();
