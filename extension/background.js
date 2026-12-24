// Chrome Bridge — service worker
//
// Connects to the local MCP connectors over WebSocket. Three generic entry points, so new needs don't require changes here:
//   cdp.*     any Chrome DevTools Protocol method (through chrome.debugger, no debugging port)
//   api.call  any chrome.* extension API
//   events.*  subscribe to any chrome.* event and forward it to the connector
// Plus a few tabs.* conveniences.
//
// Multiple sessions: each agent session has its own connector on one port from 9333 up.
// We scan the whole range and keep one connection (conn) per connector. Results go back on the connection the
// command came from; debugger attachments and event subscriptions are counted per conn, so when a session
// detaches or exits, only its own share is released and tabs used by other sessions stay attached.
//
// Authentication (see protocol.js / session.js): every connection starts with a mutual signed handshake and an
// encrypted channel. Only commands from paired agents run. An unpaired connector can only ask to be paired; the user
// confirms by typing the code shown by the agent into the popup. Once paired, an agent's later sessions need no code.
//
// Attaching to a tab turns on Target.setAutoAttach (flatten): child sessions of cross-site iframes (OOPIF)
// and workers are attached automatically with Network/Runtime/Log enabled, and their events are forwarded
// with a sessionId. Otherwise the main session would never see those requests.

import * as P from './protocol.js';
import { ExtensionSide } from './session.js';
import { loadLang } from './i18n.js';

const BASE_PORT = 9333;
const PORT_SPAN = 20; // must match PORT_SPAN in the connector's core.js
const SCAN_MS = 1000;
const PROBE_TIMEOUT_MS = 800;
const FOREIGN_RETRY_MS = 30000; // some other program uses this port: don't bother it often
const HANDSHAKE_MS = 5000;
const KEEPALIVE_MS = 20000; // extension API calls and WebSocket messages reset the service worker's 30-second idle timer
const PROTOCOL_VERSION = '1.3';
const TAB_DOMAINS = ['Page', 'Runtime', 'Network', 'Log'];
const CHILD_DOMAINS = ['Runtime', 'Network', 'Log'];

const conns = new Map(); // port -> conn { port, ws, side, ready, pending, info }
const retryAt = new Map(); // port -> time before which the port is not probed again
const probing = new Set(); // ports being probed
const attached = new Map(); // key -> { d, owners: Set<conn> }
const attaching = new Map(); // key -> Promise, avoids attaching twice at once
const subscriptions = new Map(); // 'tabs.onUpdated' -> { ev, listener, conns: Set<conn> }

const log = (...a) => console.log('[bridge]', ...a);

// ---------- Serialization ----------
// chrome.* results may contain functions or ArrayBuffers; turn them into something JSON can hold.

function toJSONSafe(v, depth = 0) {
  if (v === undefined) return null;
  if (typeof v === 'function') return '[function]';
  if (v === null || typeof v !== 'object') return v;
  if (depth > 10) return '[depth-limit]';
  if (v instanceof ArrayBuffer) return { __arrayBuffer: v.byteLength };
  if (Array.isArray(v)) return v.map((x) => toJSONSafe(x, depth + 1));
  const out = {};
  for (const k of Object.keys(v)) out[k] = toJSONSafe(v[k], depth + 1);
  return out;
}

// ---------- Identity and trust ----------
// The extension's signing key is non-extractable and lives in IndexedDB (chrome.storage can't hold a CryptoKey).
// The trust list is in chrome.storage.local: connector public keys of paired agents, and revoked ones.

function kv(mode, fn) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('chrome-bridge', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('kv');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const req = fn(open.result.transaction('kv', mode).objectStore('kv'));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    };
  });
}

const identityReady = (async () => {
  let id = await kv('readonly', (st) => st.get('identity'));
  if (!id) {
    const kp = await P.newSigningKey(false);
    id = { sk: kp.privateKey, pub: await P.exportPub(kp.publicKey) };
    await kv('readwrite', (st) => st.put(id, 'identity'));
  }
  return id;
})();

const trust = { agents: {}, revoked: [] };
const trustReady = chrome.storage.local.get(['agents', 'revoked']).then((d) => {
  trust.agents = d.agents || {};
  trust.revoked = d.revoked || [];
});
const saveTrust = () => chrome.storage.local.set({ agents: trust.agents, revoked: trust.revoked.slice(-200) });
const trustOf = (pub) => (trust.revoked.includes(pub) ? 'revoked' : trust.agents[pub] ? 'trusted' : null);

// ---------- Connections ----------

function send(conn, obj) {
  if (conn.ready) conn.side.send(obj).catch(() => {});
}

// Discovery: probe with plain HTTP and only open a WebSocket once a connector is confirmed.
// Chrome throttles WebSockets after repeated failures (measured: after one round of 20 failed ports, new
// connections were delayed 7-26 seconds). Refused fetches aren't throttled, and a refusal on a local port
// takes only milliseconds.
function scan() {
  const now = Date.now();
  for (let port = BASE_PORT; port < BASE_PORT + PORT_SPAN; port++) {
    if (conns.has(port) || probing.has(port) || now < (retryAt.get(port) || 0)) continue;
    probe(port);
  }
}

async function probe(port) {
  probing.add(port);
  try {
    const r = await fetch(`http://127.0.0.1:${port}/chrome-bridge`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    const info = await r.json().catch(() => null);
    if (info?.bridge === 'chrome-bridge' && info.protocol === P.PROTOCOL) await open(port);
    else retryAt.set(port, Date.now() + FOREIGN_RETRY_MS);
  } catch {
    // nobody listening: try again next round
  } finally {
    probing.delete(port);
  }
}

async function open(port) {
  const identity = await identityReady;
  await trustReady;
  if (conns.has(port)) return;
  let ws;
  try {
    ws = new WebSocket(`ws://127.0.0.1:${port}`);
  } catch {
    return retryAt.set(port, Date.now() + 2000);
  }
  ws.binaryType = 'arraybuffer';
  const conn = { port, ws, side: null, ready: false, pending: false, info: {} };
  conns.set(port, conn);
  // Time limit for the handshake: the port may belong to an impostor or a stuck program
  const handshake = setTimeout(() => !conn.ready && !conn.pending && ws.close(), HANDSHAKE_MS);

  conn.side = new ExtensionSide(
    // close without a reason: browsers throw if it is longer than 123 bytes
    { sendText: (d) => ws.send(d), sendBinary: (d) => ws.send(d), close: (code) => ws.close(code) },
    {
      identity,
      trustOf,
      onTrusted: (pub, info) => {
        trust.agents[pub] = { ...(info.agent || {}), cwd: info.cwd, pairedAt: Date.now(), lastSeen: Date.now() };
        saveTrust();
      },
      onReady: () => {
        clearTimeout(handshake);
        conn.ready = true;
        conn.pending = false;
        conn.info = conn.side.info;
        retryAt.delete(port);
        const a = trust.agents[conn.side.sC];
        if (a) {
          a.lastSeen = Date.now();
          if (conn.info.agent?.client) a.client = conn.info.agent.client;
          saveTrust();
        }
        log('session connected', port, conn.info.cwd);
        refreshBadge();
      },
      onPending: () => {
        clearTimeout(handshake);
        if (conn.pending) return;
        conn.pending = true;
        conn.info = conn.side.info;
        notifyPending(conn);
        refreshBadge();
      },
      onMessage: (msg) => onCommand(conn, msg),
      onFail: (reason) => log('connection refused', port, reason),
    }
  );

  ws.onmessage = (ev) => conn.side.receive(ev.data);

  ws.onclose = (ev) => {
    clearTimeout(handshake);
    if (conns.get(port) === conn) conns.delete(port);
    chrome.notifications.clear('pair-' + port).catch(() => {});
    if (conn.ready) {
      log('session ended', port);
      release(conn);
    }
    // Session ended or the connector rotated its key (4004): the port is likely reused at once, so rescan now
    if (conn.ready || conn.pending || ev.code === 4004) retryAt.delete(port);
    // 4001: this connector already serves another extension instance (another Chrome profile)
    else retryAt.set(port, Date.now() + (ev.code === 4001 ? FOREIGN_RETRY_MS : 2000));
    refreshBadge();
  };

  ws.onerror = () => {};
}

async function onCommand(conn, msg) {
  if (!msg || msg.id === undefined) return;
  try {
    const result = await handle(msg.method, msg.params || {}, conn);
    send(conn, { id: msg.id, ok: true, result });
  } catch (e) {
    send(conn, { id: msg.id, ok: false, error: String((e && e.message) || e) });
  }
}

// Session ended: release its debugger attachments and event subscriptions
function release(conn) {
  for (const [k, e] of attached) {
    if (e.owners.delete(conn) && e.owners.size === 0) realDetach(k, e.d);
  }
  for (const path of [...subscriptions.keys()]) dropSubscriber(path, conn);
}

const readyConns = () => [...conns.values()].filter((c) => c.ready);
const pendingConns = () => [...conns.values()].filter((c) => c.pending && !c.ready);

function status(conn) {
  return {
    extensionVersion: chrome.runtime.getManifest().version,
    sessions: readyConns().map((c) => ({
      thisSession: c === conn,
      agent: c.info.agent?.label,
      port: c.port,
      pid: c.info.pid,
      cwd: c.info.cwd,
      startedAt: c.info.startedAt ? new Date(c.info.startedAt).toLocaleString() : null,
      attachedTabs: [...attached].filter(([, e]) => e.owners.has(c)).map(([k]) => k),
      subscriptions: [...subscriptions].filter(([, s]) => s.conns.has(c)).map(([p]) => p),
    })),
  };
}

// ---------- Pairing notice ----------

function refreshBadge() {
  const n = pendingConns().length;
  chrome.action.setBadgeText({ text: n ? String(n) : '' });
  chrome.action.setBadgeBackgroundColor({ color: '#d4790b' });
}

async function notifyPending(conn) {
  const { t } = await loadLang();
  const a = conn.info.agent || {};
  chrome.notifications
    .create('pair-' + conn.port, {
      type: 'basic',
      iconUrl: 'icon128.png',
      title: t('notifyTitle'),
      message: `${a.label || t('unknownAgent')}\n${conn.info.cwd || ''}`,
      contextMessage: t('notifyHint'),
      priority: 1,
    })
    .catch(() => {});
}

chrome.notifications.onClicked.addListener((id) => {
  if (!id.startsWith('pair-')) return;
  chrome.notifications.clear(id);
  chrome.action.openPopup().catch(() => {});
});

// ---------- Popup ----------

async function popupStatus() {
  await trustReady;
  const online = new Set(readyConns().map((c) => c.side.sC));
  return {
    version: chrome.runtime.getManifest().version,
    basePort: BASE_PORT,
    span: PORT_SPAN,
    sessions: readyConns().map((c) => ({ port: c.port, pid: c.info.pid, cwd: c.info.cwd, agent: c.info.agent?.label, tabs: [...attached.values()].filter((e) => e.owners.has(c)).length })),
    pending: pendingConns().map((c) => ({ port: c.port, cwd: c.info.cwd, agent: c.info.agent?.label, strength: c.info.agent?.strength })),
    agents: await Promise.all(
      Object.entries(trust.agents).map(async ([pub, a]) => ({ pub, fp: await P.fingerprint(pub), label: a.label, client: a.client, strength: a.strength, pairedAt: a.pairedAt, lastSeen: a.lastSeen, online: online.has(pub) }))
    ),
  };
}

// Errors are keys of i18n.js, shown by the popup.
// The code goes to every connection waiting to pair; only the connector showing it can answer correctly.
// Sending it to an impostor is harmless: the proof went through PBKDF2 with 40 bits of entropy and can't be reversed.
async function pairWith(code) {
  const list = pendingConns();
  if (!list.length) return { ok: false, error: 'noPending' };
  if (P.normalizeCode(code).length !== 8) return { ok: false, error: 'codeLength' };
  const results = await Promise.all(list.map(async (c) => ((await c.side.pair(code)) ? c : null)));
  const hit = results.find(Boolean);
  if (!hit) return { ok: false, error: 'wrongCode' };
  chrome.notifications.clear('pair-' + hit.port).catch(() => {});
  return { ok: true, agent: hit.info.agent?.label };
}

async function revoke(pub) {
  delete trust.agents[pub];
  if (!trust.revoked.includes(pub)) trust.revoked.push(pub);
  await saveTrust();
  // Drop its connections. On reconnect it is told it was revoked, rotates its key and has to pair again
  for (const c of conns.values()) if (c.side?.sC === pub) c.ws.close();
  return { ok: true };
}

// ---------- Resolving chrome.* paths ----------

function resolve(path) {
  const parts = String(path).split('.');
  let owner = chrome;
  for (const seg of parts.slice(0, -1)) {
    owner = owner ? owner[seg] : undefined;
    if (owner == null) throw new Error('chrome.' + path + ' does not exist (a permission may be missing)');
  }
  return { owner, member: owner[parts[parts.length - 1]] };
}

// ---------- Commands ----------

async function handle(method, p, conn) {
  await staleCleanup;
  switch (method) {
    case 'ping':
      return { pong: Date.now(), ...status(conn) };
    case 'bridge.status':
      return status(conn);

    // Conveniences
    case 'tabs.list': {
      const tabs = await chrome.tabs.query({});
      return tabs.map((t) => {
        const owners = attached.get('tab:' + t.id)?.owners;
        const mine = !!owners?.has(conn);
        return {
          tabId: t.id,
          windowId: t.windowId,
          title: t.title,
          url: t.url,
          active: t.active,
          incognito: t.incognito,
          attached: mine,
          otherSessions: owners ? owners.size - (mine ? 1 : 0) : 0,
        };
      });
    }
    case 'tabs.create': {
      const opts = { url: p.url || 'about:blank', active: p.active !== false };
      const windowId = p.windowId !== undefined ? p.windowId : await defaultWindowId();
      if (windowId !== undefined) opts.windowId = windowId;
      const tab = await chrome.tabs.create(opts);
      return { tabId: tab.id, windowId: tab.windowId, incognito: tab.incognito };
    }
    case 'tabs.close':
      await chrome.tabs.remove(p.tabId);
      attached.delete('tab:' + p.tabId);
      return { closed: p.tabId };

    // Any CDP method
    case 'cdp.targets':
      return toJSONSafe(await chrome.debugger.getTargets());
    case 'cdp.attach': {
      const d = debuggeeOf(p);
      await ensureAttached(d, p.enableDomains !== false, conn);
      return { attached: keyOf(d), otherSessions: attached.get(keyOf(d)).owners.size - 1 };
    }
    case 'cdp.detach':
      return detach(debuggeeOf(p), conn);
    case 'cdp.send': {
      const d = debuggeeOf(p);
      await ensureAttached(stripSession(d), p.enableDomains !== false, conn);
      return (await chrome.debugger.sendCommand(d, p.cdpMethod, p.cdpParams || {})) ?? null;
    }

    // Any chrome.* API
    case 'api.call': {
      const { owner, member } = resolve(p.path);
      if (typeof member !== 'function') return toJSONSafe(member);
      return toJSONSafe(await member.apply(owner, p.args || []));
    }

    // Any chrome.* event
    case 'events.subscribe':
      return subscribe(p.path, conn);
    case 'events.unsubscribe':
      return unsubscribe(p.path, conn);
    case 'events.list':
      return [...subscriptions].filter(([, s]) => s.conns.has(conn)).map(([path]) => path);

    default:
      throw new Error('Unknown method: ' + method);
  }
}

// Without a windowId, use a normal window: don't put tabs into an incognito window the user may be in.
async function defaultWindowId() {
  const last = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
  if (last && !last.incognito) return last.id;
  const normal = (await chrome.windows.getAll({ windowTypes: ['normal'] })).find((w) => !w.incognito);
  return normal ? normal.id : undefined;
}

// ---------- chrome.debugger ----------

function debuggeeOf(p) {
  let d;
  if (p.tabId !== undefined) d = { tabId: p.tabId };
  else if (p.targetId !== undefined) d = { targetId: p.targetId };
  else if (p.extensionId !== undefined) d = { extensionId: p.extensionId };
  else throw new Error('One of tabId / targetId / extensionId is required');
  if (p.sessionId) d.sessionId = p.sessionId;
  return d;
}

const stripSession = ({ sessionId, ...rest }) => rest;

const keyOf = (d) =>
  d.tabId !== undefined ? 'tab:' + d.tabId : d.targetId !== undefined ? 'target:' + d.targetId : 'ext:' + d.extensionId;

const keyOfSource = (s) => (s.tabId !== undefined ? 'tab:' + s.tabId : s.targetId !== undefined ? 'target:' + s.targetId : 'ext:' + s.extensionId);

// Sessions share one attachment: the first really attaches, later ones are only added as owners.
// While attaching is in progress (domains being enabled) they wait too, or their commands would precede Network.enable
async function ensureAttached(d, enableDomains, conn) {
  const k = keyOf(d);
  if (attaching.has(k)) await attaching.get(k);
  else if (!attached.has(k)) {
    attaching.set(k, doAttach(d, enableDomains).finally(() => attaching.delete(k)));
    await attaching.get(k);
  }
  const e = attached.get(k);
  if (!e) throw new Error(k + ' was detached right after attaching (tab closed or canceled by the user), please retry');
  e.owners.add(conn);
}

async function doAttach(d, enableDomains) {
  try {
    await chrome.debugger.attach(d, PROTOCOL_VERSION);
  } catch (e) {
    const m = String((e && e.message) || e);
    if (/already attached/i.test(m)) throw new Error('Cannot attach, another debugger is using this page (DevTools or another extension): ' + m);
    throw e;
  }
  attached.set(keyOf(d), { d, owners: new Set() });
  if (!enableDomains || d.tabId === undefined) return;
  for (const dom of TAB_DOMAINS) {
    await chrome.debugger.sendCommand(d, dom + '.enable', {}).catch((e) => log('enable failed', dom, e));
  }
  await chrome.debugger
    .sendCommand(d, 'Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true })
    .catch((e) => log('setAutoAttach failed', e));
}

// Child sessions start paused: enable their domains and auto-attach for deeper targets first, then let them run.
// Otherwise the earliest requests of a child frame (often cached, 0 ms) would be over before recording starts.
// Resuming is in finally: no failure may leave a child frame hanging.
async function prepareChild(child) {
  try {
    for (const dom of CHILD_DOMAINS) await chrome.debugger.sendCommand(child, dom + '.enable', {}).catch(() => {});
    await chrome.debugger
      .sendCommand(child, 'Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true })
      .catch(() => {});
  } finally {
    chrome.debugger.sendCommand(child, 'Runtime.runIfWaitingForDebugger', {}).catch(() => {});
  }
}

async function detach(d, conn) {
  const k = keyOf(stripSession(d));
  const e = attached.get(k);
  if (!e || !e.owners.has(conn)) return { detached: k, wasAttached: false };
  e.owners.delete(conn);
  if (e.owners.size > 0) return { detached: k, stillUsedBy: e.owners.size, note: 'Other sessions are still using it, so the yellow bar stays' };
  await realDetach(k, e.d);
  return { detached: k };
}

async function realDetach(k, d) {
  attached.delete(k);
  try {
    await chrome.debugger.detach(d);
  } catch {}
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  // Prepare child sessions (OOPIF / worker) as soon as they appear, or their network events are lost
  if (method === 'Target.attachedToTarget' && params && params.sessionId && source.tabId !== undefined) {
    prepareChild({ tabId: source.tabId, sessionId: params.sessionId });
  }
  const e = attached.get(keyOfSource(source));
  if (!e) return;
  const msg = { event: 'cdp', tabId: source.tabId, targetId: source.targetId, sessionId: source.sessionId, method, params };
  for (const c of e.owners) send(c, msg);
});

// The user clicked Cancel on the yellow bar, the tab closed or the page crashed: tell every session using it
chrome.debugger.onDetach.addListener((source, reason) => {
  const k = keyOfSource(source);
  const e = attached.get(k);
  if (!e) return;
  attached.delete(k);
  for (const c of e.owners) send(c, { event: 'detached', key: k, reason });
});

chrome.tabs.onRemoved.addListener((tabId) => attached.delete('tab:' + tabId));

// After a service worker restart nobody owns the attachments left behind: release them all at startup.
// detach only affects this extension's own attachments, not DevTools or other extensions.
const staleCleanup = chrome.debugger
  .getTargets()
  .then((targets) =>
    Promise.all(
      targets
        .filter((t) => t.attached)
        .map((t) => chrome.debugger.detach(t.tabId !== undefined ? { tabId: t.tabId } : { targetId: t.id }).catch(() => {}))
    )
  )
  .catch(() => {});

// ---------- chrome.* event subscriptions ----------
// One listener per event, forwarded to the sessions that subscribed to it.

function subscribe(path, conn) {
  let s = subscriptions.get(path);
  if (!s) {
    const { member: ev } = resolve(path);
    if (!ev || typeof ev.addListener !== 'function') throw new Error('chrome.' + path + ' is not an event');
    s = { ev, conns: new Set(), listener: null };
    s.listener = (...args) => {
      const msg = { event: 'chrome', path, at: Date.now(), args: toJSONSafe(args) };
      for (const c of s.conns) send(c, msg);
    };
    ev.addListener(s.listener);
    subscriptions.set(path, s);
  }
  const already = s.conns.has(conn);
  s.conns.add(conn);
  return already ? { subscribed: path, already: true } : { subscribed: path };
}

function unsubscribe(path, conn) {
  const wasSubscribed = !!subscriptions.get(path)?.conns.has(conn);
  dropSubscriber(path, conn);
  return { unsubscribed: path, wasSubscribed };
}

function dropSubscriber(path, conn) {
  const s = subscriptions.get(path);
  if (!s || !s.conns.delete(conn) || s.conns.size > 0) return;
  s.ev.removeListener(s.listener);
  subscriptions.delete(path);
}

// ---------- Lifecycle ----------
// Chrome stops an MV3 service worker after 30 idle seconds, and then only an alarm (30 seconds at best) wakes it,
// so a new session would wait that long. Keep it alive by calling an extension API every 20 seconds.
// The alarm stays, so it recovers by itself if it is stopped anyway (e.g. by a Chrome update).

chrome.alarms.create('keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(scan);
chrome.runtime.onStartup.addListener(scan);
chrome.runtime.onInstalled.addListener(scan);

// Only accept messages from this extension's own pages (the popup)
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (sender.id !== chrome.runtime.id || sender.tab) return;
  const run = { status: () => (scan(), popupStatus()), pair: () => pairWith(msg.code), revoke: () => revoke(msg.pub) }[msg?.type];
  if (!run) return;
  run().then(reply, (e) => reply({ ok: false, error: String((e && e.message) || e) }));
  return true;
});

setInterval(scan, SCAN_MS);
setInterval(() => {
  chrome.runtime.getPlatformInfo();
  for (const c of readyConns()) send(c, { event: 'ping' });
}, KEEPALIVE_MS);

scan();
