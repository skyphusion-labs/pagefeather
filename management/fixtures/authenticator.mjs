// A software authenticator for tests. It makes real ES256 and RS256 passkeys
// and signs with them. It has its own CBOR and DER encoders, so it shares no
// code with the verifier. Each member of `change` spoils one part of a reply.
const text = value => new TextEncoder().encode(value);
export const b64 = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
const hash = async bytes => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
const join = (...parts) => Uint8Array.from(parts.flatMap(part => [...part]));

function head(major, size) {
  if (size < 24) return [major << 5 | size];
  if (size < 256) return [major << 5 | 24, size];
  return [major << 5 | 25, size >> 8, size & 255];
}
// Maps are lists of pairs, so that a test can repeat a key.
export function cbor(value) {
  if (value === true || value === false) return Uint8Array.of(value ? 0xf5 : 0xf4);
  if (typeof value === 'number') return Uint8Array.from(value < 0 ? head(1, -1 - value) : head(0, value));
  if (typeof value === 'string') return join(head(3, text(value).length), text(value));
  if (value instanceof Uint8Array) return join(head(2, value.length), value);
  return join(head(5, value.length), ...value.flatMap(([key, item]) => [cbor(key), cbor(item)]));
}
function der(raw) {
  const integer = bytes => {
    let digits = [...bytes];
    while (digits.length > 1 && digits[0] === 0) digits.shift();
    if (digits[0] & 0x80) digits = [0, ...digits];
    return [2, digits.length, ...digits];
  };
  const body = [...integer(raw.slice(0, 32)), ...integer(raw.slice(32))];
  return Uint8Array.from([0x30, body.length, ...body]);
}

export const UP = 1, UV = 4, BE = 8, BS = 16, AT = 64, ED = 128;

export async function authenticator({ alg = -7, rpId, origin, backup = BE, idLength = 32 }) {
  const parameters = alg === -7 ? { name: 'ECDSA', namedCurve: 'P-256' }
    : { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: Uint8Array.of(1, 0, 1), hash: 'SHA-256' };
  const pair = await crypto.subtle.generateKey(parameters, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const member = name => Uint8Array.from(atob(jwk[name].replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0));
  const cose = alg === -7 ? [[1, 2], [3, -7], [-1, 1], [-2, member('x')], [-3, member('y')]]
    : [[1, 3], [3, -257], [-1, member('n')], [-2, member('e')]];
  const id = crypto.getRandomValues(new Uint8Array(idLength));
  const credentialId = b64(id);
  let count = 0;

  const clientData = (type, challenge, change) => {
    const data = { type, challenge, origin, crossOrigin: false, ...change.clientData };
    return change.clientBytes ? change.clientBytes(JSON.stringify(data)) : text(JSON.stringify(data));
  };
  const authenticatorData = async (flags, counter, tail, change) => join(
    await hash(text(change.rpId ?? rpId)), [change.flags ?? flags],
    [24, 16, 8, 0].map(shift => (counter >>> shift) & 255), tail, change.tail ?? []);

  return {
    credentialId, cose,
    async create({ challenge }, change = {}) {
      const key = cbor(change.cose ?? cose);
      const data = await authenticatorData(UP | UV | AT | backup, change.signCount ?? count,
        join(new Uint8Array(16), [id.length >> 8, id.length & 255], id, key), change);
      const attestation = change.attestation ?? [['fmt', 'none'], ['attStmt', []], ['authData', data]];
      return { credentialId: change.credentialId ?? credentialId,
        clientDataJSON: b64(clientData('webauthn.create', challenge, change)),
        attestationObject: b64(join(cbor(attestation), change.after ?? [])) };
    },
    async get({ challenge }, change = {}) {
      const data = await authenticatorData(UP | UV | backup, change.signCount ?? ++count, [], change);
      const client = clientData('webauthn.get', challenge, change);
      const signed = join(data, await hash(client));
      const signature = new Uint8Array(await crypto.subtle.sign(
        alg === -7 ? { name: 'ECDSA', hash: 'SHA-256' } : 'RSASSA-PKCS1-v1_5', pair.privateKey, signed));
      const wire = alg === -7 ? der(signature) : signature;
      return { credentialId: change.credentialId ?? credentialId, clientDataJSON: b64(client),
        authenticatorData: b64(data), signature: b64(change.signature ? change.signature(wire, signature) : wire) };
    },
  };
}
