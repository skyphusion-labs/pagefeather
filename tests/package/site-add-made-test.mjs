// pagefeather#4326: the --json envelope of a real `site add` on cloudflare lists, in `made`, each step that can still
// have something left. In process, against tests/package/add-provider.cjs. No network, no account.
import { mkdtempSync, mkdirSync, rmSync, existsSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { imp, harness } from './lib.mjs';

const { ok, done } = harness();
const { createFetch, emptyState, stepOf } = createRequire(import.meta.url)('./add-provider.cjs');
process.env.CF_RETRY_BASE_S = '0';
const { siteMain } = await imp('deploy/provision/site-command.mjs');
const { runCloudflare } = await imp('deploy/provision/cloudflare-edges.mjs');
const { MADE_STEPS } = await imp('deploy/provision/standalone.mjs');
const { withLock } = await imp('deploy/provision/site-state.mjs');

const work = mkdtempSync(join(tmpdir(), 'pf-site-add-made-'));
process.on('exit', () => rmSync(work, { recursive: true, force: true }));
const HD = 'c'.repeat(32);
const env = { CLOUDFLARE_API_TOKEN: 'tok_' + 'Q7x'.repeat(14), CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32), HOME: work };
const clock = { t: 0 };

const sha = async (b) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', b))].map((x) => x.toString(16).padStart(2, '0')).join('');
const { assetContentHash } = await imp('deploy/provision/cf.mjs');
const packBytes = new TextEncoder().encode('pack');
const packs = { buildId: 'b1', opcache: {}, site: null, files: [{ asset: 'oc-1.zip', path: '/_pf/b1/oc-1.zip', size: packBytes.length, sha256: await sha(packBytes), hash: await assetContentHash(packBytes, 'oc-1.zip'), kind: 'opcache', bytes: packBytes }] };
const bundle = async () => ({ mainModule: 'index.js', modules: [{ name: 'index.js', content: 'export default {}' }], packs });

let n = 0;
const fresh = () => { const dir = mkdtempSync(join(work, `c${++n}-`)); return { dir, state: emptyState() }; };
const paths = (c) => ({ retry: join(c.dir, 'retry.json'), token: join(c.dir, 'site.token'), admin: join(c.dir, 'admin.json') });
const addArgs = (c, extra = []) => { const p = paths(c); return ['add', 'blog', '--edge', 'cloudflare', '--state', join(c.dir, 'state'), '--retry-file', p.retry, '--token-file', p.token, '--admin-file', p.admin, ...extra, '--json']; };
const left = (c) => Object.values(paths(c)).filter((p) => existsSync(p));

// Runs `pagefeather site <args>`. fail(url, init) may answer or throw in place of the provider.
async function run(c, args, { extraEnv = {}, io: extraIo = {}, fail, onIo } = {}) {
  const sent = []; let made = null; const out = []; const err = [];
  const provider = createFetch(c.state);
  const previous = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const method = init.method || 'GET';
    if (method !== 'GET') sent.push({ request: `${method} ${url}`, step: stepOf(method, String(url)), made: made ? [...made] : [] });
    const forced = fail && await fail(method, String(url));
    return forced || provider(url, init);
  };
  const load = async () => (argv, e, io) => {
    made = io.made;
    onIo?.(io);
    return runCloudflare(argv, e, { ...io, now: () => clock.t, sleep: async (ms) => { clock.t += ms; }, loadBundle: bundle, ...extraIo });
  };
  try {
    const code = await siteMain(args, { ...env, ...extraEnv }, { out: (m) => out.push(m), err: (m) => err.push(m) }, { load });
    return { code, envelope: JSON.parse(out.at(-1)), sent, err: err.join('\n') };
  } finally { globalThis.fetch = previous; }
}
const list = (r) => JSON.stringify(r.envelope.made);
const same = (r, words) => list(r) === JSON.stringify(words);
const why = (r) => `code ${r.code} made ${list(r)} ${r.err.slice(-600)}`;
const json = (status, code) => new Response(JSON.stringify({ success: false, errors: [{ code, message: 'stand-in' }], result: null }), { status });

ok('MADE_STEPS is the agreed list', JSON.stringify(MADE_STEPS) === JSON.stringify(['probe', 'reservation', 'database', 'bucket', 'kv', 'packs', 'script', 'route', 'install']), JSON.stringify(MADE_STEPS));

// Every request that is not a GET has a word, and the word is in the list BEFORE the request is sent.
const covered = (r) => r.sent.length > 0 && r.sent.every((s) => s.step !== null && s.made.includes(s.step));
const uncovered = (r) => JSON.stringify(r.sent.filter((s) => s.step === null || !s.made.includes(s.step)).map((s) => [s.request, s.step, s.made]));
const success = fresh();
const done1 = await run(success, addArgs(success));
ok('a new sqlite site: exit 0 and every non-GET request is in the step list when it is sent', done1.code === 0 && covered(done1), `${why(done1)} ${uncovered(done1)}`);
ok('a new sqlite site: made names what exists, and not the deleted probe', same(done1, ['reservation', 'bucket', 'packs', 'script', 'route', 'install']) && done1.envelope.schema === 1, why(done1));

const l2 = fresh();
const doneL2 = await run(l2, addArgs(l2), { extraEnv: { OBJECT_CACHE_L2: 'on' } });
ok('OBJECT_CACHE_L2=on: the KV namespace is covered by the word kv', doneL2.code === 0 && covered(doneL2) && doneL2.envelope.made.includes('kv'), `${why(doneL2)} ${uncovered(doneL2)}`);

// The stand-in onboard stands for the PlanetScale and Hyperdrive writes, which pscale and the API make.
const my = fresh(); let atOnboard = null; let ioMade = null;
{
  const p = paths(my);
  const args = ['add', 'blog', '--edge', 'cloudflare', '--state', join(my.dir, 'state'), '--db', 'mysql', '--create', 'planetscale', '--token-file', p.token, '--admin-file', p.admin, '--json'];
  const onboard = async () => { atOnboard = [...(ioMade ?? [])]; return { hyperdrive_id: HD, sql_mode: '', placement: '', ps_org: 'o', ps_database: 'd' }; };
  const r = await run(my, args, { io: { onboard, checkFetch: async () => new Response('', { status: 404 }), checkWaitMs: 0, install: async () => ({ installed: true }), ensureVersions: async () => ({ complete: true }) }, onIo: (io) => { ioMade = io.made; } });
  ok('--db mysql: the word database is in the list before the database is made, and kv is covered', atOnboard?.includes('database') && covered(r) && r.envelope.made.includes('kv'), `${JSON.stringify(atOnboard)} ${why(r)} ${uncovered(r)}`);
}

// Exit 2 with nothing left.
const foreign = fresh(); foreign.state.scripts.blog = { tags: [], bindings: [] };
const refused = await run(foreign, addArgs(foreign));
ok('a name that is taken: exit 2, made [], no non-GET request', refused.code === 2 && same(refused, []) && refused.sent.length === 0, why(refused));
const usage = fresh();
const badFlag = await run(usage, addArgs(usage, ['--no-such-flag']));
ok('a usage error has made []', badFlag.code === 2 && same(badFlag, []), why(badFlag));

// The probe.
const stuck = fresh();
const probeLeft = await run(stuck, addArgs(stuck), { fail: (method, url) => method === 'DELETE' && url.includes('pf-plancheck-') ? json(403, 10000) : null });
ok('a probe that could not be deleted stays in the list (exit 1)', probeLeft.code === 1 && same(probeLeft, ['probe']), why(probeLeft));
const probeName = Object.keys(stuck.state.scripts).find((x) => x.startsWith('pf-plancheck-'));
const nonce = JSON.parse(readFileSync(paths(stuck).retry, 'utf8')).nonce;
ok('with a retry file the probe name holds the nonce of the attempt', probeName === `pf-plancheck-${nonce}`, `${probeName} ${nonce}`);
const again = await run(stuck, addArgs(stuck));
ok('the same command then deletes that probe and finishes', again.code === 0 && !Object.keys(stuck.state.scripts).some((x) => x.startsWith('pf-plancheck-')) && !again.envelope.made.includes('probe'), why(again));
const free = fresh();
const freeRun = await run(free, addArgs(free), { fail: (method, url) => method === 'PUT' && url.includes('pf-plancheck-') ? json(400, 100328) : method === 'POST' && url.endsWith('/workers/workers') ? json(403, 10000) : null });
ok('a probe that Cloudflare refused as Free is not in the list', !freeRun.envelope.made.includes('probe'), why(freeRun));

// A stop in the middle.
const up = fresh();
const upload = await run(up, addArgs(up), { fail: (method, url) => method === 'PUT' && url.endsWith('/workers/scripts/blog') ? json(403, 10000) : null });
ok('a refused upload: not exit 0, and made names reservation, bucket, packs and script', upload.code !== 0 && same(upload, ['reservation', 'bucket', 'packs', 'script']), why(upload));
const resumeRefused = await run(up, addArgs(up, ['--resume']));
ok('--resume of that attempt is refused and still lists what can exist', resumeRefused.code === 2 && ['reservation', 'bucket', 'script'].every((w) => resumeRefused.envelope.made.includes(w)), why(resumeRefused));
const without = await run(up, addArgs(up));
ok('a rerun without --resume is refused and still lists what can exist', without.code === 2 && ['reservation', 'bucket', 'script'].every((w) => without.envelope.made.includes(w)), why(without));

// A retry lock that stayed: the refusal still lists what the records show.
writeFileSync(paths(up).retry + '.lock', '{"pid":999999}\n', { mode: 0o600 });
const lockedRetry = await run(up, addArgs(up));
ok('a held retry lock: exit 2, made lists what the records show, no non-GET request', lockedRetry.code === 2 && lockedRetry.envelope.made.includes('script') && lockedRetry.sent.length === 0, why(lockedRetry));

// A held site lock.
const held = fresh();
const locked = await withLock(join(held.dir, 'state'), 'blog', () => run(held, addArgs(held)));
ok('a held site lock: exit 2, made [], no non-GET request, no secret file', locked.code === 2 && locked.envelope.error.kind === 'locked' && same(locked, []) && locked.sent.length === 0 && left(held).length === 0, `${why(locked)} ${left(held)}`);

// Private files that a new attempt did not make are never taken over.
for (const which of ['admin', 'token']) {
  const c = fresh();
  const file = paths(c)[which];
  const text = which === 'admin' ? '{"user":"admin","password":"an-earlier-password-000","site":"blog"}\n' : 'an-earlier-token-000000000000\n';
  writeFileSync(file, text, { mode: 0o600 });
  const first = await run(c, addArgs(c));
  const second = await run(c, addArgs(c));
  ok(`an existing ${which} file is refused twice, left as it was, with made []`, [first, second].every((r) => r.code === 2 && same(r, []) && r.sent.length === 0) && readFileSync(file, 'utf8') === text && !existsSync(paths(c).retry), `${why(first)} ${why(second)}`);
}

// A rerun takes over the private files of its own attempt, also an empty one from a kill between create and write.
for (const which of ['admin', 'token']) {
  const c = fresh();
  await run(c, addArgs(c), { fail: (method, url) => method === 'POST' && url.endsWith('/workers/workers') ? json(403, 10000) : null });
  writeFileSync(paths(c)[which], '', { mode: 0o600 });
  const r = await run(c, addArgs(c));
  ok(`an empty ${which} file of this attempt is made again and the add finishes`, r.code === 0, why(r));
}

// Only a token of the form this command writes is taken over. Another secret at that path is not uploaded.
const other = fresh();
await run(other, addArgs(other), { fail: (method, url) => method === 'POST' && url.endsWith('/workers/workers') ? json(403, 10000) : null });
const secret = 'tok_' + 'Q7x'.repeat(12);
writeFileSync(paths(other).token, `${secret}\n`, { mode: 0o600 });
const notOurs = await run(other, addArgs(other));
ok('a token file that holds another secret is refused, unchanged, and nothing is uploaded', existsSync(paths(other).retry) && notOurs.code === 2 && readFileSync(paths(other).token, 'utf8') === `${secret}\n` && !notOurs.sent.some((s) => s.step === 'script'), why(notOurs));

// --profile takes another path into the same command. The list reaches the envelope on it too.
const prof = fresh();
{
  const tools = join(prof.dir, 'tools'); mkdirSync(tools);
  writeFileSync(join(tools, 'wrangler'), `#!/bin/sh\necho '${JSON.stringify({ type: 'oauth', token: env.CLOUDFLARE_API_TOKEN })}'\n`, { mode: 0o755 });
  writeFileSync(join(prof.dir, 'index.js'), 'export default {}\n');
  const extraEnv = { CLOUDFLARE_API_TOKEN: '', PATH: `${tools}:/bin:/usr/bin`, BDOSQL_BUNDLE_DIR: prof.dir };
  const r = await run(prof, addArgs(prof, ['--profile', 'work']), { extraEnv });
  ok('--profile: the envelope has the made list of the add', r.code === 0 && same(r, ['reservation', 'bucket', 'script', 'route', 'install']), why(r));
}

// Other commands keep their envelope.
const pre = fresh();
const preflight = await run(pre, ['add', 'blog', '--edge', 'cloudflare', '--state', join(pre.dir, 'state'), '--preflight', '--json']);
ok('the preflight envelope has no made field', !Object.hasOwn(preflight.envelope, 'made'), JSON.stringify(Object.keys(preflight.envelope)));
const removed = await run(pre, ['remove', 'blog', '--edge', 'cloudflare', '--state', join(pre.dir, 'state'), '--keep-data', '--json']);
ok('another verb has no made field', !Object.hasOwn(removed.envelope, 'made'), JSON.stringify(Object.keys(removed.envelope)));
done();
