import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { AT, BE, BS, ED, UP, UV, authenticator, b64, cbor } from './fixtures/authenticator.mjs';
import { decodeBase64url, decodeCbor, derToRaw, encodeBase64url, verifyAssertion, verifyRegistration,
  verifySignature } from './webauthn.mjs';

const origin = 'https://manage.example', rpId = 'manage.example';
const challenge = b64(new Uint8Array(32).fill(7));
const expected = { challenge, origin, rpId };
const refuses = (code, promise, message = code) =>
  assert.rejects(promise, error => error.name === 'WebAuthnError' && error.code === code || assert.fail(message + ': got ' + error), message);
const algorithms = { ES256: -7, RS256: -257 };
async function registered(alg, options = {}) {
  const device = await authenticator({ alg, rpId, origin, ...options });
  const passkey = await verifyRegistration({ ...await device.create({ challenge }), ...expected });
  return { device, passkey };
}

// Vectors that this repository did not make.
const fixed = JSON.parse(readFileSync(new URL('./fixtures/webauthn-vectors.json', import.meta.url), 'utf8'));
const place = { origin: fixed.origin, rpId: fixed.rpId };
const vector = name => ({ ...fixed.vectors[name] });
const publicKeyOf = attestationObject => {
  const data = decodeCbor(decodeBase64url(attestationObject)).get('authData');
  return data.subarray(55 + data[53] * 256 + data[54]);
};
test('W3C vectors: a registration and its assertion verify', async () => {
  for (const name of ['packed.ES256', 'tpm.ES256']) {
    const { registration, authentication } = vector(name);
    const passkey = await verifyRegistration({ ...registration, ...place });
    assert.equal(passkey.credentialId, registration.credentialId);
    assert.equal(passkey.backupEligible, true);
    const assertion = { credentialId: registration.credentialId, ...authentication, ...place, passkey };
    assert.deepEqual(await verifyAssertion(assertion), { signCount: 0, backupState: false }, name);
    await refuses('challenge', verifyAssertion({ ...assertion, challenge: registration.challenge }));
  }
  const rsa = await verifyRegistration({ ...vector('packed.RS256').registration, ...place });
  assert.deepEqual([rsa.backupEligible, rsa.backupState], [true, true]);
});
test('W3C vectors: a signature verifies apart from the flags, and each other vector is refused', async () => {
  for (const name of ['none.ES256', 'packed-self.ES256', 'none.ES256.long-credential-id', 'packed.RS256']) {
    const { registration, authentication: a } = vector(name);
    const data = decodeBase64url(a.authenticatorData);
    const clientHash = new Uint8Array(await crypto.subtle.digest('SHA-256', decodeBase64url(a.clientDataJSON)));
    const key = publicKeyOf(registration.attestationObject), signature = decodeBase64url(a.signature);
    await verifySignature(key, signature, Uint8Array.from([...data, ...clientHash]));
    clientHash[0] ^= 1;
    await refuses('signature', verifySignature(key, signature, Uint8Array.from([...data, ...clientHash])), name);
  }
  for (const [name, code] of [['none.ES256', 'user_verification'], ['none.ES256.long-credential-id', 'user_verification'],
    ['none.ES256.crossOrigin', 'cross_origin'], ['none.ES256.topOrigin', 'cross_origin']]) {
    await refuses(code, verifyRegistration({ ...vector(name).registration, ...place }), name);
  }
  for (const name of ['packed-self.ES256', 'packed.RS256']) {
    const { registration, authentication } = vector(name);
    const passkey = await verifyRegistration({ ...registration, ...place });
    await refuses('user_verification', verifyAssertion({ credentialId: passkey.credentialId, ...authentication, ...place, passkey }), name);
  }
  for (const name of ['packed.ES384', 'packed.EdDSA']) {
    const { registration } = vector(name);
    await refuses('algorithm', verifySignature(publicKeyOf(registration.attestationObject), new Uint8Array(70), new Uint8Array(1)), name);
  }
});

for (const [name, alg] of Object.entries(algorithms)) {
  test(name + ': a new passkey registers and signs', async () => {
    const { device, passkey } = await registered(alg);
    assert.deepEqual({ ...passkey, publicKey: undefined }, { credentialId: device.credentialId, publicKey: undefined,
      signCount: 0, backupEligible: true, backupState: false });
    assert.deepEqual(await verifyAssertion({ ...await device.get({ challenge }), ...expected, passkey }),
      { signCount: 1, backupState: false });
    // Many signatures, so that both lengths of a DER number occur.
    for (let i = 0; i < 40; i++) {
      await verifyAssertion({ ...await device.get({ challenge }), ...expected, passkey });
    }
  });
  test(name + ': a changed signature, message or key is refused', async () => {
    const { device, passkey } = await registered(alg);
    const other = (await registered(alg)).passkey;
    const verify = (reply, change) => verifyAssertion({ ...reply, ...expected, passkey, ...change });
    const good = await device.get({ challenge });
    await verify(good);
    await refuses('signature', verify(good, { passkey: { ...passkey, publicKey: other.publicKey } }), 'other key');
    const data = decodeBase64url(good.authenticatorData);
    data[36] ^= 0x40;
    await refuses('signature', verify(good, { authenticatorData: b64(data) }), 'changed counter');
    for (const at of [0, 1, 3, 20, -1]) {
      await refuses('signature', verify(await device.get({ challenge }, { signature: wire => {
        const bytes = wire.slice(); bytes.set([bytes.at(at) ^ 1], at < 0 ? bytes.length + at : at); return bytes;
      } })), 'signature byte ' + at);
    }
    await refuses('signature', verify(await device.get({ challenge }, { signature: wire => Uint8Array.from([...wire, 0]) })), 'one more byte');
    await refuses('signature', verify(await device.get({ challenge }, { signature: wire => wire.slice(0, -1) })), 'one byte less');
  });
}

test('client data: type, challenge, origin and frame', async () => {
  const { device, passkey } = await registered(-7);
  const changes = [
    ['type', { type: 'webauthn.get' }, { type: 'webauthn.create' }],
    ['type', { type: undefined }],
    ['challenge', { challenge: b64(new Uint8Array(32)) }],
    ['challenge', { challenge: challenge + '=' }],
    ['origin', { origin: 'https://manage.example.' }],
    ['origin', { origin: 'https://manage.example:8443' }],
    ['origin', { origin: 'http://manage.example' }],
    ['origin', { origin: 'https://a.manage.example' }],
    ['origin', { origin: [origin] }],
    ['cross_origin', { crossOrigin: true }],
    ['cross_origin', { crossOrigin: 'false' }],
    ['cross_origin', { crossOrigin: null }],
    ['cross_origin', { topOrigin: 'https://evil.example' }],
    ['cross_origin', { topOrigin: origin }],
  ];
  for (const [code, create, get = create] of changes) {
    await refuses(code, verifyRegistration({ ...await device.create({ challenge }, { clientData: create }), ...expected }), JSON.stringify(create));
    await refuses(code, verifyAssertion({ ...await device.get({ challenge }, { clientData: get }), ...expected, passkey }), JSON.stringify(get));
  }
  // An unknown member and an absent crossOrigin are valid.
  await verifyAssertion({ ...await device.get({ challenge }, { clientData: { crossOrigin: undefined, other: 1 } }), ...expected, passkey });
  // The expected values must exist. Two missing values are not equal values.
  for (const [code, missing] of [['challenge', { challenge: undefined }], ['origin', { origin: undefined }], ['rp_id', { rpId: undefined }]]) {
    const reply = await device.get({ challenge }, { clientData: missing });
    await refuses(code, verifyAssertion({ ...reply, ...expected, passkey, ...missing }), 'missing ' + code);
  }
});

test('client data: malformed text is refused', async () => {
  const { device, passkey } = await registered(-7);
  const encode = value => new TextEncoder().encode(value);
  const verify = async clientBytes => verifyAssertion({ ...await device.get({ challenge }, { clientBytes }), ...expected, passkey });
  await verify(json => encode(json));
  await verify(json => encode(json.replaceAll('/', '\\/')));
  // The control for 'bad UTF-8': the same text with a valid byte is accepted.
  const extra = json => encode(json.slice(0, -1) + ',"x":"?"}');
  await verify(extra);
  for (const [name, change] of Object.entries({
    'trailing data': json => encode(json + '{}'),
    'trailing space': json => encode(json + ' '),
    'byte order mark': json => Uint8Array.from([0xef, 0xbb, 0xbf, ...encode(json)]),
    'bad UTF-8': json => extra(json).map(byte => byte === 63 ? 0xff : byte),
    'second origin first': json => encode('{"origin":"https://evil.example",' + json.slice(1)),
    'second origin last': json => encode(json.replace(/}$/, ',"origin":"' + origin + '"}')),
    'escaped key': json => encode(json.replace('"origin"', '"\\u006frigin"')),
    'a list': json => encode('[' + json + ']'),
    'null': () => encode('null'),
    'not JSON': () => encode('{'),
  })) await refuses('malformed', verify(change), name);
  await refuses('malformed', verifyAssertion({ ...await device.get({ challenge }), clientDataJSON: '', ...expected, passkey }));
});

test('authenticator data: RP ID, flags and length', async () => {
  const { device, passkey } = await registered(-7);
  const create = async change => verifyRegistration({ ...await device.create({ challenge }, change), ...expected });
  const get = async change => verifyAssertion({ ...await device.get({ challenge }, change), ...expected, passkey });
  for (const verify of [create, get]) {
    const credential = verify === create ? AT : 0;
    await verify({ flags: UP | UV | BE | BS | credential });
    await verify({ flags: UP | UV | BE | ED | credential, tail: cbor([['credProtect', 2]]) });
    for (const [code, change] of [
      ['rp_id', { rpId: 'example' }], ['rp_id', { rpId: 'a.manage.example' }], ['rp_id', { rpId: 'Manage.example' }],
      ['user_presence', { flags: UV | BE | credential }], ['user_verification', { flags: UP | BE | credential }],
      ['backup_flags', { flags: UP | UV | BS | credential }],
      ['malformed', { flags: UP | UV | BE | (credential ^ AT) }],
      ['malformed', { flags: UP | UV | BE | ED | credential }],
      ['malformed', { flags: UP | UV | BE | ED | credential, tail: cbor(1) }],
      ['malformed', { flags: UP | UV | BE | ED | credential, tail: [...cbor([]), 0] }],
      ['malformed', { tail: [0] }], ['malformed', { tail: cbor([['credProtect', 2]]) }],
    ]) await refuses(code, verify(change), verify.name + ' ' + JSON.stringify(change));
  }
  await refuses('backup_flags', get({ flags: UP | UV }), 'backup eligibility changed');
  const good = await device.get({ challenge });
  await refuses('malformed', verifyAssertion({ ...good, authenticatorData: b64(decodeBase64url(good.authenticatorData).subarray(0, 36)), ...expected, passkey }));
});

test('counter: it grows, or it is zero both times', async () => {
  const { device, passkey } = await registered(-7);
  const get = async (stored, signCount) => verifyAssertion({ ...await device.get({ challenge }, { signCount }), ...expected,
    passkey: { ...passkey, signCount: stored } });
  assert.equal((await get(0, 0)).signCount, 0);
  assert.equal((await get(5, 6)).signCount, 6);
  assert.equal((await get(5, 0xffffffff)).signCount, 0xffffffff);
  for (const [stored, sent] of [[5, 5], [5, 4], [5, 0]]) await refuses('counter', get(stored, sent), stored + ' then ' + sent);
});

test('credential ID: the reply, the authenticator and the stored passkey agree', async () => {
  const { device, passkey } = await registered(-7);
  const other = b64(new Uint8Array(32));
  await refuses('credential_id', verifyRegistration({ ...await device.create({ challenge }, { credentialId: other }), ...expected }));
  await refuses('credential_id', verifyAssertion({ ...await device.get({ challenge }, { credentialId: other }), ...expected, passkey }));
  await refuses('credential_id', verifyAssertion({ ...await device.get({ challenge }), ...expected, passkey: null }));
  await registered(-7, { idLength: 1023 });
  await refuses('credential_id', registered(-7, { idLength: 1024 }));
  await refuses('credential_id', registered(-7, { idLength: 0 }));
});

test('public key: only an exact ES256 or RS256 key', async () => {
  const es = await authenticator({ rpId, origin }), rs = await authenticator({ alg: -257, rpId, origin });
  const create = async (device, cose) => verifyRegistration({ ...await device.create({ challenge }, { cose }), ...expected });
  const set = (cose, key, value) => cose.map(pair => pair[0] === key ? [key, value] : pair);
  await create(es, es.cose);
  await create(rs, rs.cose);
  const n = rs.cose[2][1];
  for (const [code, device, cose, name] of [
    ['algorithm', es, set(es.cose, 3, -8), 'EdDSA'], ['algorithm', es, set(es.cose, 3, -35), 'ES384'],
    ['algorithm', rs, set(rs.cose, 3, -37), 'PS256'], ['algorithm', rs, set(rs.cose, 3, -65535), 'RS1'],
    ['algorithm', es, es.cose.filter(([key]) => key !== 3), 'no algorithm'],
    ['public_key', es, set(es.cose, 1, 3), 'wrong type'], ['public_key', es, set(es.cose, -1, 2), 'wrong curve'],
    ['public_key', es, set(es.cose, 3, -257), 'the other algorithm'], ['public_key', rs, set(rs.cose, 3, -7), 'the other algorithm'],
    ['public_key', es, set(es.cose, -3, new Uint8Array(32)), 'off the curve'],
    ['public_key', es, set(set(es.cose, -2, new Uint8Array(32)), -3, new Uint8Array(32)), 'the point zero'],
    ['public_key', es, set(es.cose, -2, new Uint8Array(31)), 'short x'],
    ['public_key', es, set(es.cose, -3, true), 'compressed point'],
    ['public_key', es, [...es.cose, [-4, new Uint8Array(32)]], 'a private key member'],
    ['public_key', rs, [...rs.cose, [-3, new Uint8Array(32)]], 'one member more'],
    ['public_key', rs, set(rs.cose, -1, Uint8Array.of(255, ...n.subarray(129))), '1024 bits'],
    ['public_key', rs, set(rs.cose, -1, Uint8Array.of(0, ...n)), 'leading zero'],
    ['public_key', rs, set(rs.cose, -1, Uint8Array.of(...n.subarray(0, 255), 2)), 'even modulus'],
    ['public_key', rs, set(rs.cose, -1, new Uint8Array(513).fill(255)), 'more than 4096 bits'],
    ['public_key', rs, set(rs.cose, -2, Uint8Array.of(1)), 'exponent 1'],
    ['public_key', rs, set(rs.cose, -2, Uint8Array.of(3)), 'exponent 3'],
    ['malformed', es, [...es.cose, [3, -7]], 'a key twice'],
  ]) await refuses(code, create(device, cose), name);
});

test('attestation: any statement parses and gives no trust; a wrong object is refused', async () => {
  const device = await authenticator({ rpId, origin });
  const good = decodeCbor(decodeBase64url((await device.create({ challenge })).attestationObject));
  const parts = [['fmt', 'packed'], ['attStmt', [['alg', -7], ['sig', new Uint8Array(3)]]], ['authData', good.get('authData')]];
  const create = async change => verifyRegistration({ ...await device.create({ challenge }, change), ...expected });
  // The false signature is accepted: this service does not read the statement.
  assert.deepEqual(Object.keys(await create({ attestation: parts })),
    ['credentialId', 'publicKey', 'signCount', 'backupEligible', 'backupState']);
  for (const change of [{ after: [0] }, { attestation: parts.slice(1) }, { attestation: [...parts, ['ep', true]] },
    { attestation: [parts[0], ['attStmt', 1], parts[2]] }, { attestation: [parts[0], parts[1], ['authData', 'x']] },
    { attestation: [...parts, parts[2]] }, { attestation: 'none' }]) {
    await refuses('malformed', create(change), JSON.stringify(Object.keys(change)));
  }
});

test('CBOR: one item, in its shortest form', () => {
  const bytes = hex => Uint8Array.from(hex.match(/../g) ?? [], pair => parseInt(pair, 16));
  // From RFC 8949, appendix A.
  for (const [hex, value] of [['00', 0], ['17', 23], ['1818', 24], ['1903e8', 1000], ['1a000f4240', 1000000], ['20', -1],
    ['3903e7', -1000], ['f4', false], ['f5', true], ['f6', null], ['6449455446', 'IETF'], ['62c3bc', '\u00fc'],
    ['83010203', [1, 2, 3]]]) assert.deepEqual(decodeCbor(bytes(hex)), value, hex);
  assert.deepEqual(decodeCbor(bytes('a201020304')), new Map([[1, 2], [3, 4]]));
  assert.deepEqual(decodeCbor(bytes('4401020304')), bytes('01020304'));
  for (const [name, hex] of Object.entries({
    'empty': '', 'trailing byte': '0000', 'long form': '1817', 'long form of 16 bits': '190017', 'long form of 32 bits': '1a000003e8',
    '64 bits': '1b000000e8d4a51000', 'cut number': '19', 'cut bytes': '4401', 'cut map': 'a201', 'cut list': '8301',
    'length past the end': '5affffffff', 'many items': '9affffffff', 'indefinite bytes': '5f42010243030405ff',
    'indefinite map': 'bf6346756ef5ff', 'break': 'ff', 'tag': 'c001', 'half float': 'f93c00', 'double': 'fb3ff199999999999a',
    'undefined': 'f7', 'simple': 'f818', 'reserved': '1c', 'bad UTF-8': '61ff', 'same key twice': 'a201020103',
    'key is a map': 'a1a001', 'too deep': '81'.repeat(8) + '01',
  })) assert.throws(() => decodeCbor(bytes(hex)), { code: 'malformed' }, name);
});

test('DER: only the one correct form of two numbers', () => {
  const raw = Uint8Array.from({ length: 64 }, (_, i) => i + 1);
  const wrap = (...body) => Uint8Array.from([0x30, body.length, ...body]);
  const r = [2, 32, ...raw.subarray(0, 32)], s = [2, 32, ...raw.subarray(32)];
  assert.deepEqual(derToRaw(wrap(...r, ...s)), raw);
  const high = new Uint8Array(32).fill(0x80);
  assert.deepEqual(derToRaw(wrap(2, 33, 0, ...high, 2, 1, 5)), Uint8Array.from([...high, ...new Uint8Array(31), 5]));
  for (const [name, der] of Object.entries({
    'empty': new Uint8Array(), 'raw form': raw, 'not a sequence': Uint8Array.from([0x31, 68, ...r, ...s]),
    'long length form': Uint8Array.from([0x30, 0x81, 68, ...r, ...s]), 'byte after the sequence': Uint8Array.from([...wrap(...r, ...s), 0]),
    'byte in the sequence': wrap(...r, ...s, 0), 'third number': wrap(2, 1, 1, 2, 1, 1, 2, 1, 1), 'one number': wrap(...r, 5, 0),
    'negative': wrap(2, 32, ...high, ...s), 'padded': wrap(2, 2, 0, 1, ...s), 'zero length': wrap(2, 0, ...s, 0, 0),
    '33 digits': wrap(2, 33, 1, ...raw.subarray(0, 32), 2, 1, 1), 'number past the end': wrap(...r, 2, 33, ...raw.subarray(32)),
    'wrong tag': wrap(...r, 3, 32, ...raw.subarray(32)),
  })) assert.throws(() => derToRaw(der), { code: 'signature' }, name);
});

test('base64url: one text for one value', () => {
  assert.equal(encodeBase64url(decodeBase64url('-_8')), '-_8');
  for (const value of ['', 'A', 'AB', '+/8', '-_8=', ' -_8', '-_8\n', undefined, 5]) {
    assert.throws(() => decodeBase64url(value), { code: 'malformed' }, String(value));
  }
});
