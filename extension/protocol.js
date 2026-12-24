// Chrome Bridge authentication protocol (v3), shared by the extension and the connector. Needs only WebCrypto
// (browsers and Node both have globalThis.crypto.subtle).
//
// Identity: the connector has a P-256 signing key kept per agent (see connector/agent.js),
//           the extension has a persistent, non-extractable signing key.
// Handshake (SIGMA structure):
//   C → E  hello  { sC, eC, info }             sC: static signing key, eC: ephemeral ECDH key (both public)
//   E → C  auth   { sE, eE, sig_E(th) }        th = H(all public keys)
//   C → E  auth   { sig_C(th) }
//   session keys = HKDF(ECDH(eC, eE), th), one AES-GCM key per direction.
//   A man in the middle relaying the handshake can't compute the ECDH secret; swapping ephemeral keys breaks the signature over th.
// After that every frame is encrypted and carries a sequence number, against tampering, replay and reflection.
// Pairing: when the two sides don't trust each other's key yet, the user types the connector's 8-character code into the extension.
//   K = PBKDF2(code, salt = sC), proof = HMAC(K, role ‖ th), bound to this encrypted channel.
//   The code has 40 bits of entropy and goes through PBKDF2, so a captured proof can't be brute-forced offline; the connector limits wrong attempts.

export const PROTOCOL = 3;
export const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // Crockford base32
const PBKDF2_ITERATIONS = 300000;
const subtle = globalThis.crypto.subtle;
const enc = new TextEncoder();
const dec = new TextDecoder();

const SIGN = { name: 'ECDSA', namedCurve: 'P-256' };
const SIGN_ALG = { name: 'ECDSA', hash: 'SHA-256' };
const DH = { name: 'ECDH', namedCurve: 'P-256' };

// ---------- Encoding ----------

export function b64(buf) {
  const u = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
}

export function unb64(s) {
  const bin = atob(s);
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}

function concat(...parts) {
  const bufs = parts.map((p) => (typeof p === 'string' ? enc.encode(p) : new Uint8Array(p)));
  const out = new Uint8Array(bufs.reduce((n, b) => n + 4 + b.length, 0));
  let o = 0;
  for (const b of bufs) {
    new DataView(out.buffer).setUint32(o, b.length);
    out.set(b, o + 4);
    o += 4 + b.length;
  }
  return out;
}

// ---------- Keys ----------

export const newSigningKey = (extractable = false) => subtle.generateKey(SIGN, extractable, ['sign', 'verify']);
export const newEphemeral = () => subtle.generateKey(DH, false, ['deriveBits']);
export const exportPub = async (key) => b64(await subtle.exportKey('raw', key));

export async function fingerprint(pubB64) {
  const h = new Uint8Array(await subtle.digest('SHA-256', unb64(pubB64)));
  return [...h.subarray(0, 4)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

export async function transcript({ sC, eC, sE, eE }) {
  return new Uint8Array(await subtle.digest('SHA-256', concat('chrome-bridge/3', unb64(sC), unb64(eC), unb64(sE), unb64(eE))));
}

export async function sign(privKey, role, th) {
  return b64(await subtle.sign(SIGN_ALG, privKey, concat('sig-' + role, th)));
}

export async function verify(pubB64, sigB64, role, th) {
  try {
    const pub = await subtle.importKey('raw', unb64(pubB64), SIGN, false, ['verify']);
    return await subtle.verify(SIGN_ALG, pub, unb64(sigB64), concat('sig-' + role, th));
  } catch {
    return false;
  }
}

// One key per direction: the role decides send/recv, so a frame can't be reflected back to its sender
export async function deriveChannel(ephPriv, peerEphB64, th, role) {
  const peer = await subtle.importKey('raw', unb64(peerEphB64), DH, false, []);
  const shared = await subtle.deriveBits({ name: 'ECDH', public: peer }, ephPriv, 256);
  const base = await subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  const key = (label) =>
    subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: th, info: enc.encode(label) },
      base,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  const [c2e, e2c] = await Promise.all([key('c2e'), key('e2c')]);
  return role === 'C' ? new Channel(c2e, e2c) : new Channel(e2c, c2e);
}

export class Channel {
  constructor(sendKey, recvKey) {
    this.sendKey = sendKey;
    this.recvKey = recvKey;
    this.sendSeq = 0;
    this.recvSeq = 0;
    this.queue = Promise.resolve(); // encryption is async; serialize it so sequence numbers match the sending order
  }

  seal(obj) {
    const seq = this.sendSeq++;
    const p = this.queue.then(async () => {
      const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
      const ct = await subtle.encrypt({ name: 'AES-GCM', iv }, this.sendKey, enc.encode(JSON.stringify({ seq, m: obj })));
      const out = new Uint8Array(12 + ct.byteLength);
      out.set(iv);
      out.set(new Uint8Array(ct), 12);
      return out;
    });
    this.queue = p.catch(() => {});
    return p;
  }

  // Throws on a failed decryption or wrong sequence number (tampering, replay, lost frame); the caller should disconnect
  async open(buf) {
    const u = new Uint8Array(buf);
    if (u.length < 29) throw new Error('Frame too short');
    const pt = await subtle.decrypt({ name: 'AES-GCM', iv: u.subarray(0, 12) }, this.recvKey, u.subarray(12));
    const { seq, m } = JSON.parse(dec.decode(pt));
    if (seq !== this.recvSeq) throw new Error(`Wrong sequence number: expected ${this.recvSeq}, got ${seq}`);
    this.recvSeq++;
    return m;
  }
}

// ---------- Pairing code ----------

export function newCode() {
  const r = globalThis.crypto.getRandomValues(new Uint8Array(8));
  return [...r].map((x) => CODE_ALPHABET[x & 31]).join('');
}

export const formatCode = (code) => code.slice(0, 4) + '-' + code.slice(4);

// Tolerant input: case, separators and Crockford's O→0, I/L→1
export function normalizeCode(s) {
  return String(s)
    .toUpperCase()
    .replace(/[\s-]/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1');
}

export async function codeKey(code, sCb64) {
  const base = await subtle.importKey('raw', enc.encode(normalizeCode(code)), 'PBKDF2', false, ['deriveKey']);
  return subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt: concat('pair', unb64(sCb64)), iterations: PBKDF2_ITERATIONS },
    base,
    { name: 'HMAC', hash: 'SHA-256', length: 256 },
    false,
    ['sign', 'verify']
  );
}

export async function pairProof(k, role, th) {
  return b64(await subtle.sign('HMAC', k, concat('pair-' + role, th)));
}

export async function checkPairProof(k, role, th, proofB64) {
  try {
    return await subtle.verify('HMAC', k, unb64(proofB64), concat('pair-' + role, th));
  } catch {
    return false;
  }
}
