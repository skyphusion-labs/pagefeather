// The part of the end-to-end run (e2e.mjs) that moves the state to another store (#3943, exit items 3, 4
// and 5 of #3863). All steps use the installed service and the "manage" command. Three things need more:
//   - the old writer: no installed service has its settings after the move, so the store driver is used;
//   - the row counts of the old store and of the new store;
//   - a stop of the move at one exact write (the store driver does not send it), and a publish that does
//     not arrive (this run holds that request back). The local "manage" command takes no other driver, so
//     that one local move calls the same code without the command line.
import { lstatSync } from 'node:fs';
import { issueToken } from '../../management/auth.mjs';
import { providerFor } from '../../management/install/command.mjs';
import { localTarget, sqliteAt } from '../../management/install/local.mjs';
import { moveStore } from '../../management/install/move-store.mjs';
import { hostedStore } from '../../management/install/store-ops.mjs';
import { COUNTED_TABLES, LOCAL_TABLES, STATE_TABLES } from '../../management/state-snapshot.mjs';
import { quiet } from '../../management/install/quiet.mjs';
import { StoreError } from '../../management/store-driver.mjs';
import { managementStore, newClaimId } from '../../management/store.mjs';

// What the refused decisions do not show.
const REPLAY_LIMIT = 'A refused decision shows that a replay is refused, not that the move is the reason: ' +
  'its operation is already completed or cancelled, and that alone refuses it';
export const PREPARE = 'before the move: a completed change, a queued change, a passkey and a bearer token';
export const CANCELLED = 'a move that stops before the old store is retired and is then cancelled: the old store works again';
export const SEEDED = 'seeded failure: a service that still names the old store is reported red';
export const MOVE = 'move the state to another store, with the same host name';
export const HISTORY = 'after the move: the completed change and its audit rows are the same, the queued change is cancelled';
export const NO_REPLAY = 'refused after the move: the old bearer token, and a decision from before the move';
export const PASSKEY = 'refused after the move: the passkey, until the operator enables it again';
export const NEW_ONLY = 'after the move: a new write is in the new store only';
export const OLD_WRITER = 'after the move: the old writer changes nothing in the old store';
export const OLD_CREDENTIAL = 'after the move: the old store refuses its service credential, and it is still there';
export const MOVE_STEPS = Object.freeze([PREPARE, CANCELLED, SEEDED, MOVE, NO_REPLAY, PASSKEY, HISTORY, NEW_ONLY,
  OLD_WRITER, OLD_CREDENTIAL]);
export const GONE = 'remove: each store database is gone, read by its id';

const must = (condition, label) => { if (!condition) throw new Error(label); };
const expect = (actual, wanted, label) => must(actual === wanted, `${label}: expected ${wanted}, got ${actual}`);

// After a publish an old copy of the service can still answer now and then (#4003). ask throws for each
// answer that is not from the new version. This is the quiet wait of the installer.
// trail gets the connection of each reply, so a read of the wait names the ones that it used (#4045).
export async function oldCopiesGone(ask, { waits, trail }) {
  let last = 'no answer';
  const done = await quiet(async () => {
    const from = trail.length;
    try { await ask(); return trail.slice(from); } catch (error) { last = error.message; return false; }
  }, { sleep: waits });
  if (done) return done;
  throw new Error('not confirmed: an old copy of the service still answers: ' + last);
}

// The publish of each provider. With "held" the provider seems to take it, and it does not arrive. The
// variables of Bunny are held too: a running service was once seen to take one with no publish.
export function heldPublish(provider) {
  const publish = provider === 'cloudflare' ? { PUT: /\/workers\/scripts\/[^/]+$/ }
    : { POST: /\/compute\/script\/\d+\/publish(\/|$)/, PUT: /\/compute\/script\/\d+\/variables$/ };
  let held = 0;
  return { count: () => held, send(url, init = {}, next) {
    if (!publish[init.method ?? 'GET']?.test(new URL(url).pathname)) return next(url, init);
    held++;
    return Promise.resolve(provider === 'cloudflare' ? Response.json({ success: true, result: {} })
      : new Response(null, { status: 204 }));
  } };
}

// A stop of the move on each provider: the write that retires the old store is not sent. open gives { driver }.
export function stopBeforeRetire(open) {
  let stops = 0;
  return { count: () => stops, async open(...of) {
    const opened = await open(...of);
    return { ...opened, driver: { ...opened.driver, atomic(input) {
      if (!JSON.stringify(input).includes('"writer.moved"')) return opened.driver.atomic(input);
      stops++;
      throw new StoreError('unknown');
    } } };
  } };
}

// Each database file or database that the record names, and a read of which of them are there.
export function databasesOf({ provider, record, env, fetchImpl, extra }) {
  if (provider === 'local') {
    const files = [record.storePath, ...(record.retired ?? []).map(item => item.path), record.move?.path]
      .filter(Boolean).flatMap(path => [path, path + '-wal', path + '-shm']);
    return { count: files.length / 3, there: async () => files.filter(path => {
      try { lstatSync(path); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
    }).length };
  }
  const ids = Object.entries(record.steps).filter(([key, step]) => /^database\d*$/.test(key) && step.state === 'created')
    .map(([, step]) => step.id);
  return { count: ids.length, async there() {
    const { kinds } = providerFor({ provider }, env, { ...extra, fetchImpl });
    let found = 0;
    for (const id of ids) if (await kinds.database.read(id)) found++;
    return found;
  } };
}

// run: the helpers of e2e.mjs. on: what the steps before made. The write switch is on.
export async function moveSteps({ provider, hosted, recordPath, record, env, extra, fetchImpl, waits, results, step, manage,
  up, send, base, submit, queued, stateOf, rotate, begin, assertion, finish, decide, credential, storeStatus,
  trail, count, life },
{ owner }) {
  const site = 'main';
  const hostedStores = hosted && (extra.store ?? hostedStore({ fetchImpl }));

  // A store of this install, past the service. where: a file path, or the id of a hosted database.
  async function withStore(where, body) {
    if (!hosted) {
      const opened = await sqliteAt(where);
      try { return await body(opened.driver); } finally { opened.close(); }
    }
    const access = provider === 'cloudflare'
      ? { provider, account: env.CLOUDFLARE_ACCOUNT_ID, databaseId: where, token: env.CLOUDFLARE_API_TOKEN }
      // This makes a database token that ends after 15 minutes. "remove" deletes the database before that.
      : { provider, databaseId: where, key: env.BUNNYNET_API_KEY, issuing() {} };
    return body((await hostedStores.open(access)).driver);
  }
  const place = () => {
    const { storeId, generation, storePath, steps } = record();
    return { storeId, generation, where: hosted ? steps.database.id : storePath };
  };
  const names = [...Object.keys(STATE_TABLES), ...COUNTED_TABLES, ...LOCAL_TABLES];
  const one = async (driver, sql, ...params) => (await driver.read({ sql, params })).rows[0];
  // The number of rows of each table, and the digest of the newest audit row.
  const countsIn = driver => one(driver, 'SELECT ' + names.map(name => `(SELECT count(*) FROM ${name}) AS ${name}`).join(', ') +
    ', (SELECT digest FROM audit ORDER BY seq DESC LIMIT 1) AS newest');
  const text = value => JSON.stringify(value);
  const unchanged = (now, old, label) => {
    const other = Object.keys(old).filter(name => now[name] !== old[name]);
    must(!other.length, `${label}: changed in ${other.join(', ')}`);
  };

  const readChange = async (token, id) => {
    const reply = await send(`${base(site)}/operations/${id}`, { token });
    expect(reply.status, 200, 'read of the change');
    return text(reply.json);
  };
  const status = async (token, id) => (await send(`${base(site)}/operations/${id}`, { token })).status;
  const answers = (token, id, label) => async () => expect(await status(token, id), 200, label);
  // After a publish. A local service is started again, so it has no old copy.
  async function serves(printed, ask) {
    if (hosted) return count(await oldCopiesGone(ask, { waits, trail }));
    await up(printed);
    await ask();
  }
  const auditPair = printed => /^audit: count (\d+), full ([a-f0-9]{64})$/m.exec(printed) ?? [];

  let before, token, done, waiting, kept, pair, used, unused, madeAt, oldCredential;
  if (!await step(PREPARE, async () => {
    await manage(['principal', 'add', '--tenant', 'e2e', '--principal', 'mover']);
    await manage(['grant', 'add', '--tenant', 'e2e', '--site', site, '--principal', 'mover', '--action', 'packages.test_change']);
    token = (await rotate('mover')).token;
    done = await queued(site, token, 'move-done');
    expect((await decide(owner, site, done)).status, 200, 'confirm');
    kept = await readChange(token, done);
    expect(JSON.parse(kept).state, 'completed', 'state');
    before = place();
    oldCredential = { ...credential };
    if (provider === 'bunny') expect(await storeStatus(oldCredential), 200, 'the service credential reads the store');
  })) return;

  // The cancel first: it leaves the same install in use, so one install shows both.
  if (!await step(CANCELLED, async () => {
    const target = hosted ? null : localTarget({ recordPath, out() {} });
    const stop = stopBeforeRetire(hosted ? hostedStores.open : target.side);
    const stopped = await (hosted ? manage(['move-store'], { store: { ...hostedStores, open: stop.open } })
      : moveStore({ ...target, side: stop.open }, { recordPath, out() {}, actor: 'e2e',
        options: { abandon: [], resolve: {} } })).then(() => null, error => error);
    must(stopped, 'the move did not stop');
    must(stop.count(), 'the move stopped before the write that retires the old store');
    // The control: the old store is paused, so it takes no write now.
    const paused = await submit(site, token, 'move-paused');
    must(paused.status === 409 || paused.status === 503, `a write during the stopped move: got ${paused.status}`);
    const printed = await manage(['move-store', '--cancel']);
    must(/^cancelled: the service uses the old store\.$/m.test(printed), 'the command does not say that the move is cancelled');
    // An old copy can give this read too, so here only the length of the wait counts.
    await serves(printed, answers(token, done, 'a read after the cancel'));
    const now = place();
    must(now.where === before.where && now.storeId === before.storeId, 'the service does not name the old store');
    expect(await readChange(token, done), kept, 'the completed change');
    const id = await queued(site, token, 'move-after-cancel');
    expect((await decide(owner, site, id)).status, 200, 'confirm with the same passkey and token');
    expect(await stateOf(site, token, id), 'completed', 'state');
    before = now;
  })) return;

  let next;
  const servesNew = () => answers(next, done, 'the service does not read the new store')();
  if (!await step(MOVE, async () => {
    // The two decisions are made as late as possible, because a challenge lives for some minutes only.
    const confirmed = await queued(site, token, 'move-used');
    const first = await begin(site, confirmed);
    used = { begun: first, input: await assertion(owner, first) };
    waiting = await queued(site, token, 'move-queued');
    madeAt = Date.now();
    const begun = await begin(site, waiting);
    unused = { begun, input: await assertion(owner, begun) };
    expect((await finish(first, used.input)).status, 200, 'confirm');
    // After the last confirm, so that its audit rows are in the pair.
    pair = auditPair(await manage(['status'], { allow: [0, 3] }));
    must(pair.length, '"status" shows no audit pair');
    const { origin } = record();
    let printed, held;
    if (hosted) {
      // The command itself must see that the service still names the old store.
      held = heldPublish(provider);
      // No publish arrives, so a pause between the reads of its proof would only use up time. The clock of the
      // command goes on by 3 seconds for each pause, so that the wait still ends, after about 40 reads.
      let clock = 0;
      printed = await manage(['move-store'], { allow: [3], through: held.send, clock: () => clock,
        sleep: async () => { clock += 3000; } });
      must(held.count(), 'no publish was held back');
      must(/^The move is not finished\. Run "move-store" again\.$/m.test(printed), 'the command does not say that the move is not finished');
    } else printed = await manage(['move-store']);
    next = (await rotate('mover')).token;
    // The service still names the old store now, so the check of this step must report that.
    await step(SEEDED, servesNew);
    const red = results.get(SEEDED);
    results.set(SEEDED, red.status === 'FAIL' && /^the service does not read the new store: expected 200, got (401|503)$/.test(red.why)
      ? { status: 'pass', why: 'reported red: ' + red.why } : { status: 'FAIL', why: 'the seeded failure was not reported' });
    if (hosted) printed = await manage(['move-store']);
    must(/^moved: the service uses the new store\. The host name is the same\.$/m.test(printed), 'the command does not say that the state moved');
    const cancelled = Number(/^Work that was still queued at the pause is cancelled by the move \((\d+) operation/m.exec(printed)?.[1]);
    // The old store is as it was at the pause, so it still has the queued work.
    const { n } = await withStore(before.where, driver => one(driver, "SELECT count(*) AS n FROM operations WHERE state = 'queued'"));
    must(n > 0, 'the old store has no queued work');
    expect(cancelled, n, 'the printed number of cancelled operations');
    // The command has just done the quiet wait, so one read is enough. An old copy that still answers later
    // makes a later step red.
    if (!hosted) await up(printed);
    await servesNew();
    const now = place();
    must(now.where !== before.where && now.storeId !== before.storeId, 'the record still names the old store');
    expect(record().origin, origin, 'origin');
  })) return;
  const after = place();

  const age = () => `the decisions were ${Math.round((Date.now() - madeAt) / 1000)} s old`;
  const replays = async when => {
    must(Date.now() - madeAt < life, `the decision is too old: its refusal would show nothing, ${age()}`);
    expect((await finish(unused.begun, unused.input)).status, 403, `a decision that was not sent before the move, ${when}`);
    expect((await finish(used.begun, used.input)).status, 403, `a decision that was used before the move, ${when}`);
  };
  await step(NO_REPLAY, async () => {
    expect(await status(token, done), 401, 'a read with the old bearer token');
    expect((await submit(site, token, 'move-old-token')).status, 401, 'a write with the old bearer token');
    expect(await status(next, done), 200, 'the control: the new bearer token');
    await replays('with the passkey off');
    return { note: `${age()}. ${REPLAY_LIMIT}` };
  });

  let enabled = false;
  await step(PASSKEY, async () => {
    const id = await queued(site, next, 'move-new');
    expect((await decide(owner, site, id)).status, 403, 'the passkey after the move');
    expect(await stateOf(site, next, id), 'queued', 'state');
    const enable = ['passkey', 'enable', '--tenant', 'e2e', '--site', site, '--credential', owner.credentialId];
    const first = await manage(enable).then(() => '', error => error.message);
    const time = /with --created (\S+Z)\.$/.exec(first)?.[1];
    must(time, 'the first "passkey enable" does not ask for the time');
    expect((await decide(owner, site, id)).status, 403, 'the passkey after the first "passkey enable"');
    await manage([...enable, '--created', time]);
    // At once, because the decisions get old. The control after it shows that the passkey is on, so the
    // passkey is not the reason for this refusal.
    await replays('with the passkey on');
    const replayed = age();
    expect((await decide(owner, site, id)).status, 200, 'the control: the same passkey after "passkey enable"');
    expect(await stateOf(site, next, id), 'completed', 'state');
    enabled = true;
    expect(await stateOf(site, next, waiting), 'cancelled', 'the queued change');
    return { note: `${replayed}. ${REPLAY_LIMIT}` };
  });

  // The steps before this one use the decisions, and those live for some minutes only.
  await step(HISTORY, async () => {
    expect(await readChange(next, done), kept, 'the completed change');
    expect(await stateOf(site, next, waiting), 'cancelled', 'the queued change');
    const printed = await manage(['status', '--audit-count', pair[1], '--audit-full', pair[2]], { allow: [0, 3] });
    must(printed.split('\n').includes(`audit: the first ${pair[1]} rows are the rows of the kept pair`),
      'the audit rows are not those from before the move');
  });

  const has = (where, id) => withStore(where, async driver =>
    (await one(driver, 'SELECT count(*) AS n FROM operations WHERE id = ?', id)).n);
  await step(NEW_ONLY, async () => {
    const [old, now] = [await withStore(before.where, countsIn), await withStore(after.where, countsIn)];
    const id = await queued(site, next, 'move-new-only');
    if (enabled) expect((await decide(owner, site, id)).status, 200, 'confirm');
    unchanged(await withStore(before.where, countsIn), old, 'the rows of the old store');
    expect(await has(before.where, id), 0, 'the new change in the old store');
    expect(await has(after.where, id), 1, 'the control: the new change in the new store');
    const grown = await withStore(after.where, countsIn);
    must(grown.operations === now.operations + 1 && grown.audit > now.audit, 'the control: the counts of the new store did not grow');
  });

  // The one step that writes to a store without a shipped command (ruling on #3927). Exit item 3 of #3863 asks for
  // an old writer, and no shipped command can act as one, because the service already reads the new store. It uses
  // only the two stores that this run made, and the write in the new store is its control.
  await step(OLD_WRITER, async () => {
    const { digest } = issueToken();
    const writes = { 'tenant add': store => store.tenants.add({ claimId: newClaimId(), actor: 'e2e', tenant: 'old-writer' }),
      'token issue': store => store.tokens.issue({ claimId: newClaimId(), actor: 'e2e', tenant: 'e2e', principal: 'dev', digest, ttl: 60000 }) };
    const old = await withStore(before.where, countsIn);
    // The generation of the old store went up with the move. A writer that knows it is refused too.
    const latest = { ...before, generation: (await withStore(before.where, driver =>
      one(driver, 'SELECT generation FROM writer_authority'))).generation };
    for (const [name, write] of Object.entries(writes)) {
      const sent = at => withStore(at.where, async driver => (await write(managementStore(driver, at))).kind);
      expect(await sent(before), 'refused', name + ' of the old writer');
      expect(await sent(latest), 'refused', name + ' of the old writer with the newest generation');
      unchanged(await withStore(before.where, countsIn), old, 'the rows of the old store after ' + name);
      expect(await sent(after), 'won', `the control: ${name} in the new store`);
    }
  });

  if (provider === 'bunny') {
    await step(OLD_CREDENTIAL, async () => {
      const refused = await storeStatus(oldCredential);
      must(refused === 401 || refused === 403, `the old store answered ${refused}`);
      expect(await has(before.where, done), 1, 'the control: the old store has its rows');
      expect(await storeStatus(credential), 200, 'the control: the new credential reads the new store');
    });
  }
}
