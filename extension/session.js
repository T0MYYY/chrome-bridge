// Handshake, pairing and encrypted messages on one connection: connector side (ConnectorSide) and extension side (ExtensionSide).
// Independent of Chrome and Node APIs: sends through transport { sendText, sendBinary, close },
// incoming data goes to receive(). Both ends share this file, and the tests use it directly.
//
// States: hello → secure (encrypted channel up) → ready (both sides trust each other's static key).
// secure but not ready = waiting to pair: only pairing messages are accepted, no application messages.

import * as P from './protocol.js';

const PAIR_TIMEOUT_MS = 15000;

// Frames must be decrypted in order (sequence check) and decryption is async: chain them
class Serial {
  constructor() {
    this.q = Promise.resolve();
  }
  run(fn) {
    const p = this.q.then(fn);
    this.q = p.catch(() => {});
    return p;
  }
}

class Side {
  constructor(transport) {
    this.t = transport;
    this.state = 'hello';
    this.ch = null;
    this.th = null;
    this.myTrust = false;
    this.peerTrust = false;
    this.serial = new Serial();
  }

  receive(data) {
    return this.serial.run(async () => {
      if (this.state === 'closed') return;
      try {
        if (typeof data === 'string') await this.onText(JSON.parse(data));
        else await this.onFrame(await this.ch.open(data));
      } catch (e) {
        this.fail('Protocol error: ' + ((e && e.message) || e));
      }
    });
  }

  async onFrame() {}

  async sendSecure(m) {
    if (!this.ch || this.state === 'closed') return;
    const buf = await this.ch.seal(m);
    if (this.state !== 'closed') this.t.sendBinary(buf);
  }

  // Application messages only once ready
  send(obj) {
    if (this.state !== 'ready') return Promise.reject(new Error('Connection not ready'));
    return this.sendSecure({ t: 'msg', d: obj });
  }

  checkReady() {
    if (this.state === 'secure' && this.myTrust && this.peerTrust) {
      this.state = 'ready';
      this.o.onReady?.();
    }
  }

  fail(reason, code = 4002) {
    if (this.state === 'closed') return;
    this.state = 'closed';
    this.o.onFail?.(reason);
    try {
      this.t.close(code, String(reason).slice(0, 120));
    } catch {}
  }
}

// ---------------- Connector side ----------------
// opts: identity { sk, pub }, info, isTrustedExt(pub), trustExt(pub),
//       pairing() -> { code, key }, pairFailed(), onReady, onPending, onMessage, onRevoked, onFail

export class ConnectorSide extends Side {
  constructor(transport, opts) {
    super(transport);
    this.o = opts;
  }

  async start() {
    this.eph = await P.newEphemeral();
    this.eC = await P.exportPub(this.eph.publicKey);
    this.t.sendText(
      JSON.stringify({ t: 'hello', bridge: 'chrome-bridge', protocol: P.PROTOCOL, sC: this.o.identity.pub, eC: this.eC })
    );
  }

  async onText(m) {
    if (this.state !== 'hello' || m.t !== 'auth') throw new Error('Unexpected plaintext message');
    this.sE = m.sE;
    this.th = await P.transcript({ sC: this.o.identity.pub, eC: this.eC, sE: m.sE, eE: m.eE });
    if (!(await P.verify(m.sE, m.sig, 'E', this.th))) throw new Error('Invalid extension signature');
    this.ch = await P.deriveChannel(this.eph.privateKey, m.eE, this.th, 'C');
    this.t.sendText(JSON.stringify({ t: 'auth', sig: await P.sign(this.o.identity.sk, 'C', this.th) }));
    this.state = 'secure';
    this.myTrust = !!this.o.isTrustedExt(this.sE);
    // Agent details (folder, pid etc.) only go through the encrypted channel, never in the plaintext hello
    await this.sendSecure({ t: 'state', trusts: this.myTrust, info: this.o.info });
  }

  async onFrame(m) {
    switch (m.t) {
      case 'state':
        this.peerTrust = !!m.trusts;
        if (m.revoked) return this.o.onRevoked?.();
        this.checkReady();
        if (this.state === 'secure') this.o.onPending?.();
        return;
      case 'pair': {
        if (this.state !== 'secure') return;
        const { key } = this.o.pairing();
        if (!(await P.checkPairProof(await key, 'E', this.th, m.proof))) {
          this.o.pairFailed();
          return this.sendSecure({ t: 'pair-fail' });
        }
        this.myTrust = true;
        this.o.trustExt(this.sE);
        // After checking our proof the extension sends state{trusts:true}; only then are we ready
        return this.sendSecure({ t: 'pair-ok', proof: await P.pairProof(await key, 'C', this.th) });
      }
      case 'msg':
        if (this.state === 'ready') this.o.onMessage(m.d);
        return;
    }
  }
}

// ---------------- Extension side ----------------
// opts: identity { sk, pub }, trustOf(sC) -> 'trusted' | 'revoked' | null,
//       onReady, onPending, onMessage, onTrusted(sC, info), onFail

export class ExtensionSide extends Side {
  constructor(transport, opts) {
    super(transport);
    this.o = opts;
    this.pairWaiter = null;
  }

  async onText(m) {
    if (this.state === 'hello' && m.t === 'hello') {
      if (m.bridge !== 'chrome-bridge' || m.protocol !== P.PROTOCOL) return this.fail('Not a compatible connector', 4003);
      this.sC = m.sC;
      this.eC = m.eC;
      this.info = {};
      this.eph = await P.newEphemeral();
      const eE = await P.exportPub(this.eph.publicKey);
      this.th = await P.transcript({ sC: m.sC, eC: m.eC, sE: this.o.identity.pub, eE });
      this.t.sendText(JSON.stringify({ t: 'auth', sE: this.o.identity.pub, eE, sig: await P.sign(this.o.identity.sk, 'E', this.th) }));
      this.state = 'authsent';
      return;
    }
    if (this.state === 'authsent' && m.t === 'auth') {
      if (!(await P.verify(this.sC, m.sig, 'C', this.th))) throw new Error('Invalid connector signature');
      this.ch = await P.deriveChannel(this.eph.privateKey, this.eC, this.th, 'E');
      this.state = 'secure';
      const trust = this.o.trustOf(this.sC);
      this.myTrust = trust === 'trusted';
      return this.sendSecure({ t: 'state', trusts: this.myTrust, revoked: trust === 'revoked' });
    }
    throw new Error('Unexpected plaintext message');
  }

  async onFrame(m) {
    switch (m.t) {
      case 'state':
        this.peerTrust = !!m.trusts;
        if (m.info) this.info = m.info;
        this.checkReady();
        if (this.state === 'secure' && this.o.trustOf(this.sC) !== 'revoked') this.o.onPending?.();
        return;
      case 'pair-ok': {
        const w = this.pairWaiter;
        if (!w) return;
        this.pairWaiter = null;
        // The connector must prove it knows the code too, or an impostor could gain trust just by answering pair-ok
        if (!(await P.checkPairProof(w.key, 'C', this.th, m.proof))) return w.resolve(false);
        this.myTrust = true;
        this.peerTrust = true;
        this.o.onTrusted(this.sC, this.info);
        await this.sendSecure({ t: 'state', trusts: true });
        this.checkReady();
        return w.resolve(true);
      }
      case 'pair-fail': {
        const w = this.pairWaiter;
        this.pairWaiter = null;
        return w?.resolve(false);
      }
      case 'msg':
        if (this.state === 'ready') this.o.onMessage(m.d);
        return;
    }
  }

  // A code typed by the user: if it matches the one this connector shows, both sides trust each other
  async pair(code) {
    if (this.state !== 'secure' || this.pairWaiter) return false;
    const key = await P.codeKey(code, this.sC);
    const proof = await P.pairProof(key, 'E', this.th);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.pairWaiter?.key === key) this.pairWaiter = null;
        resolve(false);
      }, PAIR_TIMEOUT_MS);
      this.pairWaiter = {
        key,
        resolve: (ok) => {
          clearTimeout(timer);
          resolve(ok);
        },
      };
      this.sendSecure({ t: 'pair', proof });
    });
  }
}
