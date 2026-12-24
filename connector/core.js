// Chrome Bridge connector core: ports and discovery, handshake and pairing, requests/events to and from the extension.
//
// Contains no MCP tools. chrome-bridge's own index.js and other connectors (e.g. apply-bridge)
// all reach the same extension through createBridge(); the extension treats each connector as a separate session.
// Credentials are stored per agent identity (see agent.js), so all connectors under one agent share one pairing.
//
// Note: stdout belongs to the MCP protocol; all logs must go to stderr.

import http from 'node:http';
import { WebSocketServer } from 'ws';
import * as P from '../extension/protocol.js';
import { ConnectorSide } from '../extension/session.js';
import { identifyAgent, loadCredential, saveCredential } from './agent.js';

const BASE_PORT = Number(process.env.CHROME_BRIDGE_PORT || 9333);
const PORT_SPAN = 20; // must match PORT_SPAN in the extension's background.js
const EXT_WAIT_MS = 35000; // a sleeping extension service worker is only woken by a 30-second alarm; leave some margin
const HEARTBEAT_MS = 15000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * @param {{ name: string, version: string,
 *           onCdpEvent?: (tabId, sessionId, method, params, from) => void,
 *           onChromeEvent?: (ev: { path, at, args }) => void }} opts
 */
export function createBridge({ name, version, onCdpEvent = () => {}, onChromeEvent = () => {} }) {
  const err = (...a) => console.error(`[${name}]`, ...a);
  const startedAt = Date.now();

  let port = null;
  let httpServer = null;
  let wsServer = null;
  let heartbeatTimer = null;
  let closed = false;
  let nextId = 1;
  const pending = new Map();
  const mySubs = new Set(); // chrome.* events this session subscribed to, restored when the extension reconnects
  const sessionInfo = new Map(); // CDP child sessionId -> { type, url }

  // ---------------- Identity and pairing ----------------
  // The identity is kept per agent (see agent.js): all sessions of one agent share one signing key, so after
  // pairing once, later sessions are ready right after the handshake. Unidentified agents get one for this process only.

  let agent = null; // { id, label, strength } | null
  let cred = null; // { sk: pkcs8 b64, pub, trustedExt: [extension public keys] }
  let identity = null; // { sk: CryptoKey, pub }
  let clientInfo = null; // name and version the agent reports in MCP initialize, for display only
  let pairing = null; // { code, key, fails }

  async function newCredential() {
    const kp = await P.newSigningKey(true);
    return { sk: P.b64(await crypto.subtle.exportKey('pkcs8', kp.privateKey)), pub: await P.exportPub(kp.publicKey), trustedExt: [] };
  }

  async function persist() {
    if (!agent) return;
    await saveCredential(agent.id, cred).catch((e) => err('Could not save credentials:', e.message));
  }

  async function useCredential(c) {
    cred = c;
    const sk = await crypto.subtle.importKey('pkcs8', P.unb64(c.sk), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
    identity = { sk, pub: c.pub };
  }

  async function loadIdentity() {
    agent = await identifyAgent().catch(() => null);
    let c = agent && (await loadCredential(agent.id));
    if (!c?.sk) {
      c = await newCredential();
      if (agent) {
        try {
          await saveCredential(agent.id, c);
        } catch (e) {
          err('Could not save credentials, using a temporary identity:', e.message);
          agent = null;
        }
      }
    }
    await useCredential(c);
    err('agent identity:', agent ? `${agent.label} [${agent.strength}]` : 'not identified (temporary identity, this session only)');
  }

  // The extension revoked this agent: switch to a new key (the old one may have leaked), disconnect and pair again
  async function rotateIdentity() {
    err('The extension revoked this agent, rotating key');
    await useCredential({ ...(await newCredential()), trustedExt: cred.trustedExt });
    await persist();
    for (const c of sides) c.ws.close(4004, 'rotated');
  }

  function getPairing() {
    if (!pairing) {
      const code = P.newCode();
      pairing = { code, key: P.codeKey(code, identity.pub), fails: 0 };
    }
    return pairing;
  }

  // Online guessing: 3 wrong attempts in a row void the code; the next tool call shows a new one
  function pairFailed() {
    if (pairing && ++pairing.fails >= 3) {
      err('Pairing code voided after 3 wrong attempts');
      pairing = null;
    }
  }

  function agentInfo() {
    return {
      agent: {
        label: agent?.label || null,
        strength: agent?.strength || 'ephemeral',
        client: clientInfo ? `${clientInfo.name} ${clientInfo.version || ''}`.trim() : null,
      },
      connector: name,
      pid: process.pid,
      cwd: process.cwd(),
      version,
      startedAt,
    };
  }

  // ---------------- Connection to the extension ----------------

  let side = null; // the ready connection
  let pendingSide = null; // encrypted channel established, waiting for the user to pair
  const sides = new Set();
  const stateWaiters = new Set();

  const wake = () => {
    for (const w of stateWaiters) w();
  };

  // Port: the first free one from BASE_PORT; if the whole range is taken, retry every 2 seconds.
  function tryListen(p) {
    return new Promise((resolve) => {
      const srv = http.createServer((req, res) => {
        // The extension first GETs this address to confirm a connector is here, then opens the WebSocket (see its probe()).
        // It checks the bridge field; the connector field only says which connector this is.
        // No CORS headers: web pages can't read the response, so they can't find out what is here.
        if (req.method === 'GET' && req.url === '/chrome-bridge') {
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ bridge: 'chrome-bridge', protocol: P.PROTOCOL, connector: name }));
        }
        res.writeHead(426, { 'content-type': 'text/plain' });
        res.end('chrome-bridge connector: WebSocket only\n');
      });
      srv.once('error', () => resolve(null));
      srv.listen(p, '127.0.0.1', () => resolve(srv));
    });
  }

  async function listen() {
    await identityReady;
    while (!closed) {
      for (let p = BASE_PORT; p < BASE_PORT + PORT_SPAN; p++) {
        const srv = await tryListen(p);
        if (srv && closed) return srv.close();
        if (srv) return serve(srv, p);
      }
      err(`Ports ${BASE_PORT}-${BASE_PORT + PORT_SPAN - 1} are all in use, retrying in 2 seconds`);
      await sleep(2000);
    }
  }

  function serve(srv, p) {
    port = p;
    httpServer = srv;
    const wss = (wsServer = new WebSocketServer({
      server: srv,
      maxPayload: 256 * 1024 * 1024,
      // First filter: web pages can reach 127.0.0.1 too, but not with a chrome-extension:// origin. The real check is the handshake
      verifyClient: ({ origin }) => typeof origin === 'string' && origin.startsWith('chrome-extension://'),
    }));
    srv.on('error', (e) => err('Server error:', e.message));
    wss.on('connection', onConnection);
    heartbeatTimer = setInterval(heartbeat, HEARTBEAT_MS);
    heartbeatTimer.unref();
    err(`WebSocket server ready on 127.0.0.1:${p}, waiting for the extension`);
  }

  // If the peer vanishes without closing, the heartbeat notices and clears it so the extension can reconnect
  function heartbeat() {
    for (const c of sides) {
      if (c.ws.alive === false) {
        c.ws.terminate();
        continue;
      }
      c.ws.alive = false;
      try {
        c.ws.ping();
      } catch {}
    }
  }

  function onConnection(ws) {
    // Connections that aren't ready use resources too: limit them so a flood of idle ones can't block us
    if (sides.size >= 8) return ws.close(4005, 'too many connections');
    ws.alive = true;
    ws.on('pong', () => (ws.alive = true));
    const c = new ConnectorSide(
      { sendText: (d) => ws.send(d), sendBinary: (d) => ws.send(d), close: (code) => ws.close(code) },
      {
        identity,
        get info() {
          return agentInfo();
        },
        isTrustedExt: (pub) => cred.trustedExt.includes(pub),
        trustExt: (pub) => {
          if (!cred.trustedExt.includes(pub)) cred.trustedExt.push(pub);
          pairing = null;
          persist();
          err('Paired');
        },
        pairing: getPairing,
        pairFailed,
        onReady: () => {
          // Serve one extension instance at a time (e.g. two Chrome profiles both have it), first come first served
          if (side && side !== c) return ws.close(4001, 'busy');
          side = c;
          if (pendingSide === c) pendingSide = null;
          err('Extension connected');
          wake();
          for (const path of mySubs) callExt('events.subscribe', { path }).catch((e) => err('Could not restore subscription', path, e.message));
        },
        onPending: () => {
          pendingSide = c;
          wake();
        },
        onMessage: onExtMessage,
        onRevoked: () => rotateIdentity(),
        onFail: (reason) => err('Connection refused:', reason),
      }
    );
    c.ws = ws;
    sides.add(c);
    ws.on('message', (raw, isBinary) => {
      ws.alive = true;
      c.receive(isBinary ? raw : raw.toString());
    });
    ws.on('close', () => {
      sides.delete(c);
      if (pendingSide === c) pendingSide = null;
      if (side !== c) return;
      side = null;
      for (const p of pending.values()) {
        clearTimeout(p.timer);
        p.reject(new Error('Lost the connection to the extension (it was reloaded or Chrome was closed), please retry'));
      }
      pending.clear();
      err('Extension disconnected');
    });
    c.start().catch((e) => err('Handshake failed:', e.message));
  }

  // Keep the child session table up to date, then hand CDP events to the user of this module
  function cdpEvent(tabId, sessionId, method, p) {
    if (method === 'Target.attachedToTarget' && p.sessionId) {
      sessionInfo.set(p.sessionId, { type: p.targetInfo?.type, url: p.targetInfo?.url });
      return;
    }
    if (method === 'Target.detachedFromTarget' && p.sessionId) return;
    if (tabId === undefined) return;
    // A freshly attached iframe hasn't navigated yet and has no URL; its default execution context carries the real origin
    if (method === 'Runtime.executionContextCreated' && sessionId && p.context?.auxData?.isDefault) {
      const info = sessionInfo.get(sessionId);
      if (info && !info.url) info.url = p.context.origin;
    }
    const from = sessionId ? sessionInfo.get(sessionId) || { type: 'child' } : null;
    onCdpEvent(tabId, sessionId, method, p, from);
  }

  function onExtMessage(msg) {
    if (msg.event === 'cdp') return cdpEvent(msg.tabId, msg.sessionId, msg.method, msg.params || {});
    if (msg.event === 'chrome') return onChromeEvent({ path: msg.path, at: msg.at, args: msg.args });
    if (msg.event === 'detached') return err('Debugger detached:', msg.key, msg.reason || '');
    if (msg.event) return;
    const p = pending.get(msg.id);
    if (!p) return;
    clearTimeout(p.timer);
    pending.delete(msg.id);
    if (msg.ok) p.resolve(msg.result);
    else p.reject(new Error(msg.error || 'The extension returned an error'));
  }

  function waitFor(cond, ms) {
    if (cond()) return Promise.resolve(true);
    return new Promise((resolve) => {
      const check = () => {
        if (!cond()) return;
        clearTimeout(timer);
        stateWaiters.delete(check);
        resolve(true);
      };
      const timer = setTimeout(() => {
        stateWaiters.delete(check);
        resolve(false);
      }, ms);
      stateWaiters.add(check);
    });
  }

  function pairingMessage() {
    const { code } = getPairing();
    return (
      `Chrome Bridge is not paired with this agent yet (each agent pairs only once). ` +
      `Tell the user to click the Chrome Bridge icon in Chrome's toolbar and enter the pairing code ${P.formatCode(code)}. Retry when they are done.` +
      (agent ? '' : ' (The agent could not be identified, so this pairing only lasts for the current session.)')
    );
  }

  async function callExt(method, params = {}, timeoutMs = 60000) {
    if (!side) {
      await waitFor(() => side || pendingSide, EXT_WAIT_MS);
      if (!side && pendingSide) throw new Error(pairingMessage());
      if (!side) {
        throw new Error(
          `Extension not connected (waited ${EXT_WAIT_MS / 1000} seconds). This session's connector ` +
            (port ? `is listening on 127.0.0.1:${port}` : `has not found a free port in ${BASE_PORT}-${BASE_PORT + PORT_SPAN - 1}`) +
            '. Make sure the Chrome Bridge extension (v3) is enabled in Chrome; its popup lists the connected sessions.'
        );
      }
    }
    const c = side;
    return new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('The extension did not respond in time: ' + method));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      c.send({ id, method, params }).catch((e) => {
        clearTimeout(timer);
        pending.delete(id);
        reject(e);
      });
    });
  }

  const cdp = (tabId, cdpMethod, cdpParams = {}) => callExt('cdp.send', { tabId, cdpMethod, cdpParams });

  async function status() {
    await identityReady;
    const me = {
      connector: name,
      version,
      pid: process.pid,
      port,
      agent: agentInfo().agent,
      state: side ? 'paired and connected' : pendingSide ? 'connected, waiting for pairing' : 'extension not connected',
    };
    if (pendingSide) me.pairingCode = P.formatCode(getPairing().code);
    if (!side) return me;
    return { ...me, ...(await callExt('bridge.status')) };
  }

  async function subscribe(path) {
    const r = await callExt('events.subscribe', { path });
    mySubs.add(path);
    return r;
  }

  function unsubscribe(path) {
    mySubs.delete(path);
    return callExt('events.unsubscribe', { path });
  }

  // For in-process use (e.g. tests): release port and connections so the process can exit
  async function close() {
    closed = true;
    clearInterval(heartbeatTimer);
    for (const c of sides) c.ws.terminate();
    await new Promise((r) => (wsServer ? wsServer.close(() => r()) : r()));
    await new Promise((r) => (httpServer ? httpServer.close(() => r()) : r()));
  }

  const identityReady = loadIdentity();
  listen().catch((e) => err('Could not listen:', e));

  return {
    ready: identityReady,
    callExt,
    cdp,
    status,
    agentInfo,
    setClientInfo: (info) => (clientInfo = info || null),
    pairingMessage,
    sessionInfo,
    subscribe,
    unsubscribe,
    close,
    get port() {
      return port;
    },
  };
}

// Exit when the session ends (stdin closed or parent gone), so no orphan keeps the port
export function exitWithParent() {
  process.stdin.on('end', () => process.exit(0));
  process.stdin.on('close', () => process.exit(0));
  const parent = process.ppid; // checking for 1 is not enough: Linux may reparent to systemd --user, Windows never changes it
  setInterval(() => {
    try {
      process.kill(parent, 0);
    } catch (e) {
      if (e.code === 'ESRCH') process.exit(0);
    }
  }, 5000).unref();
}
