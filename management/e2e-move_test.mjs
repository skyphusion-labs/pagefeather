// The checks of the state move in the end-to-end run (tests/management/e2e-move.mjs). In each case the
// simulated provider or service does one wrong thing, and the named step must be the one that says so.
// The control is the whole order in e2e_test.mjs: with nothing wrong, each of these steps is a pass.
import { Socket } from 'node:net';
import assert from 'node:assert/strict';
import { build } from './bundle/build.mjs';
import { fakeCloud } from './fixtures/fake-providers.mjs';
import { runE2e } from '../tests/management/e2e.mjs';
import { CANCELLED, GONE, HISTORY, MOVE, NEW_ONLY, NO_REPLAY, OLD_CREDENTIAL, OLD_WRITER, PASSKEY, SEEDED,
  oldCopiesGone } from '../tests/management/e2e-move.mjs';
import { freshOf } from './fixtures/fake-providers.mjs';

const dist = await Deno.makeTempDir({ prefix: 'pf-dist-' });
await build(dist);
globalThis.addEventListener('unload', () => Deno.removeSync(dist, { recursive: true }));

const env = { cloudflare: { CLOUDFLARE_API_TOKEN: 'fixture', CLOUDFLARE_ACCOUNT_ID: 'fixture-account' },
  bunny: { BUNNYNET_API_KEY: 'fixture' } };
const answer = (status, value = {}) => new Response(JSON.stringify(value),
  { status, headers: { 'content-type': 'application/json', 'x-content-type-options': 'nosniff' } });
const taken = () => answer(200, { state: 'completed' });

// What the run asks after the move, by name: "finish 3" is the third confirm, "old read 1" the first read
// with the token from before the move, "submit KEY" a write request.
async function run(provider, wrong) {
  const work = await Deno.makeTempDir(), lines = [], cloud = fakeCloud({ app: true });
  const seen = {}, count = name => `${name} ${seen[name] = (seen[name] ?? 0) + 1}`;
  let old = null, moved = false, paused = false;
  const stores = () => [...cloud.state.databases.values()].map(item => item.db);
  const world = { cloud,
    // The stores before and after the move. The second store is the one of the cancelled move.
    before: () => stores()[0], after: () => stores()[2] };
  const fetchImpl = async (url, init = {}) => {
    const { hostname, pathname } = new URL(url), method = init.method ?? 'GET';
    const key = init.headers?.['idempotency-key'], token = init.headers?.authorization;
    let name = null;
    if (hostname.endsWith('.lite.bunnydb.net')) {
      if (moved && init.body.includes('"SELECT 1"')) name = count('store read');
    } else if (/^api\.(cloudflare|bunny)/.test(hostname)) {
      if (method === 'GET' && /database\/[^/]+$|databases\/[^/]+$/.test(pathname)) name = 'read of ' + pathname.split('/').at(-1);
    } else if (key?.startsWith('move-')) {
      if (key === 'move-queued') {
        old = token;
        world.generation = world.before().prepare('SELECT generation FROM writer_authority').get().generation;
      }
      if (key === 'move-old-token') moved = true;
      if (key === 'move-paused') paused = true;
      name = 'submit ' + key;
    } else if (old && token === old && method === 'GET' && /operations\/[^/]+$/.test(pathname)) {
      name = count('old read');
    } else if (old && token !== old && method === 'GET' && /operations\/[^/]+$/.test(pathname)) {
      name = count('new read');
    } else if (paused && !old && method === 'GET' && /operations\/[^/]+$/.test(pathname)) {
      name = count('read after the cancel');
    } else if (moved && pathname.endsWith('/decision/finish')) name = count('finish');
    const reply = name && await wrong(name, world, () => cloud.fetchImpl(url, init));
    return reply ?? cloud.fetchImpl(url, init);
  };
  try {
    const code = await runE2e({ provider, work, env: env[provider], expiryWait: 0, waits: async () => {}, fetchImpl, freshImpl: freshOf(fetchImpl),
      extra: { store: cloud.store, sleep: async () => {}, lossWindow: 0, bundleDirectory: dist }, out: line => lines.push(line) });
    return { code, report: lines.join('\n') };
  } finally { await Deno.remove(work, { recursive: true }); }
}

const at = (wanted, act) => (name, world, next) => name === wanted ? act(world, next) : undefined;
const sql = (store, text) => world => { world[store]().exec(text); };
// The old store as if the move had not retired it.
const reopened = generation => world => {
  world.before().exec('DROP TRIGGER audit_update; DROP TRIGGER audit_delete; ' +
    "DELETE FROM audit WHERE event = 'writer.moved'; " +
    `UPDATE writer_authority SET phase = 'active', generation = ${generation(world)}`);
};
// One audit row is not the row from before the move. The rules of the store stay.
const changedAudit = where => world => {
  const rule = world.after().prepare("SELECT sql FROM sqlite_master WHERE name = 'audit_update'").get().sql;
  world.after().exec(`DROP TRIGGER audit_update; UPDATE audit SET actor = 'x' WHERE ${where}`);
  world.after().exec(rule);
};
const otherAudit = changedAudit('seq = 2');
// The newest row before the pause: a row of the last confirm.
const lastConfirm = changedAudit("seq = (SELECT max(seq) FROM audit WHERE event NOT LIKE 'writer.%' AND " +
  "seq < (SELECT max(seq) FROM audit WHERE event = 'writer.paused'))");
const unauthorized = () => answer(401, { error: { kind: 'unauthorized' } });
const cases = [
  ['the service that names the old store is not reported', SEEDED, 'the seeded failure was not reported', at('new read 1', taken)],
  ['an audit row is not the row from before the move', HISTORY, 'the audit rows are not those from before the move',
    at('new read 2', otherAudit)],
  ['an audit row of the last confirm is not the row from before the move', HISTORY,
    'the audit rows are not those from before the move', at('new read 2', lastConfirm)],
  ['a write is taken while the move is stopped', CANCELLED, 'a write during the stopped move: got 202',
    at('submit move-paused', () => answer(202, { operation: { id: 'x' } }))],
  ['the completed change is not the same after the move', HISTORY, 'the completed change',
    at('new read 1', sql('after', "UPDATE operations SET updated = updated + 1 WHERE state = 'completed'"))],
  ['the queued change is still queued after the move', HISTORY, 'the queued change: expected cancelled, got queued',
    at('new read 7', sql('after', "UPDATE operations SET state = 'queued' WHERE state = 'cancelled' AND created = (SELECT max(created) FROM operations WHERE state = 'cancelled')"))],
  ['the service still reads the old store after the move', MOVE, 'the service does not read the new store: expected 200, got 401',
    at('new read 2', unauthorized)],
  ['an old copy answers late after the move', NO_REPLAY, 'the control: the new bearer token: expected 200, got 401',
    at('new read 3', unauthorized)],
  ['the old bearer token reads', NO_REPLAY, 'a read with the old bearer token: expected 401, got 200', at('old read 1', taken)],
  ['the old bearer token writes', NO_REPLAY, 'a write with the old bearer token: expected 401, got 202',
    at('submit move-old-token', () => answer(202, { operation: { id: 'x' } }))],
  ['a decision that was not sent is taken after the move', NO_REPLAY, 'not sent before the move, with the passkey off', at('finish 1', taken)],
  ['a used decision is taken after the move', NO_REPLAY, 'used before the move, with the passkey off', at('finish 2', taken)],
  ['the passkey is on after the move', PASSKEY, 'the passkey after the move: expected 403, got 200',
    at('submit move-new', sql('after', 'UPDATE passkeys SET enabled = 1'))],
  ['the first "passkey enable" already turns the passkey on', PASSKEY, 'the passkey after the first "passkey enable"', at('finish 4', taken)],
  ['the passkey stays off after it is enabled', PASSKEY, 'the control: the same passkey', at('finish 7', () => answer(403, { error: { kind: 'forbidden' } }))],
  ['a decision that was not sent is taken once the passkey is on', PASSKEY, 'not sent before the move, with the passkey on', at('finish 5', taken)],
  ['a used decision is taken once the passkey is on', PASSKEY, 'used before the move, with the passkey on', at('finish 6', taken)],
  ['a new write is in the old store too', NEW_ONLY, 'the rows of the old store',
    at('submit move-new-only', sql('before', "INSERT INTO tenants (id) VALUES ('both')"))],
  ['the old store is changed in place by a new write', NEW_ONLY, 'the rows of the old store',
    at('submit move-new-only', sql('before', `INSERT INTO audit (claim_id, tenant, site, event, subject, actor, at, digest, previous)
      SELECT 'x', tenant, site, event, subject, actor, at, '${'0'.repeat(64)}', digest FROM audit ORDER BY seq DESC LIMIT 1`))],
  ['the old store takes a write of the old writer', OLD_WRITER, 'tenant add of the old writer: expected refused, got won',
    at('finish 7', reopened(world => world.generation))],
  ['the old store takes a write with its newest generation', OLD_WRITER, 'with the newest generation: expected refused, got won',
    at('finish 7', reopened(() => 'generation'))],
];

// A Worker has no store credential.
const bunnyCases = [
  ['the old store still takes its credential', OLD_CREDENTIAL, 'the old store answered 200', at('store read 1', taken)],
  ['the new credential does not read', OLD_CREDENTIAL, 'the control: the new credential', at('store read 2', () => answer(401))],
];

for (const provider of ['cloudflare', 'bunny']) {
  for (const [what, step, why, wrong] of [...cases, ...provider === 'bunny' ? bunnyCases : []]) {
    Deno.test(`simulated ${provider}: the state move is red when ${what}`, async () => {
      const { code, report } = await run(provider, wrong);
      assert.notEqual(code, 0);
      const red = report.split('\n').filter(line => line.startsWith('FAIL'));
      assert.ok(red.length && red[0].includes(step) && red[0].includes(why), report);
    });
  }

  Deno.test(`simulated ${provider}: an old copy that answers late after the cancel is waited out`, async () => {
    // The first reply is good. Then one copy still reads the old store, as #4003 measured.
    let late = 0;
    const { report } = await run(provider, at('read after the cancel 2', () => { late++; return unauthorized(); }));
    assert.equal(late, 1);
    assert.match(report, /^0 failed, 1 not run that had to run$/m);
    // Each of the two replay checks prints the age of its decisions.
    assert.equal(report.match(/the decisions were \d+ s old/g)?.length, 2, report);
  });

  Deno.test(`simulated ${provider}: a database that is still there after remove is reported`, async () => {
    const reads = {};
    const { report } = await run(provider, async (name, world, next) => {
      if (!name.startsWith('read of ')) return undefined;
      const reply = await next();
      // The remove command reads "not there" three times. The next read finds the database.
      if (reply.status !== 404 || (reads[name] = (reads[name] ?? 0) + 1) !== 4) return reply;
      const id = name.slice(8);
      return answer(200, provider === 'cloudflare' ? { success: true, result: { uuid: id, name: 'x' } } : { db: { id, name: 'x' } });
    });
    assert.match(report, new RegExp(`^FAIL {5}${GONE} \\(databases that are still there: expected 0, got \\d`, 'm'), report);
  });
}

Deno.test('the wait for old copies fails when they do not go away', async () => {
  let reads = 0;
  const waits = async () => {}, trail = [], on = { waits, trail };
  await assert.rejects(oldCopiesGone(async () => {
    if (++reads % 50 === 0) throw new Error('old');
    trail.push(new Socket());
  }, on),
    /not confirmed: an old copy of the service still answers: old/);
  reads = 0;
  await oldCopiesGone(async () => { reads++; trail.push(new Socket()); }, on);
  assert.equal(reads, 61);
  // Replies on one connection, and no reply, end no wait.
  const one = new Socket();
  await assert.rejects(oldCopiesGone(async () => { trail.push(one); }, on), /not confirmed/);
  await assert.rejects(oldCopiesGone(async () => {}, on), /not confirmed/);
});
