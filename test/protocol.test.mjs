// Protocol test: pairing / reconnecting without pairing / attacks. Run: node test/protocol.test.mjs
import * as P from '../extension/protocol.js';
import { ConnectorSide, ExtensionSide } from '../extension/session.js';

const results = [];
const check = (name, ok, extra = '') => { results.push(ok); console.log(ok ? 'PASS' : 'FAIL', name, extra); };
const tick = (ms = 200) => new Promise((r) => setTimeout(r, ms));

// A pair of in-memory transports: a.sendX -> b.receive. tap can intercept or rewrite (simulated man in the middle)
function wire(tap = {}) {
  const ends = {};
  const mk = (self, other) => ({
    sendText: (s) => (tap[self]?.text ? tap[self].text(s) : ends[other].receive(s)),
    sendBinary: (b) => (tap[self]?.bin ? tap[self].bin(b) : ends[other].receive(b)),
    close: (code, reason) => { ends[self].closedWith = { code, reason }; },
  });
  return { ends, tC: mk('C', 'E'), tE: mk('E', 'C') };
}

async function identity() {
  const kp = await P.newSigningKey();
  return { sk: kp.privateKey, pub: await P.exportPub(kp.publicKey) };
}

function connectorState() {
  const s = { trustedExt: new Set(), code: P.newCode(), fails: 0, rotations: 0 };
  s.newKey = () => (s.key = P.codeKey(s.code, s.idPub));
  return s;
}

function makePair({ cid, eid, cs, extTrust, tap }) {
  const w = wire(tap);
  const log = { cMsgs: [], eMsgs: [], cReady: false, eReady: false, ePending: false, revoked: false };
  const C = new ConnectorSide(w.tC, {
    identity: cid,
    info: { agent: { label: 'test-agent' } },
    isTrustedExt: (p) => cs.trustedExt.has(p),
    trustExt: (p) => cs.trustedExt.add(p),
    pairing: () => ({ code: cs.code, key: cs.key }),
    pairFailed: () => { if (++cs.fails >= 3) { cs.code = P.newCode(); cs.fails = 0; cs.rotations++; cs.newKey(); } },
    onReady: () => (log.cReady = true),
    onMessage: (m) => log.cMsgs.push(m),
    onRevoked: () => (log.revoked = true),
  });
  const E = new ExtensionSide(w.tE, {
    identity: eid,
    trustOf: (p) => extTrust.get(p) || null,
    onTrusted: (p) => extTrust.set(p, 'trusted'),
    onReady: () => (log.eReady = true),
    onPending: () => (log.ePending = true),
    onMessage: (m) => log.eMsgs.push(m),
  });
  w.ends.C = C; w.ends.E = E;
  return { C, E, log, w };
}

const cid = await identity(), eid = await identity();
const cs = connectorState(); cs.idPub = cid.pub; cs.newKey();
const extTrust = new Map();

// 1. First use: neither side trusts the other -> waiting to pair
let { C, E, log } = makePair({ cid, eid, cs, extTrust });
await C.start(); await tick();
check('first connection waits to pair, not ready', log.ePending && !log.cReady && !log.eReady && E.state === 'secure');
await C.send({ x: 1 }).then(() => check('application messages are refused until ready', false), () => check('application messages are refused until ready', true));

// 2. Wrong code
let ok = await E.pair('WRONG123');
check('a wrong code is refused', ok === false && !log.eReady);

// 3. Right code (lenient input: lower case, with dash)
const typed = P.formatCode(cs.code).toLowerCase();
ok = await E.pair(typed); await tick();
check('right code -> both sides ready', ok && log.cReady && log.eReady, typed);
await C.send({ cmd: 'tabs.list' }); await E.send({ reply: 42 }); await tick();
check('encrypted messages work once ready', log.eMsgs[0]?.cmd === 'tabs.list' && log.cMsgs[0]?.reply === 42);

// 4. Reconnect: both trust each other -> ready at once, no pairing
({ C, E, log } = makePair({ cid, eid, cs, extTrust }));
await C.start(); await tick();
check('reconnecting needs no pairing, ready at once', log.cReady && log.eReady && !log.ePending);

// 5. Fake connector: copies a legitimate public key but lacks the private key -> signature doesn't match
{
  const fake = await identity();
  const w = wire();
  const E2 = new ExtensionSide(w.tE, { identity: eid, trustOf: (p) => extTrust.get(p) || null, onTrusted: () => {}, onReady: () => {}, onMessage: () => {} });
  const C2 = new ConnectorSide(w.tC, { identity: { sk: fake.sk, pub: cid.pub }, info: {}, isTrustedExt: () => true, trustExt: () => {}, pairing: () => ({}), pairFailed: () => {}, onMessage: () => {} });
  w.ends.C = C2; w.ends.E = E2;
  await C2.start(); await tick();
  check('a fake connector using a trusted public key is caught', E2.state === 'closed' && /Invalid connector signature/.test(E2.closedWith?.reason || ''), E2.closedWith?.reason);
}

// 6. Fake connector with its own key: not trusted -> waiting to pair; even the real code fails (it can't prove it)
{
  const fake = await identity();
  const fcs = connectorState(); fcs.idPub = fake.pub; fcs.newKey();
  const m = makePair({ cid: fake, eid, cs: fcs, extTrust });
  await m.C.start(); await tick();
  const r = await m.E.pair(cs.code); await tick();
  check('a fake connector gains no trust (the real code fails)', m.log.ePending && r === false && !m.log.eReady && !extTrust.has(fake.pub));
}

// 7. A man in the middle relays the handshake, then injects forged frames / replays old ones
{
  let lastToE = null;
  const tap = { C: { bin: (b) => { lastToE = b; m.E.receive(b); } } };
  const m = makePair({ cid, eid, cs, extTrust, tap });
  await m.C.start(); await tick();
  check('both sides get ready through a relaying man in the middle (just a pipe)', m.log.cReady && m.log.eReady);
  await m.C.send({ n: 1 }); await tick();
  m.E.receive(lastToE); await tick();
  check('replayed frame -> disconnected', m.E.state === 'closed', m.E.closedWith?.reason);
}
{
  const m = makePair({ cid, eid, cs, extTrust });
  await m.C.start(); await tick();
  const forged = new Uint8Array(64); crypto.getRandomValues(forged);
  m.E.receive(forged.buffer); await tick();
  check('forged frame -> disconnected', m.E.state === 'closed');
}

// 8. A man in the middle swaps the ephemeral key (to split the ECDH) -> it is covered by the signature, no match
{
  const evil = await P.newEphemeral(); const evilPub = await P.exportPub(evil.publicKey);
  const tap = { C: { text: (s) => { const j = JSON.parse(s); if (j.t === 'hello') j.eC = evilPub; m.E.receive(JSON.stringify(j)); } } };
  const m = makePair({ cid, eid, cs, extTrust, tap });
  await m.C.start(); await tick(80);
  check('a man in the middle swapping ephemeral keys is caught', m.E.state === 'closed' || m.C.state === 'closed', (m.E.closedWith || m.C.closedWith)?.reason);
}

// 9. Fake extension guessing codes against a real connector: the code rotates after 3 wrong attempts
{
  const fakeExt = await identity();
  const before = cs.rotations; const oldCode = cs.code;
  for (let i = 0; i < 3; i++) {
    const m = makePair({ cid, eid: fakeExt, cs, extTrust: new Map() });
    await m.C.start(); await tick();
    await m.E.pair(P.newCode());
  }
  check('the code rotates after 3 wrong attempts', cs.rotations === before + 1 && cs.code !== oldCode);
  check('the fake extension is not trusted', !cs.trustedExt.has(fakeExt.pub));
}

// 10. The extension revoked this agent -> the connector gets revoked and can't pair again with the same key
{
  const t2 = new Map(extTrust); t2.set(cid.pub, 'revoked');
  const m = makePair({ cid, eid, cs, extTrust: t2 });
  await m.C.start(); await tick();
  check('a revoked agent is told so and does not wait to pair', m.log.revoked && !m.log.ePending && !m.log.eReady);
}

// 11. Pairing code: 40 bits of entropy, lenient format
{
  const c = P.newCode();
  check('the code is 8 characters of Crockford base32', /^[0-9A-HJKMNP-TV-Z]{8}$/.test(c), c);
  check('lenient input (o→0, i/l→1, case, dash)', P.normalizeCode('ab1o-il2z') === 'AB10112Z');
}

console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);
