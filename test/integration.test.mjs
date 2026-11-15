// Integration test: real connector processes + an extension side simulated in Node (same session.js).
// Run: node test/integration.test.mjs   (on macOS it writes test credentials to the Keychain and deletes them at the end)
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stablePath } from '../connector/agent.js';
import * as P from '../extension/protocol.js';
import { ExtensionSide } from '../extension/session.js';

const require = createRequire(new URL('../connector/', import.meta.url));
const WebSocket = require('ws');
const root = fileURLToPath(new URL('..', import.meta.url));
const results = [];
const check = (name, ok, extra = '') => { results.push(ok); console.log(ok ? 'PASS' : 'FAIL', name, extra); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function connector(viaLauncher = false) {
  const args = viaLauncher ? [join(root, 'test', 'launch.mjs')] : [join(root, 'connector', 'index.js')];
  const p = spawn('node', args, { stdio: ['pipe', 'pipe', 'pipe'] });
  p.log = '';
  p.port = new Promise((res) => p.stderr.on('data', (d) => { p.log += d; const m = String(d).match(/127\.0\.0\.1:(\d+), waiting/); if (m) res(Number(m[1])); }));
  let buf = '', id = 1; const replies = new Map();
  p.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); try { const m = JSON.parse(l); replies.get(m.id)?.(m); } catch {} } });
  const rpc = (method, params) => new Promise((res) => { const i = id++; replies.set(i, res); p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: i, method, params }) + '\n'); });
  p.init = async () => { await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test-client', version: '9.9' } }); p.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n'); };
  p.tool = async (name, args = {}) => { const r = await rpc('tools/call', { name, arguments: args }); return { err: !!r.result?.isError, text: r.result?.content?.[0]?.text || '' }; };
  p.end = () => new Promise((res) => { p.on('exit', res); p.stdin.end(); });
  return p;
}

// Simulated extension: identity and trust list survive reconnects, like the real one
const extId = await (async () => { const kp = await P.newSigningKey(); return { sk: kp.privateKey, pub: await P.exportPub(kp.publicKey) }; })();
const trust = new Map();

function fakeExt(port, handler = (m) => ({ id: m.id, ok: true, result: [{ tabId: 1, from: 'fake-ext' }] })) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, { origin: 'chrome-extension://test' });
  const st = { ready: false, pending: false, closed: false };
  const side = new ExtensionSide(
    { sendText: (d) => ws.send(d), sendBinary: (d) => ws.send(d), close: (c) => ws.close(c) },
    {
      identity: extId,
      trustOf: (p) => trust.get(p) || null,
      onTrusted: (p) => trust.set(p, 'trusted'),
      onReady: () => (st.ready = true),
      onPending: () => (st.pending = true),
      onMessage: (m) => m.id !== undefined && side.send(handler(m)),
    }
  );
  ws.on('message', (d, bin) => side.receive(bin ? d : d.toString()));
  ws.on('close', (code) => { st.closed = true; st.code = code; });
  return Object.assign(st, { side, ws, close: () => ws.close() });
}

const codeIn = (t) => t.match(/pairing code ([0-9A-Z]{4}-[0-9A-Z]{4})/)?.[1];

// 1. First use: waiting to pair, tools return the code; works after pairing with it
const A = connector(); await A.init(); const pa = await A.port;
let e = fakeExt(pa); await sleep(500);
let r = await A.tool('chrome_tabs');
const code = codeIn(r.text);
check('tools return a pairing code while unpaired', r.err && e.pending && !!code, code);
const st = await A.tool('chrome_status');
check('chrome_status shows waiting for pairing and the same code', st.text.includes('waiting for pairing') && st.text.includes(code));
check('the agent is identified (test process: by script path)', /integration\.test\.mjs/.test(st.text) && /"strength": "path"/.test(st.text));
check('a wrong code is refused', (await e.side.pair('ZZZZ-ZZZZ')) === false);
check('the right code pairs', (await e.side.pair(code)) === true); await sleep(200);
r = await A.tool('chrome_tabs');
check('tool calls work after pairing (through the encrypted channel)', !r.err && r.text.includes('fake-ext'), r.text.slice(0, 50));

// 1b. chrome_wait_event: returns only on a matching event; other tabs or missing text don't count; {timeout:true} otherwise
{
  const pending = A.tool('chrome_wait_event', { path: ['tabs.onUpdated', 'webNavigation.onCompleted'], tabId: 7, contains: 'complete', timeout: 4000 });
  await sleep(300);
  const t0 = Date.now();
  e.side.send({ event: 'chrome', path: 'tabs.onUpdated', at: Date.now(), args: [8, { status: 'complete' }, {}] }); // another tab
  e.side.send({ event: 'chrome', path: 'tabs.onUpdated', at: Date.now(), args: [7, { status: 'loading' }, {}] }); // without "complete"
  await sleep(200);
  e.side.send({ event: 'chrome', path: 'tabs.onUpdated', at: Date.now(), args: [7, { status: 'complete' }, { url: 'https://x/success' }] });
  const w = await pending;
  const j = JSON.parse(w.text || '{}');
  check('chrome_wait_event returns on the matching event', !w.err && j.matched === true && j.event?.args?.[0] === 7 && Date.now() - t0 < 2000, w.text.slice(0, 80));
  const to = await A.tool('chrome_wait_event', { path: 'tabs.onUpdated', tabId: 99, timeout: 1000 });
  check('chrome_wait_event reports a timeout', !to.err && JSON.parse(to.text).timeout === true, to.text.slice(0, 60));
}

// 2. New session of the same agent: ready at once, no pairing
const B = connector(); await B.init(); const pb = await B.port;
const e2 = fakeExt(pb); await sleep(600);
r = await B.tool('chrome_tabs');
check('a new session of the same agent needs no pairing', e2.ready && !e2.pending && !r.err, r.text.slice(0, 40));

// 3. Extension reconnects (simulated reload): no new pairing
e2.close(); await sleep(200);
const e2b = fakeExt(pb); await sleep(500);
check('no pairing after the extension reconnects', e2b.ready && !(await B.tool('chrome_tabs')).err);

// 3b. saveTo: the result goes to a file, not to the agent
const dir = mkdtempSync(join(tmpdir(), 'cb-'));
const SECRET = 'sk-must-not-be-seen-é€😀-0123456789';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 255, 10, 13]);
let ran = 0;
e2b.close(); await sleep(200);
const e2c = fakeExt(pb, (m) => {
  const q = m.params || {};
  const p = q.cdpParams || {};
  const ok = (result) => ({ id: m.id, ok: true, result });
  if (m.method === 'api.call') return ok([{ name: 'sid', value: SECRET }]);
  if (q.cdpMethod === 'Page.captureScreenshot') return ok({ data: PNG.toString('base64') });
  if (q.cdpMethod === 'Network.getResponseBody') return ok(p.requestId === 'bin' ? { body: PNG.toString('base64'), base64Encoded: true } : { body: SECRET, base64Encoded: false });
  if (q.cdpMethod === 'Runtime.callFunctionOn') return ok({ result: { value: p.objectId === 'blob' ? { base64: PNG.toString('base64') } : { json: { a: SECRET } } } });
  if (q.cdpMethod === 'Runtime.evaluate') {
    ran++;
    if (p.expression === 'throw') return ok({ exceptionDetails: { text: 'boom' } });
    if (p.expression === 'text') return ok({ result: { type: 'string', value: SECRET } });
    return ok({ result: { type: 'object', objectId: p.expression } });
  }
  return ok({});
});
await sleep(500);
const saved = async (file, name, args) => { const f = join(dir, file); const r = await B.tool(name, { tabId: 1, ...args, saveTo: f }); return { ...r, f, data: existsSync(f) ? readFileSync(f) : null }; };
const quiet = (r) => !r.err && !r.text.includes('sk-') && r.text.includes(r.f.replaceAll('\\', '\\\\'));
let s = await saved('text', 'chrome_eval', { expression: 'text' });
check('saveTo: a string is written as is, only its size is returned', quiet(s) && s.data?.toString() === SECRET && s.text.includes(String(s.data.length)), s.text.replace(/\s+/g, ' '));
check('saveTo: the file is readable only by the user', process.platform === 'win32' || (statSync(s.f).mode & 0o777) === 0o600);
s = await saved('blob', 'chrome_eval', { expression: 'blob' });
check('saveTo: a binary object from the page is written byte for byte', quiet(s) && s.data?.equals(PNG));
s = await saved('json', 'chrome_eval', { expression: 'object' });
check('saveTo: a plain object is saved as JSON', quiet(s) && JSON.parse(s.data).a === SECRET);
s = await saved('shot.png', 'chrome_screenshot', {});
check('saveTo: a screenshot is saved as PNG', quiet(s) && s.data?.equals(PNG));
s = await saved('body.bin', 'chrome_cdp', { method: 'Network.getResponseBody', params: { requestId: 'bin' } });
const s2 = await saved('body.txt', 'chrome_cdp', { method: 'Network.getResponseBody', params: { requestId: 'txt' } });
check('saveTo: response bodies: base64 is decoded, text kept as is', quiet(s) && s.data?.equals(PNG) && quiet(s2) && s2.data?.toString() === SECRET);
s = await saved('api', 'chrome_api', { path: 'cookies.getAll' });
check('saveTo: a chrome_api result is saved as JSON', quiet(s) && JSON.parse(s.data)[0].value === SECRET);
writeFileSync(join(dir, 'mine'), 'original'); ran = 0;
s = await saved('mine', 'chrome_eval', { expression: 'text' });
check('saveTo: an existing file is kept and nothing is run', s.err && s.data.toString() === 'original' && ran === 0, s.text);
s = await saved('none', 'chrome_eval', { expression: 'throw' });
check('saveTo: no empty file is left after an error', /boom/.test(s.text) && s.data === null);
s = await B.tool('chrome_eval', { tabId: 1, expression: 'text', saveTo: 'relative.txt' });
check('saveTo: only absolute paths are accepted', s.err && !existsSync('relative.txt'));
rmSync(dir, { recursive: true });
e2c.close(); await sleep(200);

// 4. Another agent (different parent process): doesn't get A's trust, has to pair itself
const C = connector(true); await C.init(); const pc = await C.port;
const e3 = fakeExt(pc); await sleep(600);
r = await C.tool('chrome_tabs');
check('a different agent inherits no trust and has to pair', r.err && !!codeIn(r.text) && e3.pending && !e3.ready);

// 5. Online guessing: a new code after 3 wrong attempts
const c1 = codeIn(r.text);
for (let i = 0; i < 3; i++) await e3.side.pair(P.newCode());
const c2 = codeIn((await C.tool('chrome_tabs')).text);
check('a new code after 3 wrong attempts', c1 && c2 && c1 !== c2, `${c1} -> ${c2}`);

// 6. Revoking: the extension marks agent A/B as revoked -> the connector rotates its key and waits to pair again
const oldPub = [...trust.entries()].find(([, v]) => v === 'trusted')[0];
trust.set(oldPub, 'revoked');
fakeExt(pb); await sleep(800); // this one is told it was revoked; the connector rotates its key and disconnects
const e4 = fakeExt(pb); await sleep(800);
r = await B.tool('chrome_tabs');
check('after revoking, the connector rotates its key and asks to pair again', r.err && !!codeIn(r.text) && e4.pending && B.log.includes('rotating key'));

// 7. Connections from a web page or without an origin are refused
const bad = await new Promise((res) => { const w = new WebSocket(`ws://127.0.0.1:${pa}`, { origin: 'https://evil.example' }); w.on('unexpected-response', (_q, x) => res(x.statusCode)); w.on('open', () => res('open')); w.on('error', () => {}); });
check('web page origins are refused', bad === 401, String(bad));

// 8. Probe address: the extension checks the bridge field, connector names the connector; core can be reused by others
const probe = await (await fetch(`http://127.0.0.1:${pa}/chrome-bridge`)).json();
check('the probe returns bridge and connector name', probe.bridge === 'chrome-bridge' && probe.connector === 'chrome-bridge' && probe.protocol === P.PROTOCOL, JSON.stringify(probe));
const core = await import('../connector/core.js').catch((x) => ({ err: x.message }));
check('core.js exports createBridge', typeof core.createBridge === 'function', core.err || '');

// 9. core in-process: after close() the port is free and the process can exit
const inproc = core.createBridge({ name: 'inproc-test', version: '0' });
for (let i = 0; i < 50 && !inproc.port; i++) await sleep(100);
const ipPort = inproc.port;
const before = await fetch(`http://127.0.0.1:${ipPort}/chrome-bridge`).then((x) => x.json()).catch(() => null);
await inproc.close?.();
const after = await fetch(`http://127.0.0.1:${ipPort}/chrome-bridge`).then(() => 'open').catch(() => 'closed');
check('core.close() frees the port', before?.connector === 'inproc-test' && after === 'closed', `${ipPort} ${after}`);

for (const p of [A, B, C]) await p.end();
for (const x of [e, e2b, e3, e4]) try { x.close(); } catch {}

// Remove the test credentials
for (const f of ['integration.test.mjs', 'launch.mjs']) {
  const acct = createHash('sha256').update('path:' + stablePath(join(root, 'test', f))).digest('hex').slice(0, 32);
  if (process.platform !== 'darwin') rmSync(join(homedir(), '.config', 'chrome-bridge', 'agents', acct + '.json'), { force: true });
  else {
    try { execFileSync('security', ['delete-generic-password', '-s', 'chrome-bridge', '-a', acct], { stdio: 'ignore' }); } catch {}
  }
}
console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);
