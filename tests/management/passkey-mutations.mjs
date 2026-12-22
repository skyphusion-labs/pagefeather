// Named mutants for the passkey rules (#3865). Each edit removes one rule, and the
// named test must then fail. CI runs all of them. --check reads the anchors only.
// --only=<id> runs one mutant. The tests run in Deno, because Deno alone imports a
// key that is not on the curve, so only there is that rule visible.
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { refuseUnparsed } from './parses.mjs';
import { refuseRepeatedIds, refuseSurvivors, survived } from './survivors.mjs';

const source = resolve(import.meta.dirname, '../../management');
const read = file => readFileSync(join(source, file), 'utf8');
const verifier = 'webauthn.mjs', flow = 'passkeys.mjs', store = 'store.mjs';
// [id, file, from, to, start of the test name]
const mutants = [
  ['P01', verifier, "need(data.type === type, 'type');", '', 'client data: type'],
  ['P02', verifier, 'data.challenge === challenge', 'true', 'W3C vectors: a registration'],
  ['P03', verifier, 'data.origin === origin', 'true', 'registration: a link and its challenge'],
  ['P04', verifier, '(data.crossOrigin === undefined || data.crossOrigin === false)', 'true', 'W3C vectors: a signature'],
  ['P05', verifier, ' && data.topOrigin === undefined', '', 'client data: type'],
  ['P06', verifier, "JSON.stringify(data) === text.replaceAll('\\\\/', '/')", 'true', 'client data: malformed'],
  ['P07', verifier, 'equal(bytes.subarray(0, 32), await sha256(new TextEncoder().encode(rpId)))', 'true', 'authenticator data'],
  ['P08', verifier, "need(flags & 0x01, 'user_presence');", '', 'authenticator data'],
  ['P09', verifier, "need(flags & 0x04, 'user_verification');", '', 'authenticator data'],
  ['P10', verifier, "need(backupEligible || !backupState, 'backup_flags');", '', 'authenticator data'],
  ['P11', verifier, "need(at === bytes.length, 'malformed');", '', 'authenticator data'],
  ['P12', verifier, "need(backupEligible === passkey.backupEligible, 'backup_flags');", '', 'authenticator data'],
  ['P13', verifier, 'signCount > passkey.signCount ||', 'true ||', 'counter: it grows'],
  ['P14', verifier, "need(valid === true, 'signature');", '', 'RS256: a changed signature'],
  ['P15', verifier, "need(onCurve(number(x), number(y)), 'public_key');", '', 'public key: only'],
  ['P16', verifier, "need(algorithm === -7 || algorithm === -257, 'algorithm');", '', 'public key: only'],
  ['P17', verifier, 'n.length >= 256 && ', '', 'public key: only'],
  ['P18', verifier, ' && equal(e, [1, 0, 1])', '', 'public key: only'],
  ['P19', verifier, 'cose.size === 5 && ', '', 'public key: only'],
  ['P20', verifier, "need(equal(data.credentialId, decodeBase64url(credentialId)), 'credential_id');", '', 'credential ID'],
  ['P21', verifier, "need(next === bytes.length, 'malformed');", '', 'CBOR: one item'],
  ['P22', verifier, ' && !map.has(key)', '', 'CBOR: one item'],
  ['P23', verifier, "need(size >= [24, 256, 65536][info - 24], 'malformed');", '', 'CBOR: one item'],
  ['P24', verifier, "need(at === der.length, 'signature');", '', 'DER: only'],
  ['P25', verifier, 'length > 1 && value[1] >= 0x80', 'true', 'DER: only'],
  ['P26', verifier, "need(encodeBase64url(bytes) === text, 'malformed');", '', 'base64url: one text'],
  ['P27', verifier, 'attestation.size === 3 && ', '', 'attestation: any statement'],
  ['P28', verifier, 'const digits = padded ? value.subarray(1) : value;', 'const digits = value;', 'ES256: a new passkey'],
  ['P29', verifier, 'equal(e, [1, 0, 1])', 'equal(e, [3])', 'RS256: a new passkey'],
  ['P30', verifier, 'await verifySignature(decodeBase64url(passkey.publicKey), decodeBase64url(signature), signed);', '', 'ES256: a changed signature'],
  ['P31', flow, 'url.hostname !== rpId || ', '', 'N18: the RP ID'],
  ['P32', flow, " && !hostname.endsWith('.' + rpId)", '', 'N18: the RP ID'],
  ['P33', flow, "request.headers.has('authorization') || ", '', 'N18 N23: each route'],
  ['P34', flow, "request.headers.get('sec-fetch-site') !== 'same-origin' ||", 'false ||', 'N18 N23: each route'],
  ['P35', flow, "request.headers.get('origin') !== flow.origin", 'false', 'N18 N23: each route'],
  ['P36', flow, "if (request.headers.get('content-type') !== 'application/json') return failure('unsupported_media_type');", '', 'N18 N23: each route'],
  ['P37', flow, 'size > MAX_BODY', 'false', 'N18 N23: each route'],
  ['P38', flow, 'JSON.stringify(input) !== text || ', '', 'N18 N23: each route'],
  ['P39', flow, 'Object.keys(input).sort().join() !== [...fields].sort().join() ||', '', 'N18 N23: each route'],
  ['P40', flow, 'reader.cancel().catch(() => {});', '', 'an endless body'],
  ['P41', flow, "if (result.kind !== 'ok') return failure(result.kind, result.retryAfter);", "if (result.kind !== 'ok') return reply(statuses[result.kind], result);", 'a reply has a fixed code'],
  ['P42', flow, "['register', 'confirm', 'refuse']", "['register', 'confirm', 'refuse', 'login']", 'N25: the purposes'],
  ['P43', 'http.mjs', 'const pages = writeStore && origin?.rpId', 'const pages = origin?.rpId', 'the routes are off'],
  ['P44', flow, 'nonce, purpose, ...record]', 'nonce, ...record]', 'N23: each part'],
  ['P45', flow, 'row.digest, row.enrollment_revision, row.policy_revision);', 'row.enrollment_revision, row.policy_revision);', 'N23: a confirmation is for one record'],
  ['P46', flow, "need(decisions.includes(purpose), 'purpose');", '', 'N23: a confirmation is for one record'],
  ['P47', flow, "need(passkey?.enabled === 1, 'passkey');", '', 'a passkey registers from a link'],
  ['P48', flow, 'credentialId, signCount, backupState }));', 'credentialId, signCount, backupState: false }));', 'a passkey registers from a link'],
  ['P49', flow, "if (result.kind === 'unknown') result = await store.resolve(result.claimId);", '', 'a lost reply'],
  ['P50', flow, "actor: 'passkey-page', tenant, site,\n        purpose: 'register'", "actor: link, tenant, site,\n        purpose: 'register'", 'N11: a dump'],
  ['P51', flow, 'row && accepts.includes(row.required_action)', 'row', 'a passkey does not decide site work'],
  ['P52', flow, "need(adminHostAllowed(row.admin_origin, rpId), 'admin_host');", '', 'a passkey does not decide site work'],
  ['P53', flow, 'policy?.self_confirm === 1', 'true', 'a policy for two people'],
  ['P54', flow, "'cache-control': 'no-store'", "'cache-control': 'public'", 'routes: the four handlers'],
  ['P55', store, 'AND c.policy_revision = o.policy_revision AND c.used_claim IS NULL', 'AND c.policy_revision = o.policy_revision', 'a challenge works once'],
  ['P56', store, 'conditions.push(startPermitted, onePersonConfirms, passkeyGranted, ', 'conditions.push(startPermitted, onePersonConfirms, ', 'a passkey, grant or policy'],
  ['P57', flow, 'async ({ tenant, site, link }) =>', 'async ({ tenant, site, link, ttl }, MAX_TTL = { challenge: ttl ?? 300000 }) =>', 'the challenge lifetime'],
  ['P58', flow, 'async ({ tenant, site, operationId, purpose }) =>', 'async ({ tenant, site, operationId, purpose, ttl }, MAX_TTL = { challenge: ttl ?? 300000 }) =>', 'the challenge lifetime'],
  ['P59', flow, 'adminOrigin: enrolled.admin_origin, options: {', 'adminOrigin: origin, options: {', 'the admin address of a registration'],
  ['P60', flow, "need(retryAfter !== null, 'store');", '', 'registration: a link and its challenge'],
  ['P61', flow, '{ error: { kind, retryAfter } }', '{ error: { kind } }', 'a full limit of challenges'],
  ['P62', flow, 'signCount: repeat ? 0 : passkey.sign_count', 'signCount: passkey.sign_count', 'a test change ends'],
  ['P63', flow, 'final: state !== \'running\'', 'final: true', 'a test change ends'],
  ['P64', flow, 'const end = await completeTestChange(store, { tenant, site, operationId });', "const end = { kind: 'completed' };", 'a test change ends'],
  ['P65', flow, "const repeat = purpose === 'confirm' && ", 'const repeat = ', 'a test change ends'],
  ['P66', flow, "if (purpose === 'confirm') await store.operations.completeLeftTest({ tenant, site });", '', 'a confirmation first ends'],
  ['P67', flow, "if (purpose === 'confirm') await store", 'await store', 'a confirmation first ends'],
  ['P68', flow, 'const { signCount, backupState } = await verifyAssertion', 'await store.operations.completeLeftTest({ tenant, site });\n      const { signCount, backupState } = await verifyAssertion', 'a confirmation first ends'],
  ['P69', flow, 'const policy = await', 'await store.operations.completeLeftTest({ tenant, site });\n      const policy = await', 'a confirmation first ends'],
  ['P70', flow, 'need(await store.challenges.startedWith(', 'void (await store.challenges.startedWith(', 'a repeat must be'],
  ['P71', store, 'AND p.self_confirm = 1)', 'AND p.self_confirm = 1 AND p.revision = 1)', 'a policy for two people'],
  ['P72', store, 'conditions.push(startPermitted, onePersonConfirms, passkeyGranted, ', 'conditions.push(startPermitted, onePersonConfirms, ', 'a passkey confirms only for a person'],
  ['P73', store, ' AND g.site = k.site', '', 'a passkey confirms only for a person'],
];

const tests = read('webauthn_test.mjs') + read('passkeys_test.mjs') + read('fixtures/passkeys-contract.mjs');
const written = name => tests.includes("'" + name) || tests.includes("name + '" + name.replace(/^[ER]S256/, ''));
refuseRepeatedIds(mutants);
for (const [id, file, from, , name] of mutants) {
  if (read(file).split(from).length !== 2 || !written(name)) throw new Error('Invalid mutation anchor or test: ' + id);
}
const only = process.argv.find(arg => arg.startsWith('--only='))?.slice(7);
const chosen = mutants.filter(([id]) => !only || id === only);
if (!chosen.length) throw new Error('No mutant has the ID ' + only);
refuseUnparsed(chosen.map(([id, file, from, to]) => ['Passkey rule ' + id, file, read(file).split(from).join(to)]));

function run(directory, name) {
  const args = ['test', '-A', '--reporter=tap'];
  if (name) args.push('--filter=/^(local SQLite: )?' + name + '/');
  args.push(join(directory, 'webauthn_test.mjs'), join(directory, 'passkeys_test.mjs'));
  return spawnSync('deno', args, { encoding: 'utf8', timeout: 120000, env: { ...process.env, NO_COLOR: '1' } });
}
const line = (verdict, name) => new RegExp('^' + verdict + ' \\d+ - (local SQLite: )?' + name, 'm');
if (process.argv.includes('--check')) {
  console.log('Verified ' + mutants.length + ' unique passkey mutation anchors and named tests');
} else {
  const baseline = run(source, only && chosen[0][4]);
  if (baseline.status !== 0) throw new Error('Unmodified passkey tests failed: ' + baseline.stderr + baseline.stdout.slice(-1000));
  for (const [id, file, from, to, name] of chosen) {
    if (!line('ok', name).test(baseline.stdout)) throw new Error('The passkey test for ' + id + ' did not run');
    const scratch = mkdtempSync(join(tmpdir(), 'pf-passkey-mutant-'));
    try {
      const directory = join(scratch, 'management');
      cpSync(source, directory, { recursive: true });
      writeFileSync(join(directory, file), read(file).split(from).join(to));
      const result = run(directory, name);
      if (result.status !== 1 || !line('not ok', name).test(result.stdout)) {
        survived('Passkey rule ' + id, name, result);
      } else console.log('Passkey rule ' + id + ' failed as expected');
    } finally { rmSync(scratch, { recursive: true }); }
  }
  refuseSurvivors();
}
