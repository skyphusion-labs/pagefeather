// The commands that add a tenant, a principal and a site, local status, and the operator commands on a
// hosted install (#3867). The providers are simulated; each has a real SQLite database behind it.
import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { mkdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseManage, runManage } from './install/command.mjs';
import { removeLocal } from './install/local.mjs';
import { fakeCloud } from './fixtures/fake-providers.mjs';
import { cloudflareHost } from './hosts/cloudflare.mjs';
import { actions, reservedActions, tenantGrants } from './actions.mjs';
import { managementHandler } from './http.mjs';
import { loadRecord } from './install/record.mjs';
import { authStore } from './sql-store.mjs';
import { freshOf } from './fixtures/fake-providers.mjs';
import { checkArguments } from './install/operator.mjs';

const where = ['--tenant', 't', '--site', 's'];
const grant = [...where, '--principal', 'p', '--action', 'packages.write'];

async function world(provider) {
  const directory = await mkdtemp(join(tmpdir(), 'pf-commands-'));
  const record = join(directory, 'record.json');
  const cloud = fakeCloud();
  const env = { cloudflare: { CLOUDFLARE_API_TOKEN: 'fixture', CLOUDFLARE_ACCOUNT_ID: 'account' },
    bunny: { BUNNYNET_API_KEY: 'fixture' }, local: {} }[provider];
  const lines = [];
  // writes: whether the hosted providers take writes. sleep runs during the wait of a read-back.
  const run = async (args, { writes = true, sleep = async () => {} } = {}) => {
    lines.length = 0;
    let code, message = '';
    try {
      code = await runManage([...args, '--provider', provider, '--record', record], env,
        { out: line => lines.push(line) }, { store: cloud.storeWith({ cloudflare: writes, bunny: writes }),
          fetchImpl: cloud.fetchImpl, freshImpl: freshOf(cloud.fetchImpl), sleep, terminal: true });
    } catch (error) { code = error.exitCode; message = error.message; }
    return { code, message, text: lines.join('\n') };
  };
  return { cloud, run, record, done: () => rm(directory, { recursive: true }) };
}

const ok = result => { assert.equal(result.code, 0, result.message || result.text); return result.text; };
const refused = (result, pattern) => { assert.equal(result.code, 2, result.message || result.text); assert.match(result.message, pattern); };

async function withSite(provider, body) {
  const w = await world(provider);
  try {
    ok(await w.run(['install']));
    ok(await w.run(['tenant', 'add', '--tenant', 't']));
    ok(await w.run(['principal', 'add', '--tenant', 't', '--principal', 'p']));
    ok(await w.run(['site', 'add', ...where]));
    await body(w);
  } finally { await w.done(); }
}

test('the add commands add, and a second add is refused', () => withSite('local', async w => {
  assert.match(ok(await w.run(['site', 'list', '--tenant', 't'])), /^site s not confirmed$/);
  refused(await w.run(['tenant', 'add', '--tenant', 't']), /there already/);
  refused(await w.run(['principal', 'add', '--tenant', 'none', '--principal', 'p']), /tenant does not exist/);
  refused(await w.run(['site', 'add', ...where]), /there already/);
}));

test('list shows the grants of the site', () => withSite('local', async w => {
  ok(await w.run(['grant', 'add', ...grant]));
  assert.match(ok(await w.run(['list', ...where])), /grant p packages\.write: this site/);
}));

const pair = text => text.match(/audit: count (\d+), full ([a-f0-9]{64})/).slice(1);

test('local status is red for a changed pair', () => withSite('local', async w => {
  const [count, full] = pair(ok(await w.run(['status'])));
  assert.match(ok(await w.run(['status', '--audit-count', count, '--audit-full', full])), /rows of the kept pair/);
  const wrong = await w.run(['status', '--audit-count', count, '--audit-full', '0'.repeat(64)]);
  assert.equal(wrong.code, 3, wrong.message || wrong.text);
  assert.match(wrong.text, /audit: RED/);
}));

test('a kept pair needs both values', () => withSite('local', async w => {
  refused(await w.run(['status', '--audit-count', '1']), /are a pair/);
  refused(await w.run(['status', '--audit-full', '0'.repeat(64)]), /are a pair/);
}));

for (const host of ['cloudflare', 'bunny']) {
  test(`writes off refuses a write before any provider call (simulated ${host})`, () => withSite(host, async w => {
    w.cloud.state.calls.length = 0;
    refused(await w.run(['tenant', 'add', '--tenant', 'u'], { writes: false }), /hosted_writes_off/);
    refused(await w.run(['policy', ...where, '--self-confirm', 'yes'], { writes: false }), /hosted_writes_off/);
    assert.deepEqual(w.cloud.state.calls, []);
  }));

  test(`commands that only read work with writes off (simulated ${host})`, () => withSite(host, async w => {
    assert.match(ok(await w.run(['site', 'list', '--tenant', 't'], { writes: false })), /^site s not confirmed$/);
    assert.match(ok(await w.run(['list', ...where], { writes: false })), /enrollment: none/);
    assert.match(ok(await w.run(['policy', ...where], { writes: false })), /no policy/);
  }));
}

// N9: the reply says done and the grant is there again when the command reads it back.
test('grant remove is not confirmed while the grant is there (simulated bunny)', () => withSite('bunny', async w => {
  ok(await w.run(['grant', 'add', ...grant]));
  const [{ db }] = w.cloud.state.databases.values();
  const lost = await w.run(['grant', 'remove', ...grant], { sleep: async () => {
    db.exec("INSERT INTO grants (tenant, principal, site, action) VALUES ('t', 'p', 's', 'packages.write')");
  } });
  assert.equal(lost.code, 3, lost.message || lost.text);
  assert.match(lost.text, /not confirmed/);
  // The control: the same command with the write kept.
  assert.doesNotMatch(ok(await w.run(['grant', 'remove', ...grant])), /not confirmed/);
}));

// What the store of the simulated provider holds.
const database = w => [...w.cloud.state.databases.values()][0].db;
const count = (w, table) => database(w).prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
const enrolled = ['enroll', ...where, '--admin-origin', 'https://wp.example.com'];

// #4246: a route of the tenant needs a grant with no site.
const tenantOnly = ['--tenant', 't', '--tenant-only', '--principal', 'p'];
// The two actions of a site add exist for a tenant only (#4410).
const tenantWide = [actions.preflight, actions.siteRead, actions.siteAdd, actions.siteAddApprove];
const grantRows = db => db.prepare('SELECT site, action FROM grants ORDER BY action').all().map(row => ({ ...row }));

test('grant with --tenant-only gives a grant for the tenant only', () => withSite('local', async w => {
  const db = new DatabaseSync(loadRecord(w.record).storePath);
  try {
    assert.deepEqual([...tenantGrants].sort(), [...tenantWide].sort());
    for (const action of tenantWide) {
      assert.match(ok(await w.run(['grant', 'add', ...tenantOnly, '--action', action])),
        new RegExp(`grant added: p ${action} on the tenant t$`));
    }
    assert.deepEqual(grantRows(db), [...tenantWide].sort().map(action => ({ site: null, action })));
    assert.match(ok(await w.run(['list', ...where])), /grant p sites\.preflight: the tenant/);
    refused(await w.run(['grant', 'add', ...tenantOnly, '--action', actions.preflight]), /there already/);
    for (const action of tenantWide) ok(await w.run(['grant', 'remove', ...tenantOnly, '--action', action]));
    assert.deepEqual(grantRows(db), []);
  } finally { db.close(); }
}));

test('grant refuses both and neither of --site and --tenant-only', () => withSite('local', async w => {
  const db = new DatabaseSync(loadRecord(w.record).storePath);
  try {
    for (const change of ['add', 'remove']) {
      refused(await w.run(['grant', change, ...tenantOnly, '--site', 's', '--action', actions.preflight]),
        /--tenant-only cannot be used with --site/);
      refused(await w.run(['grant', change, '--tenant', 't', '--principal', 'p', '--action', actions.preflight]),
        /needs --site, or --tenant-only/);
    }
    assert.deepEqual(grantRows(db), []);
  } finally { db.close(); }
}));

// #4410: the store adds no such row. The command says why, and it can remove an old one.
test('grant add of a site add action refuses --site', () => withSite('local', async w => {
  const db = new DatabaseSync(loadRecord(w.record).storePath);
  try {
    const onSite = action => [...where, '--principal', 'p', '--action', action];
    for (const action of [actions.siteAdd, actions.siteAddApprove]) {
      refused(await w.run(['grant', 'add', ...onSite(action)]), /for the tenant only.*Use --tenant-only/);
      assert.deepEqual(grantRows(db), []);
      db.prepare('INSERT INTO grants (tenant, principal, site, action) VALUES (?, ?, ?, ?)').run('t', 'p', 's', action);
      ok(await w.run(['grant', 'remove', ...onSite(action)]));
      assert.deepEqual(grantRows(db), []);
    }
  } finally { db.close(); }
}));

// A store of an older version can hold a word that this release does not know.
test('grant remove takes an old word, and grant add does not', () => withSite('local', async w => {
  const db = new DatabaseSync(loadRecord(w.record).storePath);
  try {
    for (const [to, site] of [[[...where, '--principal', 'p'], 's'], [tenantOnly, null]]) {
      db.exec("INSERT INTO grant_actions VALUES ('legacy.word')");
      db.prepare('INSERT INTO grants (tenant, principal, site, action) VALUES (?, ?, ?, ?)').run('t', 'p', site, 'legacy.word');
      db.exec("DELETE FROM grant_actions WHERE action = 'legacy.word'");
      refused(await w.run(['grant', 'add', ...to, '--action', 'legacy.word']), /action/);
      ok(await w.run(['grant', 'remove', ...to, '--action', 'legacy.word']));
      assert.deepEqual(grantRows(db), []);
    }
  } finally { db.close(); }
}));

test('grant remove refuses a word of another form, and does not print it', () => withSite('local', async w => {
  const db = new DatabaseSync(loadRecord(w.record).storePath);
  try {
    for (const word of ['legacy\nmarker', 'legacy\u001b[31mmarker', 'Legacy.marker', 'legacy-marker', '.marker', 'marker' + 'x'.repeat(60)]) {
      // The command refuses it in its argument check, before it opens a store.
      assert.throws(() => checkArguments('grant remove', { tenant: 't', site: 's', principal: 'p', action: word },
        { record: {} }), /A value is not valid: action/);
      db.prepare('INSERT INTO grant_actions VALUES (?)').run(word);
      db.prepare('INSERT INTO grants (tenant, principal, site, action) VALUES (?, ?, ?, ?)').run('t', 'p', 's', word);
      db.prepare('DELETE FROM grant_actions WHERE action = ?').run(word);
      for (const to of [[...where, '--principal', 'p'], tenantOnly]) {
        const result = await w.run(['grant', 'remove', ...to, '--action', word]);
        refused(result, /A value is not valid: action/);
        assert.doesNotMatch(result.message + result.text, /marker/);
      }
      assert.equal(grantRows(db).length, 1);
      db.exec('DELETE FROM grants');
    }
  } finally { db.close(); }
}));

test('--tenant-only takes only the actions of a route of the tenant', () => withSite('local', async w => {
  const db = new DatabaseSync(loadRecord(w.record).storePath);
  try {
    const others = Object.values(actions).filter(action => !tenantWide.includes(action));
    assert.ok(others.length > 5);
    for (const action of others) refused(await w.run(['grant', 'add', ...tenantOnly, '--action', action]), /--tenant-only takes only these actions/);
    assert.deepEqual(grantRows(db), []);
    // An older package could give each word for the tenant. A person can take each one away.
    for (const action of others.filter(action => !reservedActions.includes(action))) {
      db.prepare("INSERT INTO grants VALUES ('t', 'p', NULL, ?)").run(action);
      ok(await w.run(['grant', 'remove', ...tenantOnly, '--action', action]));
      assert.deepEqual(grantRows(db), [], action);
    }
  } finally { db.close(); }
}));

test('a tenant-only sites.read does not open the status of a site', () => withSite('local', async w => {
  const db = new DatabaseSync(loadRecord(w.record).storePath);
  try {
    ok(await w.run(['grant', 'add', ...tenantOnly, '--action', actions.siteRead]));
    const [, token] = ok(await w.run(['rotate', '--tenant', 't', '--principal', 'p'])).match(/valid 30 days\): (\S+)/);
    const started = [];
    const handler = managementHandler({ auth: authStore(async (sql, params) => db.prepare(sql).all(...params)),
      siteStatus: async (tenant, site) => { started.push(site); return { kind: 'status' }; } });
    const status = () => handler(new Request('http://localhost/api/v1/tenants/t/sites/s/status',
      { headers: { authorization: `Bearer ${token}` } }));
    assert.equal((await status()).status, 403);
    assert.deepEqual(started, []);
    // The control: the same token with the grant of the site.
    ok(await w.run(['grant', 'add', ...where, '--principal', 'p', '--action', actions.siteRead]));
    assert.equal((await status()).status, 200);
    assert.deepEqual(started, ['s']);
  } finally { db.close(); }
}));

test('grant remove --tenant-only reads the grant of the tenant back (simulated bunny)', () => withSite('bunny', async w => {
  const args = [...tenantOnly, '--action', actions.preflight];
  ok(await w.run(['grant', 'add', ...args]));
  const lost = await w.run(['grant', 'remove', ...args], { sleep: async () => {
    database(w).exec("INSERT INTO grants (tenant, principal, site, action) VALUES ('t', 'p', NULL, 'sites.preflight')");
  } });
  assert.equal(lost.code, 3, lost.message || lost.text);
  assert.match(lost.text, /not confirmed/);
  // The control: the same command with the write kept.
  assert.doesNotMatch(ok(await w.run(['grant', 'remove', ...args])), /not confirmed/);
}));

// #4252: one person holds the same action on a site and on the tenant.
const reading = ['--action', actions.siteRead];
const ofSite = [...where, '--principal', 'p', ...reading];
const ofTenant = [...tenantOnly, ...reading];
const siteRow = { site: 's', action: actions.siteRead }, tenantRow = { site: null, action: actions.siteRead };

test('grant remove takes only the grant of the site or of the tenant that it names', () => withSite('local', async w => {
  const db = new DatabaseSync(loadRecord(w.record).storePath);
  try {
    ok(await w.run(['grant', 'add', ...ofSite]));
    ok(await w.run(['grant', 'add', ...ofTenant]));
    ok(await w.run(['grant', 'remove', ...ofTenant]));
    assert.deepEqual(grantRows(db), [siteRow]);
    ok(await w.run(['grant', 'add', ...ofTenant]));
    ok(await w.run(['grant', 'remove', ...ofSite]));
    assert.deepEqual(grantRows(db), [tenantRow]);
    refused(await w.run(['grant', 'remove', ...ofSite]), /no such grant/);
    assert.deepEqual(grantRows(db), [tenantRow]);
  } finally { db.close(); }
}));

test('grant remove is confirmed while the other grant stays (simulated bunny)', () => withSite('bunny', async w => {
  for (const [gone, stays] of [[ofTenant, ofSite], [ofSite, ofTenant]]) {
    ok(await w.run(['grant', 'add', ...gone]));
    ok(await w.run(['grant', 'add', ...stays]));
    assert.doesNotMatch(ok(await w.run(['grant', 'remove', ...gone])), /not confirmed/);
    ok(await w.run(['grant', 'remove', ...stays]));
  }
}));

test('the audit row of a grant for the tenant has no site', () => withSite('local', async w => {
  const db = new DatabaseSync(loadRecord(w.record).storePath);
  try {
    ok(await w.run(['grant', 'add', ...ofTenant]));
    ok(await w.run(['grant', 'remove', ...ofTenant]));
    const rows = db.prepare("SELECT event, site, subject FROM audit WHERE event LIKE 'grant.%' ORDER BY event").all();
    const subject = JSON.stringify(['p', null, actions.siteRead]);
    assert.deepEqual(rows.map(row => ({ ...row })),
      [{ event: 'grant.add', site: null, subject }, { event: 'grant.remove', site: null, subject }]);
  } finally { db.close(); }
}));

test('tenant list and status show each tenant with its counts', () => withSite('bunny', async w => {
  ok(await w.run(enrolled));
  ok(await w.run(['tenant', 'add', '--tenant', 'u']));
  ok(await w.run(['rotate', '--tenant', 't', '--principal', 'p']));
  const lines = ['tenant t: sites 1, enrolled 1, principals 1, enabled passkeys 0, live tokens 1',
    'tenant u: sites 0, enrolled 0, principals 0, enabled passkeys 0, live tokens 0'];
  assert.equal(ok(await w.run(['tenant', 'list'], { writes: false })), lines.join('\n'));
  assert.ok(ok(await w.run(['status'], { writes: false })).includes(lines.join('\n')));
}));

test('a tenant or a site with an id that no link can hold is refused', () => withSite('bunny', async w => {
  const before = count(w, 'audit');
  refused(await w.run(['tenant', 'add', '--tenant', 'a/b']), /can have no registration link/);
  refused(await w.run(['site', 'add', '--tenant', 't', '--site', 'a b']), /can have no registration link/);
  assert.equal(count(w, 'audit'), before);
}));

// A site of an earlier package can have such an id.
test('passkey link writes nothing when the link cannot be made', () => withSite('bunny', async w => {
  const db = database(w);
  db.exec("INSERT INTO sites (tenant, id) VALUES ('t', 'a b')");
  db.exec("INSERT INTO enrollments (tenant, site, admin_origin, revision, state) VALUES ('t', 'a b', 'https://wp.example.com', 1, 'active')");
  const host = new URL(JSON.parse(await readFile(w.record, 'utf8')).origin).hostname;
  ok(await w.run(['install', '--accept-host-name', host]));
  const before = count(w, 'audit');
  refused(await w.run(['passkey', 'link', '--tenant', 't', '--site', 'a b', '--principal', 'p']), /not valid: tenant or site/);
  assert.equal(count(w, 'audit'), before);
  assert.equal(count(w, 'registration_links'), 0);
}));

test('a suspended site takes no enroll, and resume has its own audit row', () => withSite('bunny', async w => {
  ok(await w.run(enrolled));
  refused(await w.run(['resume', ...where]), /not suspended/);
  ok(await w.run(['suspend', ...where]));
  const before = count(w, 'audit');
  refused(await w.run(enrolled), /suspended\. Run "resume" first/);
  assert.equal(count(w, 'audit'), before);
  assert.match(ok(await w.run(['resume', ...where])), /resumed: t\/s with admin origin https:\/\/wp\.example\.com/);
  assert.equal(database(w).prepare('SELECT event FROM audit ORDER BY seq DESC LIMIT 1').get().event, 'enrollment.resumed');
  assert.match(ok(await w.run(['list', ...where])), /enrollment: active, https:\/\/wp\.example\.com, revision 3/);
}));

test('a value from the store cannot add a line or move the cursor', () => withSite('bunny', async w => {
  const db = database(w);
  db.prepare("INSERT INTO principals (tenant, id) VALUES ('t', ?)").run('x\nenrollment: active\u001b[2J');
  db.prepare("INSERT INTO grants (tenant, principal, site, action) VALUES ('t', ?, 's', 'packages.write')")
    .run('x\nenrollment: active\u001b[2J');
  const text = ok(await w.run(['list', ...where]));
  assert.match(text, /grant x\?enrollment: active\?\[2J packages\.write/);
  assert.doesNotMatch(text, /\u001b|\nenrollment: active/);
  db.prepare('INSERT INTO tenants (id) VALUES (?)').run('z\u202ez\u2028z');
  for (const tenants of [await w.run(['tenant', 'list']), await w.run(['status'])]) {
    assert.match(ok(tenants), /tenant z\?z\?z: sites 0/);
    assert.doesNotMatch(tenants.text, /[\u202e\u2028]/);
  }
}));

const lastActor = w => database(w).prepare('SELECT actor FROM audit ORDER BY seq DESC LIMIT 1').get().actor;

test('the audit chain of a hosted store gets a label, not the name of the OS user', () => withSite('bunny', async w => {
  assert.match(lastActor(w), /(^|:)operator$/);
  ok(await w.run(['tenant', 'add', '--tenant', 'u', '--actor', 'night shift']));
  assert.match(lastActor(w), /(^|:)night shift$/);
  for (const actor of ['a\u00a0b', 'a\u2003b', 'a\u3000b', 'a\u{e0000}b', 'a\u{1d173}b', 'a\ufff0b', 'a\ud800b', 'a\udfffb',
    'a\nb', 'a\u202eb', 'a\u2028b', 'a\u200eb', 'a\u200fb', 'a\u061cb', 'a\u200bb', 'a\ufeffb',
    'a\u00adb', 'a\u{e0041}b', 'a\u034fb', 'a\u115fb', 'a\u1160b', 'a\u17b4b', 'a\u17b5b', 'a\u180eb', 'a\u2800b', 'a\u3164b',
    'a\ufe0fb', 'a\uffa0b', 'x'.repeat(65)]) {
    refused(await w.run(['tenant', 'add', '--tenant', 'v', '--actor', actor]), /--actor is 1 to 64 characters/);
  }
}));

test('an operator command that only reads gets a read-only token', () => withSite('bunny', async w => {
  const made = async args => {
    const before = w.cloud.state.generated.length;
    ok(await w.run(args));
    return w.cloud.state.generated.slice(before).map(token => token.authorization);
  };
  for (const args of [['list', ...where], ['tenant', 'list'], ['status']]) {
    const tokens = await made(args);
    assert.ok(tokens.length && tokens.every(value => value === 'read-only'), args.join(' ') + tokens);
  }
  assert.ok((await made(['tenant', 'add', '--tenant', 'u'])).includes('full-access'));
}));

test('passkey pending does not print the short code', () => withSite('bunny', async w => {
  ok(await w.run(enrolled));
  const db = database(w);
  const later = Date.now() + 3600000;
  db.prepare("INSERT INTO registration_links (digest, tenant, site, principal, enrollment_revision, expires_at) VALUES ('d', 't', 's', 'p', 1, ?)").run(later);
  db.prepare(`INSERT INTO pending_registrations (id, link_digest, tenant, site, principal, credential_id, public_key, short_code,
    sign_count, backup_eligible, backup_state, enrollment_revision, expires_at, state)
    VALUES ('one', 'd', 't', 's', 'p', 'c', 'k', 'SHORTC0DE', 0, 0, 0, 1, ?, 'pending')`).run(later);
  const text = ok(await w.run(['passkey', 'pending', ...where]));
  assert.match(text, /^pending one: p, /);
  assert.doesNotMatch(text, /SHORTC0DE|short code/);
}));

const there = path => lstat(path).then(() => true, () => false);
const freePort = () => new Promise(resolve => {
  const server = createServer().listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  });
});

async function withLocal(body) {
  const w = await world('local');
  try {
    const port = await freePort();
    ok(await w.run(['install', '--port', String(port)]));
    const read = async () => JSON.parse(await readFile(w.record, 'utf8'));
    const { storePath: store, storeId } = await read();
    const remove = () => w.run(['remove', '--delete-store']);
    // A refused remove deletes nothing.
    const kept = async (pattern, what = store) => {
      refused(await remove(), pattern);
      assert.equal(await there(what), true);
      assert.equal(await there(w.record), true);
    };
    await body({ ...w, port, store, storeId, read, remove, kept });
  } finally { await w.done(); }
}

// #4088: 1 random id in 4096 starts with two dashes.
const dashes = '--' + 'A'.repeat(41);

test('a passkey id that starts with two dashes is a value, and a flag is not', () => {
  const parse = (verb, ...rest) => parseManage(['passkey', verb, ...where, '--provider', 'local', ...rest]);
  for (const verb of ['revoke', 'enable']) {
    assert.equal(parse(verb, '--credential', dashes).credential, dashes);
    assert.equal(parse(verb, '--credential', dashes, '--actor', 'x').actor, 'x');
    // A flag of this command, a flag of another command, and a text that is no id of the service.
    for (const value of ['--actor', '--record', '--cancel', '--delete-store', '--', dashes + '=', dashes.slice(0, -1) + 'B']) {
      assert.throws(() => parse(verb, '--credential', value), error => error.exitCode === 2, value);
    }
    assert.throws(() => parse(verb, '--credential', '--actor', 'x'), error => error.exitCode === 2);
    assert.throws(() => parse(verb, '--credential'), error => error.exitCode === 2);
    // Only this option takes such a value.
    assert.throws(() => parse(verb, '--actor', dashes), error => error.exitCode === 2);
  }
});

test('passkey revoke works with an id that starts with two dashes', () => withSite('local', async w => {
  const db = new DatabaseSync(JSON.parse(await readFile(w.record, 'utf8')).storePath);
  try {
    db.prepare(`INSERT INTO passkeys (tenant, site, principal, credential_id, public_key, sign_count, backup_eligible,
      backup_state, enabled, created) VALUES ('t', 's', 'p', ?, 'a2V5', 0, 0, 0, 1, 1000)`).run(dashes);
    ok(await w.run(['passkey', 'revoke', ...where, '--credential', dashes]));
    assert.equal(db.prepare('SELECT enabled FROM passkeys WHERE credential_id = ?').get(dashes).enabled, 0);
  } finally { db.close(); }
}));

test('local remove keeps the store and names it, and deletes it only when asked', () => withLocal(async w => {
  const kept = ok(await w.run(['remove']));
  assert.ok(kept.includes(`kept: the store database ${w.store}\n`), kept);
  assert.match(kept, /^Nothing was deleted, and the record is kept\./m);
  assert.equal(await there(w.store), true);
  assert.equal(await there(w.record), true);
  await writeFile(w.store + '-wal', '');
  await writeFile(w.store + '-shm', '');
  const removed = ok(await w.remove());
  assert.match(removed, /^Everything in the record is gone\.$/m);
  for (const file of [w.store, w.store + '-wal', w.store + '-shm', w.record]) assert.equal(await there(file), false, file);
  const status = await w.run(['status']);
  assert.match(status.message, /There is no record/);
}));

test('local remove refuses while a program answers on the port of the service', () => withLocal(async w => {
  const server = createServer(socket => socket.destroy());
  await new Promise(done => server.listen(w.port, '127.0.0.1', done));
  try { await w.kept(/Stop the local service first/); }
  finally { await new Promise(done => server.close(done)); }
  ok(await w.remove());
}));

test('local remove refuses a store that another program has a transaction on', () => withLocal(async w => {
  const other = new DatabaseSync(w.store);
  other.exec('BEGIN IMMEDIATE');
  try { await w.kept(/Another program uses the store/); }
  finally { other.close(); }
  ok(await w.remove());
}));

test('local remove refuses a link and a directory', () => withLocal(async w => {
  const away = w.store + '.away';
  await rename(w.store, away);
  await symlink(away, w.store);
  await w.kept(/not a regular file/);
  assert.equal(await there(away), true);
  await rm(w.store);
  await mkdir(w.store);
  await w.kept(/not a regular file/);
  await rm(w.store, { recursive: true });
  await rename(away, w.store);
  await mkdir(w.store + '-wal');
  await w.kept(/not a regular file/);
}));

test('local remove refuses a store of another install and a file that is no store', () => withLocal(async w => {
  const db = new DatabaseSync(w.store);
  db.prepare('UPDATE writer_authority SET store_id = ?').run('another-store');
  db.close();
  await w.kept(/not the store of this record/);
  await writeFile(w.store, 'some other file of the person, which is not a database');
  await w.kept(/was not read/);
}));

test('local remove refuses a missing store, and ends a delete that stopped', () => withLocal(async w => {
  await rm(w.store);
  await w.kept(/is not there/, w.record);
  const record = await w.read();
  const mark = async deleting => {
    record.store.deleting = deleting;
    await writeFile(w.record, JSON.stringify(record));
  };
  // A mark without the proof of the store id lets nothing be deleted.
  await writeFile(w.store + '-wal', 'left');
  const { dev, ino } = await lstat(w.store + '-wal');
  for (const deleting of [true, { storeId: 'another-store', files: [null, `${dev}:${ino}`, null] }]) {
    await mark(deleting);
    await w.kept(/cannot be shown to be the one of this record/, w.record);
  }
  // A file beside it that was not there at the check.
  await mark({ storeId: record.storeId, files: [null, null, null] });
  await w.kept(/is not the one that was beside the store/, w.record);
  assert.equal(await there(w.store + '-wal'), true);
  await mark({ storeId: record.storeId, files: [null, `${dev}:${ino}`, null] });
  ok(await w.remove());
  for (const file of [w.store + '-wal', w.record]) assert.equal(await there(file), false, file);
}));
test('local remove says what a failed delete left, and keeps the data of a store that stays', () => withLocal(async w => {
  const remove = unlink => removeLocal({ recordPath: w.record, out() {}, unlink,
    options: { deleteStore: true, abandon: [], acceptUnproven: [], resolve: {} } });
  const no = path => file => {
    if (file === path) throw Object.assign(new Error('no'), { code: 'EPERM' });
    unlinkSync(file);
  };
  // The store file does not go: the side file with its newest rows is not touched.
  await writeFile(w.store + '-wal', '');
  const tried = [];
  await assert.rejects(remove(file => { tried.push(file); no(w.store)(file); }), error => error.exitCode === 2 &&
    error.message.includes(`${w.store} was not deleted (EPERM). Deleted: nothing.`));
  assert.deepEqual(tried, [w.store]);
  assert.equal((await w.read()).store.deleting, undefined);
  // A delete that says nothing and does nothing.
  await assert.rejects(remove(() => {}), /is still there\. Deleted: nothing\./);
  // A later delete fails: the mark stays, and the next run ends the delete.
  await assert.rejects(remove(no(w.record)), error => error.message.includes(`Deleted: ${w.store}`));
  assert.equal(await there(w.store), false);
  assert.equal((await w.read()).store.deleting.storeId, (await w.read()).storeId);
  await remove(unlinkSync);
  assert.equal(await there(w.record), false);
}));

test('local remove says what was deleted when a side file changes during the delete', () => withLocal(async w => {
  const remove = unlink => removeLocal({ recordPath: w.record, out() {}, unlink,
    options: { deleteStore: true, abandon: [], acceptUnproven: [], resolve: {} } });
  await writeFile(w.store + '-wal', '');
  // After the delete of the store file, the side file is a directory.
  await assert.rejects(remove(file => {
    unlinkSync(file);
    if (file === w.store) { unlinkSync(w.store + '-wal'); mkdirSync(w.store + '-wal'); }
  }), error => error.exitCode === 2 && !error.message.includes('Nothing was deleted') &&
    error.message.includes(`${w.store}-wal is not a regular file of this user. Deleted: ${w.store}.`));
  assert.equal(await there(w.record), true);
  // The control: with a file there again, the same delete ends.
  rmdirSync(w.store + '-wal');
  await remove(unlinkSync);
  assert.equal(await there(w.record), false);
}));

test('local remove takes no option of a hosted remove', () => withLocal(async w => {
  refused(await w.run(['remove', '--delete-store', '--abandon-step', 'database']), /takes --delete-store/);
  assert.equal(await there(w.store), true);
}));

// What each provider answers when it refuses a store request (#4001). The text holds what must not show.
const SECRETS = ['fixture', '0123456789abcdef0123456789abcdef', '11111111-2222-3333-4444-555555555555'];
const LIMIT = "Your account has exceeded D1's free tier daily row read limit. Wait until tomorrow (midnight UTC).";
const refusals = {
  cloudflare: { status: 400, body: { success: false, errors: [{ code: 7500, message: `${LIMIT} ${SECRETS.join(' ')}` }] } },
  bunny: { status: 429, body: { message: `Too many rows read ${SECRETS.join(' ')}` } },
};
const shown = {
  cloudflare: /the provider said: HTTP 400, code 7500: Your account has exceeded .*daily limit of the D1 plan.*midnight UTC/,
  bunny: /the provider said: HTTP 429: Too many rows read .*limits the number of requests/,
};
const noSecret = text => { for (const secret of SECRETS) assert.doesNotMatch(text, new RegExp(secret)); };

for (const host of ['cloudflare', 'bunny']) {
  test(`a refused store read shows the reason of the provider (simulated ${host})`, () => withSite(host, async w => {
    w.cloud.state.storeRefusal = refusals[host];
    const listed = await w.run(['site', 'list', '--tenant', 't']);
    assert.match(listed.message, shown[host]);
    assert.match(listed.message, /The refused request stored nothing\. Run the same command again/);
    assert.equal(listed.code, 2, listed.message);
    noSecret(listed.message);
    const status = await w.run(['status']);
    assert.equal(status.code, 3, status.message || status.text);
    assert.match(status.text, /store: not read; the provider said/);
    assert.match(status.text, shown[host]);
    noSecret(status.text);
  }));

  test(`a refused read in install names the steps that are done (simulated ${host})`, async () => {
    const w = await world(host);
    try {
      w.cloud.state.storeRefusal = refusals[host];
      const stopped = await w.run(['install']);
      assert.match(stopped.message, shown[host]);
      assert.match(stopped.message, /Done before this stop, and in the record: database .*it continues from there/);
      assert.equal(stopped.code, 3, stopped.message);
      noSecret(stopped.message);
      w.cloud.state.storeRefusal = null;
      ok(await w.run(['install']));
    } finally { await w.done(); }
  });
}

test('a host name of the store database is not printed (simulated bunny)', () => withSite('bunny', async w => {
  const [id] = w.cloud.state.databases.keys();
  const host = `${id.replace('_', '-')}-fake.lite.bunnydb.net`.toLowerCase();
  w.cloud.state.storeRefusal = { status: 429, body: { message: `no answer from ${host} for this read` } };
  const listed = await w.run(['site', 'list', '--tenant', 't']);
  assert.match(listed.message, /HTTP 429: no answer from \[redacted\] for this read/);
  assert.ok(!listed.message.toLowerCase().includes(host), listed.message);
}));

// No provider was seen to send a part or an encoded form of a secret. The words and the code stay.
test('a long run that can be a part of a secret is not printed (simulated cloudflare)', () => withSite('cloudflare', async w => {
  const part = 'Zml4dHVyZS1wYXJ0LW9mLWEtc2VjcmV0';
  w.cloud.state.storeRefusal = { status: 400, body: { success: false, errors: [{ code: 7500,
    message: `SQLITE_CONSTRAINT_FOREIGNKEY near ${part}%3D%3D and ${'a1'.repeat(12)} end` }] } };
  const listed = await w.run(['site', 'list', '--tenant', 't']);
  assert.match(listed.message, /HTTP 400, code 7500: SQLITE_CONSTRAINT_FOREIGNKEY near \[redacted\] and \[redacted\] end/);
}));

for (const host of ['cloudflare', 'bunny']) {
  test(`a damaged record does not hide the store error (simulated ${host})`, async () => {
    const w = await world(host);
    try {
      // The record is damaged while the run waits for the provider.
      Object.defineProperty(w.cloud.state, 'storeRefusal', { get() {
        writeFileSync(w.record, '{"cut');
        return refusals[host];
      } });
      const stopped = await w.run(['install']);
      assert.match(stopped.message, shown[host]);
      assert.match(stopped.message, /The record was not read, so it is not known what was done/);
      assert.equal(stopped.code, 3, stopped.message);
    } finally { await w.done(); }
  });
}

test('the running service gives no text of the provider to a visitor', async () => {
  const origin = 'https://management.example';
  const DB = { prepare: () => ({ bind: () => ({ all: async () => { throw new Error(`D1_ERROR: ${LIMIT}`); } }) }),
    batch: async () => { throw new Error(`D1_ERROR: ${LIMIT}`); } };
  const env = { PF_MANAGEMENT_ORIGIN: origin, PF_MANAGEMENT_STORE_ID: '11111111-2222-3333-4444-555555555555',
    PF_MANAGEMENT_GENERATION: '1', DB };
  let asked = 0;
  const counted = { ...env, DB: { ...DB, prepare: statement => { asked++; return DB.prepare(statement); } } };
  const reply = await cloudflareHost().fetch(new Request(origin + '/api/v1/tenants/t/sites/s/operations',
    { headers: { authorization: 'Bearer ' + 'A'.repeat(43) } }), counted);
  assert.ok(asked > 0, 'the control must reach the store');
  assert.equal(reply.status, 503);
  assert.deepEqual(await reply.json(), { error: { kind: 'store_unavailable' } });
});
