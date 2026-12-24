// A WebAuthn verifier on Web Crypto, for ES256 and RS256. It uses no host API
// and no dependency. It reads no clock and no store. The rules are in
// docs/engineering/management-authorization.md, section "Passkeys".
//
// Attestation is parsed and not verified. It proves nothing about the device.
export class WebAuthnError extends Error {
  // code is a fixed word for tests and operators. Never send it to a caller.
  constructor(code) {
    super('WebAuthn ' + code);
    this.name = 'WebAuthnError';
    this.code = code;
  }
}
const need = (condition, code) => { if (!condition) throw new WebAuthnError(code); };

export function encodeBase64url(bytes) {
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}
// One text for one value: no padding, no other alphabet, no loose final bits.
export function decodeBase64url(text) {
  need(typeof text === 'string' && /^[A-Za-z0-9_-]+$/.test(text) && text.length % 4 !== 1, 'malformed');
  const bytes = Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), char => char.charCodeAt(0));
  need(encodeBase64url(bytes) === text, 'malformed');
  return bytes;
}
const sha256 = async bytes => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
const equal = (left, right) => left.length === right.length && left.every((byte, i) => byte === right[i]);

// The CBOR subset that CTAP2 permits: definite lengths, shortest form, no
// duplicate key, no tag and no float. Returns [value, offset of the next byte].
function cborItem(bytes, start, depth) {
  need(depth < 8 && start < bytes.length, 'malformed');
  const major = bytes[start] >> 5, info = bytes[start] & 31;
  let at = start + 1, size = info;
  if (major === 7) {
    need(info >= 20 && info <= 22, 'malformed');
    return [[false, true, null][info - 20], at];
  }
  if (info >= 24) {
    need(info <= 26, 'malformed');
    const width = 1 << (info - 24);
    need(at + width <= bytes.length, 'malformed');
    size = 0;
    for (const byte of bytes.subarray(at, at + width)) size = size * 256 + byte;
    need(size >= [24, 256, 65536][info - 24], 'malformed');
    at += width;
  }
  if (major === 0) return [size, at];
  if (major === 1) return [-1 - size, at];
  if (major === 2 || major === 3) {
    need(size <= bytes.length - at, 'malformed');
    const value = bytes.subarray(at, at + size);
    return [major === 2 ? value : utf8(value), at + size];
  }
  need(major !== 6, 'malformed');
  const read = () => { const [value, next] = cborItem(bytes, at, depth + 1); at = next; return value; };
  if (major === 4) {
    const list = [];
    for (let i = 0; i < size; i++) list.push(read());
    return [list, at];
  }
  const map = new Map();
  for (let i = 0; i < size; i++) {
    const key = read();
    need(['string', 'number'].includes(typeof key) && !map.has(key), 'malformed');
    map.set(key, read());
  }
  return [map, at];
}
// One item and nothing after it.
export function decodeCbor(bytes) {
  const [value, next] = cborItem(bytes, 0, 0);
  need(next === bytes.length, 'malformed');
  return value;
}
function utf8(bytes) {
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw new WebAuthnError('malformed'); }
}

function checkClientData(bytes, { type, challenge, origin }) {
  const text = utf8(bytes);
  let data;
  try { data = JSON.parse(text); } catch { throw new WebAuthnError('malformed'); }
  // A second key of the same name, or space between tokens, does not survive a
  // rewrite. Some Android clients write "/" as "\/", which is the same value.
  need(data !== null && typeof data === 'object' && !Array.isArray(data) &&
    JSON.stringify(data) === text.replaceAll('\\/', '/'), 'malformed');
  need(data.type === type, 'type');
  need(typeof challenge === 'string' && challenge.length > 0 && data.challenge === challenge, 'challenge');
  need(typeof origin === 'string' && data.origin === origin, 'origin');
  need((data.crossOrigin === undefined || data.crossOrigin === false) && data.topOrigin === undefined, 'cross_origin');
}

// registering selects the form that must hold a new credential.
async function parseAuthenticatorData(bytes, rpId, registering) {
  need(bytes.length >= 37, 'malformed');
  need(typeof rpId === 'string' && rpId.length > 0 &&
    equal(bytes.subarray(0, 32), await sha256(new TextEncoder().encode(rpId))), 'rp_id');
  const flags = bytes[32];
  need(flags & 0x01, 'user_presence');
  need(flags & 0x04, 'user_verification');
  const backupEligible = Boolean(flags & 0x08), backupState = Boolean(flags & 0x10);
  need(backupEligible || !backupState, 'backup_flags');
  const signCount = new DataView(bytes.buffer, bytes.byteOffset).getUint32(33);
  need(Boolean(flags & 0x40) === registering, 'malformed');
  const result = { signCount, backupEligible, backupState };
  let at = 37;
  if (registering) {
    need(bytes.length >= 55, 'malformed');
    const length = bytes[53] * 256 + bytes[54];
    at = 55 + length;
    need(length >= 1 && length <= 1023 && at < bytes.length, 'credential_id');
    result.credentialId = bytes.subarray(55, at);
    const [, next] = cborItem(bytes, at, 0);
    result.publicKey = bytes.subarray(at, next);
    at = next;
  }
  if (flags & 0x80) {
    const [extensions, next] = cborItem(bytes, at, 0);
    need(extensions instanceof Map, 'malformed');
    at = next;
  }
  need(at === bytes.length, 'malformed');
  return result;
}

// The P-256 curve of FIPS 186. Deno imports a point that is not on the curve, and
// other hosts refuse it, so this check is here and not left to the host.
const P = 2n ** 256n - 2n ** 224n + 2n ** 192n + 2n ** 96n - 1n;
const B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn;
const number = bytes => bytes.reduce((value, byte) => value << 8n | BigInt(byte), 0n);
function onCurve(x, y) {
  return x < P && y < P && (y * y - x * x * x + 3n * x - B) % P === 0n;
}

// A COSE key with exactly the members of its type, as a Web Crypto key.
async function importKey(bytes) {
  const cose = decodeCbor(bytes);
  need(cose instanceof Map, 'public_key');
  const field = (label, length) => {
    const value = cose.get(label);
    need(value instanceof Uint8Array && (length === undefined || value.length === length), 'public_key');
    return value;
  };
  const algorithm = cose.get(3);
  need(algorithm === -7 || algorithm === -257, 'algorithm');
  let format, data, parameters, signatureLength;
  if (algorithm === -7) {
    need(cose.size === 5 && cose.get(1) === 2 && cose.get(-1) === 1, 'public_key');
    const x = field(-2, 32), y = field(-3, 32);
    need(onCurve(number(x), number(y)), 'public_key');
    format = 'raw';
    data = Uint8Array.from([4, ...x, ...y]);
    parameters = { name: 'ECDSA', namedCurve: 'P-256' };
  } else {
    const n = field(-1), e = field(-2);
    signatureLength = n.length;
    // 2048 to 4096 bits, and the one exponent that authenticators use.
    need(cose.size === 4 && cose.get(1) === 3 && n.length >= 256 && n.length <= 512 &&
      n[0] >= (n.length === 256 ? 0x80 : 1) && n.at(-1) % 2 === 1 && equal(e, [1, 0, 1]), 'public_key');
    format = 'jwk';
    data = { kty: 'RSA', n: encodeBase64url(n), e: encodeBase64url(e) };
    parameters = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };
  }
  try { return { algorithm, signatureLength, key: await crypto.subtle.importKey(format, data, parameters, false, ['verify']) }; }
  catch { throw new WebAuthnError('public_key'); }
}

// ES256 arrives as strict DER. Web Crypto needs the two 32-byte numbers.
export function derToRaw(der) {
  const raw = new Uint8Array(64);
  need(der.length >= 8 && der.length <= 72 && der[0] === 0x30 && der[1] === der.length - 2, 'signature');
  let at = 2;
  for (const end of [32, 64]) {
    const length = der[at + 1], value = der.subarray(at + 2, at + 2 + length);
    need(der[at] === 2 && length >= 1 && length <= 33 && value.length === length, 'signature');
    const padded = value[0] === 0;
    // Positive, and a leading zero only where the sign bit needs it.
    need(value[0] < 0x80 && (padded ? length > 1 && value[1] >= 0x80 : length <= 32), 'signature');
    const digits = padded ? value.subarray(1) : value;
    raw.set(digits, end - digits.length);
    at += 2 + length;
  }
  need(at === der.length, 'signature');
  return raw;
}

// publicKey is the COSE key. Resolves for a valid signature and rejects otherwise.
export async function verifySignature(publicKey, signature, signed) {
  const { algorithm, signatureLength, key } = await importKey(publicKey);
  let valid;
  if (algorithm === -7) {
    valid = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, derToRaw(signature), signed);
  } else {
    need(signature.length === signatureLength, 'signature');
    valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, signature, signed);
  }
  need(valid === true, 'signature');
}

// Each binary input and output is base64url text. origin and rpId are the values
// of this service, and challenge is the one that this service made.
export async function verifyRegistration({ credentialId, clientDataJSON, attestationObject, challenge, origin, rpId }) {
  checkClientData(decodeBase64url(clientDataJSON), { type: 'webauthn.create', challenge, origin });
  const attestation = decodeCbor(decodeBase64url(attestationObject));
  need(attestation instanceof Map && attestation.size === 3 && typeof attestation.get('fmt') === 'string' &&
    attestation.get('attStmt') instanceof Map && attestation.get('authData') instanceof Uint8Array, 'malformed');
  const data = await parseAuthenticatorData(attestation.get('authData'), rpId, true);
  need(equal(data.credentialId, decodeBase64url(credentialId)), 'credential_id');
  await importKey(data.publicKey);
  return { credentialId, publicKey: encodeBase64url(data.publicKey), signCount: data.signCount,
    backupEligible: data.backupEligible, backupState: data.backupState };
}

// passkey is the stored record: { credentialId, publicKey, signCount, backupEligible }.
export async function verifyAssertion({ credentialId, clientDataJSON, authenticatorData, signature, challenge, origin, rpId, passkey }) {
  need(typeof passkey?.credentialId === 'string' && credentialId === passkey.credentialId, 'credential_id');
  const clientData = decodeBase64url(clientDataJSON), data = decodeBase64url(authenticatorData);
  checkClientData(clientData, { type: 'webauthn.get', challenge, origin });
  const { signCount, backupEligible, backupState } = await parseAuthenticatorData(data, rpId, false);
  // This flag is fixed when the passkey is made.
  need(backupEligible === passkey.backupEligible, 'backup_flags');
  const signed = new Uint8Array(data.length + 32);
  signed.set(data);
  signed.set(await sha256(clientData), data.length);
  await verifySignature(decodeBase64url(passkey.publicKey), decodeBase64url(signature), signed);
  // Zero twice means that the authenticator has no counter. The store checks
  // this again in the statement that uses the challenge.
  need(signCount > passkey.signCount || (signCount === 0 && passkey.signCount === 0), 'counter');
  return { signCount, backupState };
}
