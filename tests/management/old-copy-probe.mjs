// Which copy of the Worker answers after a store move, and for how long (#4076). It is a measurement, not a gate.
// It installs the service with the shipped installer, moves the store, waits until the command says that the move is
// done, and then reads on new connections. Each reply names its settings in a header, and the probe compares that
// mark with the marks of the settings that this run published.
//
//   deno run -A tests/management/old-copy-probe.mjs --work DIR
//     [--minutes 12] [--rounds 1] [--readers 4]   a round is one move and one watch
//     [--cancel-first]          in each round, stop one move before the old store is retired and cancel it
//     [--origin https://HOST]   a host name that you control
//     [--teardown]              only remove what the record in DIR names, then stop
//
// It needs CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN. A live run is started by hand (N28).
// Exit: 0 each reply came from the new settings, 1 at least one reply was not expected (the times are printed),
// 2 it did not start and touched nothing, 3 the measurement does not count, or the teardown is not complete.
import { lstatSync, readFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MARK_HEADER, settingsMark } from '../../management/hosts/store-vars.mjs';
import { fromService } from '../../management/install/api.mjs';
import { providerFor, runManage } from '../../management/install/command.mjs';
import { NEW_CONNECTION } from '../../management/install/quiet.mjs';
import { hostedStore } from '../../management/install/store-ops.mjs';
import { newConnections, redact, revision } from './e2e.mjs';
import { databasesOf, heldPublish, stopBeforeRetire } from './e2e-move.mjs';

const provider = 'cloudflare';
const GAP_MS = 500;
const WARM_READS = 40;
const SEED_READS = 20;
const SHOWN = 200;
const must = (condition, label) => { if (!condition) throw new Error(label); };
const pause = ms => new Promise(done => setTimeout(done, ms));

export async function runProbe({ work, origin: wantedOrigin, minutes = 12, rounds = 1, readers = 4, cancelFirst = false,
  teardownOnly = false,
  env = Deno.env.toObject(), fetchImpl = newConnections, extra = {}, waits = pause, clock = () => performance.now(),
  out = line => console.log(line) }) {
  const recordPath = resolve(work, 'record.json');
  const record = () => { try { return JSON.parse(readFileSync(recordPath, 'utf8')); } catch { return null; } };
  const held = () => { try { lstatSync(recordPath); return true; } catch (error) { return error.code !== 'ENOENT'; } };
  if (held() !== teardownOnly) {
    out(teardownOnly ? 'There is no record in the work directory. Nothing was removed.'
      : 'A record is in the work directory. Run with --teardown first. Nothing was touched.');
    return 2;
  }
  const from = revision(fileURLToPath(new URL('../../', import.meta.url)));
  const known = () => {
    const found = record();
    return [env.CLOUDFLARE_ACCOUNT_ID, env.CLOUDFLARE_API_TOKEN, found?.account, resolve(work), homedir(), userInfo().username,
      found?.name, found?.origin && new URL(found.origin).host, ...Object.values(found?.steps ?? {}).map(step => step.id)];
  };

  // The settings of each version that this run published, by mark. A store is named by its number in the run.
  const settings = new Map(), stores = [];
  let current = null;
  async function remember() {
    const found = record();
    if (!found?.storeId) return;
    if (!stores.includes(found.storeId)) stores.push(found.storeId);
    current = await settingsMark({ storeId: found.storeId, generation: found.generation, writes: found.writes === true });
    settings.set(current, `store ${stores.indexOf(found.storeId) + 1}, generation ${found.generation}, ` +
      `switch ${found.writes === true ? 'on' : 'off'}`);
  }

  // The time at which the provider took the last upload of the Worker.
  let publishedAt = null;
  const observed = async (url, init = {}) => {
    const reply = await fetchImpl(url, init);
    if (init.method === 'PUT' && /\/workers\/scripts\/[^/]+$/.test(new URL(url).pathname)) publishedAt = clock();
    return reply;
  };
  async function manage(line, { allow = [0], through, ...change } = {}) {
    const lines = [];
    const code = await runManage(line.concat('--provider', provider, '--record', recordPath), env,
      { out: text => lines.push(text) }, { ...extra, fetchImpl: through ? (url, init) => through(url, init, observed) : observed,
        ...change, terminal: false, actor: 'probe' });
    must(allow.includes(code), `manage ${line[0]} exit ${code}`);
    await remember();
    return lines.join('\n');
  }

  let origin = null, operationId = null, token = null;
  const base = '/api/v1/tenants/probe/sites/main';
  const places = [];
  // One request. No reply, or a reply of something in front of the service, is a result too.
  async function ask(path, { status, method = 'GET', headers = {}, body }) {
    const started = clock();
    try {
      const reply = await fetchImpl(origin + path, { method, body, redirect: 'manual', signal: AbortSignal.timeout(30000),
        headers: { ...NEW_CONNECTION, ...headers } });
      const text = await reply.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* not from the service */ }
      // The end of this header is the place of the edge. It is printed as a number only.
      const colo = /-([A-Z]{3})$/.exec(reply.headers.get('cf-ray') ?? '')?.[1];
      if (colo && !places.includes(colo)) places.push(colo);
      const ours = fromService(reply, json), mark = ours ? reply.headers.get(MARK_HEADER) : null;
      return { started, ended: clock(), method, status: reply.status, json, mark, good: mark === current && reply.status === status,
        kind: /^[a-z_]{1,40}$/.exec(json?.error?.kind ?? '')?.[0] ?? '',
        place: colo ? `place ${places.indexOf(colo) + 1}` : 'place not known',
        by: !ours ? 'not from the service' : settings.get(mark) ?? 'settings that this run did not publish' };
    } catch (error) {
      return { started, ended: clock(), method, status: 0, mark: null, good: false, kind: error.name, place: 'place not known', by: 'no reply' };
    }
  }
  const read = () => ask(`${base}/operations/${operationId}`, { status: 200, headers: { authorization: 'Bearer ' + token } });
  // The first request of a passkey decision. The change is cancelled by the move, so each store refuses it. The mark
  // tells the two apart.
  const decision = () => ask(`${base}/passkeys/decision/begin`, { status: 403, method: 'POST',
    headers: { origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
    body: JSON.stringify({ operationId, purpose: 'confirm' }) });

  // Some readers at the same time. more says if one more round of requests starts.
  async function watch(more, asks, seen) {
    await Promise.all(Array.from({ length: readers }, async (_, index) => {
      for (let turn = index; more(); turn++) {
        seen(await asks[turn % asks.length]());
        await waits(GAP_MS);
      }
    }));
  }
  const reads = count => () => count-- > 0;
  const seconds = ms => (ms / 1000).toFixed(1) + ' s';
  const table = replies => {
    const counts = new Map();
    for (const { method, status, kind, by } of replies) {
      const line = `${method} ${status || 'no reply'}${kind ? ' ' + kind : ''}, ${by}`;
      counts.set(line, (counts.get(line) ?? 0) + 1);
    }
    for (const [line, count] of counts) out(`  ${count} x ${line}`);
  };
  const issue = async () => /^token \(shown once[^)]*\): (\S+)$/m.exec(
    await manage(['rotate', '--tenant', 'probe', '--principal', 'reader', '--print-secret']))[1];

  async function setUp() {
    await manage(['install', ...(wantedOrigin ? ['--origin', wantedOrigin] : [])]);
    origin = record().origin;
    await manage(['install', '--accept-host-name', new URL(origin).hostname]);
    await manage(['install', '--writes', 'on']);
    await manage(['tenant', 'add', '--tenant', 'probe']);
    await manage(['principal', 'add', '--tenant', 'probe', '--principal', 'reader']);
    await manage(['site', 'add', '--tenant', 'probe', '--site', 'main']);
    await manage(['enroll', '--tenant', 'probe', '--site', 'main', '--admin-origin', 'https://wp.invalid.example']);
    await manage(['policy', '--tenant', 'probe', '--site', 'main', '--self-confirm', 'yes']);
    for (const action of ['packages.test_change', 'operations.read']) {
      await manage(['grant', 'add', '--tenant', 'probe', '--site', 'main', '--principal', 'reader', '--action', action]);
    }
    token = await issue();
    const made = await ask(`${base}/operations`, { status: 201, method: 'POST', body: '{"command":"test-change"}',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'idempotency-key': 'probe' } });
    must(made.good, `submit: got ${made.status}, ${made.by}`);
    operationId = made.json.operationId;
  }

  // Many copies must have read the store before the move, as in a service that is in use.
  async function warm(when = 'before the move') {
    const replies = [];
    await watch(reads(WARM_READS), [read], reply => replies.push(reply));
    out(when + ':');
    table(replies);
    must(replies.some(reply => reply.good), 'the service does not answer before the move');
  }

  // The seeded failure: the store is moved and the publish does not arrive, so the service names the old store. The
  // same reads must report that. Each copy reads the writer row for each request, so each reply is a 503.
  async function seeded() {
    const old = settings.get(current), publish = heldPublish(provider), replies = [];
    let time = 0;
    await manage(['move-store'], { allow: [3], through: publish.send, clock: () => time, sleep: async () => { time += 3000; } });
    must(publish.count(), 'no publish was held back');
    token = await issue();
    await watch(reads(SEED_READS), [read, decision], reply => replies.push(reply));
    out('seeded failure, a service that still names the old store:');
    table(replies);
    must(!replies.some(reply => reply.good) && replies.some(reply => reply.by === old),
      'the seeded failure was not reported');
    out('  it was reported');
  }

  // The end-to-end run cancels one move before the real one, so the service is published one more time.
  async function cancelledMove() {
    await warm('before the cancelled move');
    const store = extra.store ?? hostedStore({ fetchImpl }), stop = stopBeforeRetire(store.open);
    const stopped = await manage(['move-store'], { store: { ...store, open: stop.open } }).then(() => null, error => error);
    must(stopped && stop.count(), 'the move did not stop before the write that retires the old store');
    const printed = await manage(['move-store', '--cancel']);
    must(/^cancelled: the service uses the old store\.$/m.test(printed), 'the move was not cancelled');
    out('one move was stopped and cancelled');
  }

  let unexpected = 0;
  async function round(number) {
    if (cancelFirst) await cancelledMove();
    await warm();
    if (number === 1) await seeded();
    publishedAt = null;
    const printed = await manage(['move-store']);
    const ended = clock(), published = publishedAt;
    must(/^moved: the service uses the new store\./m.test(printed) && published !== null, 'the store was not moved');
    token = await issue();
    const until = clock() + minutes * 60_000, replies = [];
    out(`round ${number}: the command ended ${seconds(ended - published)} after the publish. Now ${minutes} minutes of reads.`);
    let shown = 0;
    await watch(() => clock() < until, [read, decision], reply => {
      replies.push(reply);
      if (reply.good || ++shown > SHOWN) return;
      out(`  ${seconds(reply.started - published)} to ${seconds(reply.ended - published)} after the publish: ` +
        `${reply.method} ${reply.status || 'no reply'} ${reply.kind}, ${reply.by}, ${reply.place}`);
    });
    if (shown > SHOWN) out(`  and ${shown - SHOWN} more lines`);
    out(`round ${number}, all replies:`);
    table(replies);
    must(replies.some(reply => reply.good), 'no reply came from the new settings');
    const old = replies.filter(reply => reply.mark && reply.mark !== current);
    if (old.length) out(`  the last reply of old settings ended ${seconds(Math.max(...old.map(reply => reply.ended)) - published)} after the publish`);
    unexpected += shown;
  }

  // Delete only what the record names, and read each database and the Worker back by its id.
  async function teardown() {
    const last = record();
    if (!last) return !held();
    const databases = databasesOf({ provider, record: last, env, fetchImpl, extra });
    const script = last.steps.script?.id;
    const { kinds } = providerFor({ provider }, env, { ...extra, fetchImpl });
    const there = async () => await databases.there() + (script && await kinds.script.read(script) ? 1 : 0);
    const before = await there();
    await manage(['remove', '--delete-store']);
    const after = await there();
    out(`teardown: ${before} resources were there, ${after} are there now`);
    return after === 0 && (teardownOnly || before === databases.count + (script ? 1 : 0));
  }

  out(`revision ${from}`);
  let counts = true, clean = false;
  try {
    if (!teardownOnly) {
      await setUp();
      for (let number = 1; number <= rounds; number++) await round(number);
    }
  } catch (error) {
    counts = false;
    out('the measurement does not count: ' + redact(error.message, known()));
  }
  try { clean = await teardown(); } catch (error) { out('teardown: ' + redact(error.message, known())); }
  if (!clean) out('teardown is NOT complete. Run again with --teardown and the same --work.');
  if (!teardownOnly) out(`${unexpected} replies were not expected`);
  return !counts || !clean ? 3 : unexpected ? 1 : 0;
}

if (import.meta.main) {
  const options = { teardownOnly: false };
  const names = { '--work': 'work', '--origin': 'origin', '--minutes': 'minutes', '--rounds': 'rounds', '--readers': 'readers' };
  const usage = () => {
    console.error('usage: old-copy-probe.mjs --work DIR [--minutes N] [--rounds N] [--readers N] [--cancel-first] [--origin URL] [--teardown]');
    Deno.exit(2);
  };
  for (let index = 0; index < Deno.args.length; index++) {
    const flag = Deno.args[index];
    if (flag === '--teardown') { options.teardownOnly = true; continue; }
    if (flag === '--cancel-first') { options.cancelFirst = true; continue; }
    const value = Deno.args[++index];
    if (!Object.hasOwn(names, flag) || value === undefined) usage();
    const number = ['--minutes', '--rounds', '--readers'].includes(flag);
    if (number && !/^[1-9][0-9]?$/.test(value)) usage();
    options[names[flag]] = number ? Number(value) : value;
  }
  if (!options.work) usage();
  Deno.exit(await runProbe(options));
}
