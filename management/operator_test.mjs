// Operator commands (#3867). The store is a real SQLite file. The Bunny cases use a driver that loses
// a write after the reply: the provider is simulated.
import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { actions } from './actions.mjs';
import { tokenDigest } from './auth.mjs';
import { runManage } from './install/command.mjs';
import { LOSS_WINDOW_MS } from './install/operator.mjs';
import { loadRecord, saveRecord } from './install/record.mjs';
import { registerPagePath } from './page-paths.mjs';
import { parseOrigin } from './hosts/guard.mjs';
import { localHandler } from './hosts/local.mjs';
import { sqliteDriver } from './sqlite.mjs';
import { managementStore, newClaimId } from './store.mjs';

const where = ['--tenant', 't', '--site', 's'];

async function world({ accept = true } = {}) {
  const dir = await Deno.makeTempDir();
  const record = join(dir, 'record.json');
  const lines = [];
  const io = { out: line => lines.push(line) };
  const run = async (args, extra = {}, provider = 'local') => {
    lines.length = 0;
    let code, message = '';
    try { code = await runManage([...args, '--provider', provider, '--record', record], {}, io, { terminal: true, ...extra }); }
    catch (error) { code = error.exitCode; message = error.message; }
    return { code, message, text: lines.join('\n') };
  };
  const install = await run(['install', '--port', '8799', ...(accept ? ['--accept-host-name', 'localhost'] : [])]);
  assert.equal(install.code, 0, install.message);
  const path = loadRecord(record).storePath;
  const db = new DatabaseSync(path);
  for (const args of [['tenant', 'add', '--tenant', 't'], ['principal', 'add', '--tenant', 't', '--principal', 'p'],
    ['site', 'add', ...where]]) {
    const added = await run(args);
    assert.equal(added.code, 0, added.message);
  }
  const store = () => managementStore(sqliteDriver(db), { storeId: loadRecord(record).storeId, generation: 1 });
  const rows = () => JSON.stringify(['enrollments', 'policies', 'tokens', 'grants', 'passkeys', 'registration_links',
    'pending_registrations', 'audit'].map(table => db.prepare('SELECT * FROM ' + table).all()));
  const done = async () => { db.close(); await Deno.remove(dir, { recursive: true }); };
  return { dir, record, path, db, run, store, rows, done };
}

const ok = result => { assert.equal(result.code, 0, result.message); return result.text; };
const refused = (result, pattern) => { assert.equal(result.code, 2, result.message || result.text); assert.match(result.message, pattern); };
const enroll = w => w.run(['enroll', ...where, '--admin-origin', 'https://wp.example.com']);

// A pending passkey, as the registration route will make it.
async function pending(w) {
  const link = ok(await w.run(['passkey', 'link', ...where, '--principal', 'p']));
  const token = link.split('#')[1];
  const linkDigest = tokenDigest(token), challengeDigest = tokenDigest('challenge' + token);
  const challenge = await w.store().challenges.issue({ claimId: newClaimId(), actor: 'host', tenant: 't', site: 's',
    purpose: 'register', digest: challengeDigest, linkDigest, ttl: 60000 });
  assert.equal(challenge.kind, 'won');
  const result = await w.store().passkeys.register({ claimId: newClaimId(), tenant: 't', site: 's', linkDigest, challengeDigest,
    credentialId: 'credential-1', publicKey: 'public-key-1', signCount: 0, backupEligible: false, backupState: false,
    ttl: 60000 });
  assert.equal(result.kind, 'won');
  const text = ok(await w.run(['passkey', 'pending', ...where]));
  const [, id] = text.match(/^pending (\S+): p, /);
  // The command does not print the short code. The person reads it from their own screen.
  const { short_code: code } = w.db.prepare('SELECT short_code FROM pending_registrations WHERE id = ?').get(id);
  assert.ok(!text.includes(code), 'the short code was printed');
  return { token, id, code };
}

Deno.test('local install makes a mode 600 store, prints a start command and does not replace a store', async () => {
  const w = await world();
  try {
    assert.equal(statSync(w.path).mode & 0o777, 0o600);
    assert.equal(statSync(w.record).mode & 0o777, 0o600);
    const audit = () => w.db.prepare('SELECT COUNT(*) AS n FROM audit').get().n;
    const before = audit();
    const again = ok(await w.run(['install']));
    assert.match(again, /start: PF_MANAGEMENT_SQLITE=.* PF_MANAGEMENT_ORIGIN=http:\/\/localhost:8799/);
    assert.equal(audit(), before);
    refused(await w.run(['install', '--port', '8800']), /new port is a new origin/);
    await Deno.remove(w.record);
    refused(await w.run(['install', '--port', '8799']), /exists, and no record names it/);
  } finally { await w.done(); }
});

Deno.test('a store of another version or digest is refused with the migration step', async () => {
  const w = await world();
  try {
    ok(await w.run(['list', ...where]));
    w.db.exec('DROP INDEX operations_active');
    refused(await enroll(w), /not those of version 4\. .*manage upgrade --provider local/);
    w.db.exec("CREATE UNIQUE INDEX operations_active ON operations(tenant, site) WHERE 0");
    refused(await enroll(w), /not those of version 4/);
    w.db.exec('DELETE FROM schema_version; INSERT INTO schema_version VALUES (1)');
    refused(await enroll(w), /schema version 1, not 4\. .*manage upgrade/);
    assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM enrollments').get().n, 0);
  } finally { await w.done(); }
});

Deno.test('enroll, policy, suspend and list; a refusal writes nothing', async () => {
  const w = await world();
  try {
    let before = w.rows();
    refused(await w.run(['enroll', '--tenant', 't', '--site', 'other', '--admin-origin', 'https://wp.example.com']), /no such tenant and site/);
    refused(await w.run(['enroll', ...where, '--admin-origin', 'http://wp.example.com']), /not valid: adminOrigin/);
    refused(await w.run(['suspend', ...where]), /no enrollment/);
    assert.equal(w.rows(), before);
    ok(await enroll(w));
    const off = ok(await w.run(['policy', ...where, '--self-confirm', 'no']));
    assert.match(off, /second approver is not built.*every package confirmation is refused/);
    assert.match(ok(await w.run(['policy', ...where])), /self_confirm = 0[\s\S]*WARNING/);
    assert.doesNotMatch(ok(await w.run(['policy', ...where, '--self-confirm', 'yes'])), /WARNING/);
    assert.match(ok(await w.run(['suspend', ...where])), /suspended: t\/s/);
    const list = ok(await w.run(['list', ...where]));
    assert.match(list, /enrollment: suspended, https:\/\/wp\.example\.com, revision 2, created 20\d\d-/);
    before = w.rows();
    refused(await w.run(['grant', 'remove', ...where, '--principal', 'p', '--action', 'packages.write']), /no such grant/);
    assert.equal(w.rows(), before);
  } finally { await w.done(); }
});

Deno.test('N12: with the audit insert failing, no command changes the store', async () => {
  const w = await world();
  try {
    ok(await enroll(w));
    w.db.exec("CREATE TEMP TRIGGER no_audit BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT, 'no'); END");
    const before = w.rows();
    for (const args of [['suspend', ...where], ['policy', ...where, '--self-confirm', 'yes'],
      ['rotate', '--tenant', 't', '--principal', 'p'], ['grant', 'add', ...where, '--principal', 'p', '--action', 'packages.write']]) {
      const result = await w.run(args, { openDriver: async () => ({ driver: sqliteDriver(w.db) }) });
      assert.notEqual(result.code, 0, args.join(' '));
      assert.doesNotMatch(result.text, /token \(shown once|suspended:|policy set|grant added/);
    }
    assert.equal(w.rows(), before);
  } finally { await w.done(); }
});

Deno.test('grants: add, remove', async () => {
  const w = await world();
  try {
    const grant = ['--principal', 'p', '--action', 'packages.write'];
    ok(await w.run(['grant', 'add', ...where, ...grant]));
    assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM grants').get().n, 1);
    refused(await w.run(['grant', 'add', ...where, ...grant]), /there already/);
    refused(await w.run(['grant', 'add', ...where, '--principal', 'p', '--action', 'all']), /not valid: action/);
    ok(await w.run(['grant', 'remove', ...where, ...grant]));
    assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM grants').get().n, 0);
  } finally { await w.done(); }
});

Deno.test('tokens: shown once, stored as a digest, rotate keeps the old one on refusal, revoke', async () => {
  const w = await world();
  try {
    const rotate = ['rotate', '--tenant', 't', '--principal', 'p'];
    let before = w.rows();
    refused(await w.run(rotate, { terminal: false }), /not a terminal/);
    assert.equal(w.rows(), before);
    const [, id] = ok(await w.run([...rotate, '--print-secret'], { terminal: false })).match(/token id: ([0-9a-f]{64})/);
    before = w.rows();
    refused(await w.run(['rotate', '--tenant', 't', '--principal', 'nobody', '--token-id', id]), /no live token/);
    assert.equal(w.rows(), before);
    const second = ok(await w.run([...rotate, '--token-id', id]));
    const secret = second.match(/token \(shown once, valid 30 days\): (\S+)/)[1];
    assert.ok(!w.rows().includes(secret), 'the store holds the secret');
    const list = ok(await w.run(['list', ...where]));
    assert.ok(!list.includes(secret));
    assert.match(list, new RegExp(`token ${id}: p, revoked, created 20`));
    assert.match(list, new RegExp(`token ${tokenDigest(secret)}: p, not revoked`));
    ok(await w.run(['revoke', '--tenant', 't', '--token-id', tokenDigest(secret)]));
    refused(await w.run(['revoke', '--tenant', 't', '--token-id', tokenDigest(secret)]), /no live token/);
    // N10: a secret is not taken as an argument, and no message repeats it.
    for (const args of [['revoke', '--tenant', 't', '--token-id', secret], ['revoke', '--tenant', 't', '--token', secret]]) {
      const result = await w.run(args);
      assert.equal(result.code, 2);
      assert.ok(!(result.message + result.text).includes(secret));
    }
  } finally { await w.done(); }
});

Deno.test('N18: no registration link before the host name is accepted, and only on a terminal', async () => {
  const w = await world({ accept: false });
  try {
    ok(await enroll(w));
    const link = ['passkey', 'link', ...where, '--principal', 'p'];
    const before = w.rows();
    refused(await w.run(link), /Accept the host name first/);
    assert.equal(w.rows(), before);
    ok(await w.run(['install', '--accept-host-name', 'localhost']));
    refused(await w.run(link, { terminal: false }), /not a terminal/);
    assert.equal(w.rows(), before);
    const [heading, printed] = ok(await w.run(link)).split('\n');
    assert.equal(heading, 'registration link (shown once, 10 minutes, one use):');
    const url = new URL(printed);
    assert.equal(url.origin, 'http://localhost:8799');
    assert.match(url.hash, /^#[\w-]{43}$/);
    assert.deepEqual(registerPagePath.exec(url.pathname)?.slice(1), [where[1], where[3]], url.pathname);
    // The printed link opens the register page of the service, with the switch on.
    const page = await localHandler({ origin: parseOrigin(url.origin, { localPort: 8799 }), auth: {}, writeStore: {} })(
      new Request(url, { headers: { host: url.host } }));
    assert.equal(page.status, 200, url.pathname);
    assert.ok((await page.text()).includes('src="/assets/pages/register.js"'));
  } finally { await w.done(); }
});

Deno.test('passkeys: link, pending, accept with the short code, revoke', async () => {
  const w = await world();
  try {
    ok(await enroll(w));
    const { token, id, code } = await pending(w);
    assert.ok(!w.rows().includes(token));
    const before = w.rows();
    refused(await w.run(['passkey', 'accept', ...where, '--id', id, '--code', 'x' + code.slice(1)]), /Refused|not valid/);
    assert.equal(w.rows(), before);
    ok(await w.run(['passkey', 'accept', ...where, '--id', id, '--code', code]));
    assert.match(ok(await w.run(['list', ...where])), /passkey credential-1: p, enabled, created 20/);
    ok(await w.run(['passkey', 'revoke', ...where, '--credential', 'credential-1']));
    assert.match(ok(await w.run(['list', ...where])), /passkey credential-1: p, revoked/);
    refused(await w.run(['passkey', 'revoke', ...where, '--credential', 'credential-1']), /no passkey with this id, or it was revoked/);
  } finally { await w.done(); }
});

Deno.test('list: a passkey that is off and has no audit row of its revoke is off, not revoked', async () => {
  const w = await world();
  try {
    ok(await enroll(w));
    const { id, code } = await pending(w);
    ok(await w.run(['passkey', 'accept', ...where, '--id', id, '--code', code]));
    // As after a store move, "passkey enable" and a second move.
    w.db.exec(`UPDATE passkeys SET enabled = 0; INSERT INTO audit (claim_id, tenant, site, event, subject, actor, at, digest, previous)
      SELECT 'x', 't', 's', 'passkey.enable', 'credential-1', 'operator:x', 1, 'x', digest FROM audit ORDER BY seq DESC LIMIT 1`);
    assert.match(ok(await w.run(['list', ...where])), /passkey credential-1: p, off, not revoked, created/);
    ok(await w.run(['passkey', 'revoke', ...where, '--credential', 'credential-1']));
    assert.match(ok(await w.run(['list', ...where])), /passkey credential-1: p, revoked, created/);
  } finally { await w.done(); }
});

Deno.test('a store with no version marker names the copies and "restore", not "upgrade"', async () => {
  const w = await world();
  try {
    w.db.exec('DELETE FROM schema_version');
    const done = await w.run(['list', ...where]);
    refused(done, /no version marker: .*"copies" lists the private copies, and "restore" puts one back/);
    assert.doesNotMatch(JSON.stringify(done), /manage upgrade/);
  } finally { await w.done(); }
});

Deno.test('a store without the table of the version is an empty store, and one that cannot be read is not', async () => {
  const w = await world();
  try {
    w.db.exec('DROP TABLE schema_version');
    refused(await w.run(['list', ...where]), /no version marker: .*"restore" puts one back/);
    // The table is there, and its read fails.
    w.db.exec('CREATE TABLE schema_version (other INTEGER)');
    refused(await w.run(['list', ...where]), /The store cannot be read, or it is not a management store\./);
  } finally { await w.done(); }
});

Deno.test('suspension stops a queued package change', async () => {
  for (const suspend of [false, true]) {
    const w = await world();
    try {
      ok(await enroll(w));
      ok(await w.run(['policy', ...where, '--self-confirm', 'yes']));
      ok(await w.run(['grant', 'add', ...where, '--principal', 'p', '--action', actions.testChange]));
      const [, secret] = ok(await w.run(['rotate', '--tenant', 't', '--principal', 'p'])).match(/valid 30 days\): (\S+)/);
      const { id, code } = await pending(w);
      ok(await w.run(['passkey', 'accept', ...where, '--id', id, '--code', code]));
      const operationId = newClaimId(), challengeDigest = tokenDigest('confirm');
      const site = { tenant: 't', site: 's' };
      assert.equal((await w.store().operations.submit({ claimId: operationId, ...site, key: 'k',
        request: JSON.stringify({ command: 'test-change' }), action: actions.testChange, requesterDigest: tokenDigest(secret),
        ttl: 60000, changeId: 'c1', enrollmentRevision: 1, policyRevision: 1 })).kind, 'won');
      assert.equal((await w.store().challenges.issue({ claimId: newClaimId(), actor: 'host', ...site, purpose: 'confirm',
        digest: challengeDigest, operationId, ttl: 60000 })).kind, 'won');
      if (suspend) ok(await w.run(['suspend', ...where]));
      const confirmed = await w.store().challenges.confirm({ claimId: newClaimId(), ...site, operationId, challengeDigest,
        credentialId: 'credential-1', signCount: 1, backupState: false });
      assert.equal(confirmed.kind, suspend ? 'refused' : 'won');
      assert.equal((await w.store().operations.get('t', 's', operationId)).state, suspend ? 'queued' : 'running');
    } finally { await w.done(); }
  }
});

// Bunny Database, simulated: the reply says done, and the write is then gone.
function losing(w, lose) {
  const driver = sqliteDriver(w.db);
  const sleeps = [];
  let dropped = false;
  return {
    sleeps,
    openDriver: async () => ({ driver: {
      read: statement => driver.read(statement),
      atomic: async statements => {
        if (!lose() || dropped) return driver.atomic(statements);
        dropped = true;
        return statements.map(() => ({ changes: 1 }));
      },
    } }),
    sleep: async ms => { sleeps.push(ms); },
  };
}

Deno.test('N9: on Bunny, revoke, suspend, accept and grant remove report "not confirmed" for a lost write', async () => {
  const w = await world();
  try {
    ok(await enroll(w));
    const grant = ['--principal', 'p', '--action', 'packages.write'];
    ok(await w.run(['grant', 'add', ...where, ...grant]));
    const [, tokenId] = ok(await w.run(['rotate', '--tenant', 't', '--principal', 'p'])).match(/token id: (\S+)/);
    const { id, code } = await pending(w);
    saveRecord(w.record, { ...loadRecord(w.record), provider: 'bunny' });
    const cases = [
      ['passkey', 'accept', ...where, '--id', id, '--code', code],
      ['passkey', 'revoke', ...where, '--credential', 'credential-1'],
      ['revoke', '--tenant', 't', '--token-id', tokenId],
      ['grant', 'remove', ...where, ...grant],
      ['suspend', ...where],
    ];
    for (const args of cases) {
      const lost = losing(w, () => true);
      const result = await w.run(args, lost, 'bunny');
      assert.equal(result.code, 3, args.join(' ') + ' ' + result.message);
      assert.match(result.text, /not confirmed/);
      assert.deepEqual(lost.sleeps, [LOSS_WINDOW_MS]);
      // The valid control: the same command with the write kept.
      const kept = losing(w, () => false);
      const second = await w.run(args, kept, 'bunny');
      assert.equal(second.code, 0, args.join(' ') + ' ' + second.message);
      assert.doesNotMatch(second.text, /not confirmed/);
      assert.deepEqual(kept.sleeps, [LOSS_WINDOW_MS]);
    }
    assert.ok(LOSS_WINDOW_MS > 10000);
  } finally { await w.done(); }
});
