// The exit-code gaps left after pagefeather#3301 (pagefeather#3307). A table: each case runs in text mode and with --json, and both
// must leave with the same code. 0 done, 1 failed, 2 refused before any write, 3 partly done (pagefeather#3203).
// Offline: every case is refused before a request, or uses a fake fetch. tests/package/mutations-test.mjs turns each check red.
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { harness, imp } from './lib.mjs';

const { ok, done } = harness();
process.env.CF_RETRY_BASE_S = '0';
const shell = await imp('bin/shell.mjs');
const jobs = await imp('deploy/provision/bunny-jobs.mjs');

const work = mkdtempSync(join(tmpdir(), 'pf-exit-gaps-'));
const here = process.cwd();
process.chdir(work); // `site list` for a run-dir edge reads ./.pagefeather
const go = async (argv, env = {}) => {
  const o = [], e = [];
  const realLog = console.log;
  console.log = (...a) => o.push(a.join(' '));
  let code;
  try { code = await shell.run(argv, env, { out: (m) => o.push(m), err: (m) => e.push(m) }); } finally { console.log = realLog; }
  return { code, out: o.join('\n'), err: e.join('\n') };
};

const FAKE = { CLOUDFLARE_API_TOKEN: 'tok_' + 'Q7x'.repeat(14) };
// Missing WfP zone names must fail at argument parsing, even with a token.
{
  const fetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; throw Error('unexpected provider request'); };
  try {
    for (const verb of ['setup', 'teardown']) {
      for (const argv of [['preflight', 'wfp', verb], ['edge', verb, '--edge', 'cloudflare-wfp', '--preflight'],
        ['wfp', verb], ['edge', verb, '--edge', 'cloudflare-wfp']]) {
        const text = await go(argv, FAKE);
        const json = await go([...argv, '--json'], FAKE);
        const body = JSON.parse(json.out);
        const kind = argv.includes('preflight') || argv.includes('--preflight') ? 'usage' : 'refused';
        ok(argv.join(' ') + ' requires a zone before dispatch', text.code === 2 && /--zone-name is required/.test(text.err)
          && json.code === 2 && body.code === 2 && body.error?.kind === kind && /--zone-name is required/.test(body.error.message)
          && calls === 0, json.out.slice(0, 200));
      }
    }
  } finally { globalThis.fetch = fetch; }
}
const ledgerPath = join(work, 'run.json');
writeFileSync(ledgerPath, JSON.stringify({ name: 'pf-edge-0123456789abcdef', origin: 'https://x1.bunny.run', backend: 'sqlite' }));
// Exercise the parser directly. The shell can also refuse an argv before it
// reaches bunny-jobs, so the shell exit code alone cannot prove this catch.
{
  let error;
  try { await jobs.main(['start', '--ledger', ledgerPath, '--bogus'], {}, { out() {} }); }
  catch (e) { error = e; }
  ok('bunny-jobs parser refuses an unknown flag with exit 2 and names the flag',
    error?.exitCode === 2 && typeof error.message === 'string'
      && /unknown option/i.test(error.message) && error.message.includes('--bogus'),
    String(error?.message ?? 'no error'));
}
const badJson = join(work, 'bad.json');
writeFileSync(badJson, '{ not json');

// Azion site refusals identify the missing half before looking for an installer.
const cfFile = join(work, 'cf-fixture');
writeFileSync(cfFile, FAKE.CLOUDFLARE_API_TOKEN, { mode: 0o600 });
for (const [verb, flags, need] of [
  ['update', [], '--azion-token-file and --cloudflare-token-file'],
  ['update', ['--azion-token-file', 'fixture'], '--cloudflare-token-file'],
  ['update', ['--cloudflare-token-file', cfFile], '--azion-token-file'],
  ['rollback', [], '--azion-token-file'],
  ['backup', [], 'exactly one of --out or --archive-dir'],
  ['backup', ['--out', 'file', '--archive-dir', 'dir'], 'exactly one of --out or --archive-dir'],
  ['check', ['--archive-dir', 'dir'], '--backup-max-age-hours with --archive-dir'],
  ['check', ['--backup-max-age-hours', '24'], '--archive-dir with --backup-max-age-hours'],
]) {
  const argv = ['site', verb, 'example', '--edge', 'azion', '--source', join(work, 'missing'), ...flags];
  const text = await go(argv);
  const json = await go([...argv, '--json']);
  const body = JSON.parse(json.out);
  const reason = `site ${verb} --edge azion needs ${need}. Nothing was run.`;
  ok('Azion ' + verb + ' names ' + need, text.code === 2 && text.err === 'error: ' + reason
    && json.code === 2 && body.code === 2 && body.command === 'site ' + verb && body.error?.kind === 'refused'
    && body.error.message === reason && json.err === text.err, json.out.slice(0, 180));
}

// [label, argv, env, expected code, json too?]
const table = [
  ['1 bare pagefeather prints help and is done', [], {}, 0, false],
  ['3 an empty command word is an unknown command', [''], {}, 2, false],
  ['2 bare wfp', ['wfp'], {}, 2, true],
  ['2 bare bunny-jobs', ['bunny-jobs'], {}, 2, true],
  ['2 bare edge', ['edge'], {}, 2, true],
  ['2 bare db', ['db'], {}, 2, true],
  ['2 bare site', ['site'], {}, 2, true],
  ['3 unknown command with --edge', ['frob', '--edge', 'bunny'], {}, 2, true],
  ['3 unknown command', ['frob'], {}, 2, true],
  ['3 unknown wfp command', ['wfp', 'frob'], {}, 2, true],
  ...['bunny', 'azion', 'fastedge', 'wasmer'].map((e) => [`4 site list --bogus --edge ${e}`, ['site', 'list', '--bogus', '--edge', e], {}, 2, true]),
  ['4 site list with a stray word', ['site', 'list', 'extra', '--edge', 'bunny'], {}, 2, true],
  ['4 site list --edge bunny stays 0', ['site', 'list', '--edge', 'bunny'], {}, 0, true],
  ['5 db create planetscale with no --name', ['db', 'create', 'planetscale'], {}, 2, true],
  ['5 db create azure with no server host is a refusal (2), and --json says so, never ok:true (pagefeather#3402)', ['db', 'create', 'azure', '--name', 'x'], {}, 2, true],
  ['5 onboard azure with no server host is a refusal (2) (pagefeather#3402)', ['onboard', 'azure', '--name', 'x'], {}, 2, true],
  ['5 db create azure with a host that is not an Azure MySQL host is a refusal (2)', ['db', 'create', 'azure', '--name', 'x', '--host', 'db.example.com'], {}, 2, true],
  ['5 db create azure past the refusal checks, with an empty environment, throws a plain error (no token, or no admin login in the package, which has no site_db.py): a failure (1), never ok:true under --json', ['db', 'create', 'azure', '--name', 'x', '--host', 'srv1.mysql.database.azure.com', '--placement', 'azure:eastus'], {}, 1, true],
  ['5 db create with no provider', ['db', 'create'], {}, 2, true],
  ['5 db create planetscale with a bad --name', ['db', 'create', 'planetscale', '--name', 'Bad_Name'], {}, 2, true],
  ['6 wfp site list with no SaaS zone', ['wfp', 'site', 'list'], FAKE, 2, true],
  ['6 site list --edge cloudflare-wfp with no SaaS zone', ['site', 'list', '--edge', 'cloudflare-wfp'], FAKE, 2, true],
  ['9 bunny-jobs with an unknown flag', ['bunny-jobs', 'start', '--ledger', ledgerPath, '--bogus'], {}, 2, true],
  ['9 bunny-jobs with an unknown action', ['bunny-jobs', 'frob', '--ledger', ledgerPath], {}, 2, true],
  ['9 bunny-jobs with no --ledger', ['bunny-jobs', 'start'], {}, 2, true],
  ['9 bunny-jobs with a missing ledger file', ['bunny-jobs', 'check', '--ledger', join(work, 'nope.json')], {}, 2, true],
  ['9 bunny-jobs with an unreadable ledger', ['bunny-jobs', 'check', '--ledger', badJson], {}, 2, true],
  ['9 bunny-jobs start with no QSTASH_TOKEN', ['bunny-jobs', 'start', '--ledger', ledgerPath], {}, 2, true],
  ['9 bunny-jobs stop with no QSTASH_TOKEN', ['bunny-jobs', 'stop', '--ledger', ledgerPath], {}, 2, true],
];
const row = ([, argv, , code, json], jsonMode) => ({ argv: jsonMode ? [...argv, '--json'] : argv, code, json });
for (const t of table) {
  for (const jsonMode of t[4] ? [false, true] : [false]) {
    const c = row(t, jsonMode);
    const r = await go(c.argv, t[2]);
    ok(`${t[0]}: exit ${c.code}${jsonMode ? ' with --json' : ''}`, r.code === c.code, `${r.code} err=${r.err.slice(0, 160)} out=${r.out.slice(0, 80)}`);
  }
}
{
  const r = await go(['bare'].slice(1));
  ok('1 bare pagefeather help is on stdout, nothing on stderr', /usage|pagefeather/i.test(r.out) && r.err === '');
  const w = await go(['wfp']);
  ok('2 bare wfp puts the usage on stderr, not stdout', /usage: pagefeather wfp/.test(w.err) && w.out === '', `${w.err.slice(0, 80)} | ${w.out.slice(0, 80)}`);
  const b = await go(['bunny-jobs']);
  ok('2 bare bunny-jobs puts the usage on stderr, not stdout', /usage: pagefeather bunny-jobs/.test(b.err) && b.out === '', `${b.err.slice(0, 80)} | ${b.out.slice(0, 80)}`);
  const s = await go(['site', 'list', '--bogus', '--edge', 'bunny']);
  ok('4 the refusal names the flag', /--bogus/.test(s.err), s.err);
  const z = await go(['wfp', 'site', 'list'], FAKE);
  ok('6 the no-zone refusal points to --zone-name', /--zone-name/.test(z.err), z.err);
  const az = await go(['db', 'create', 'azure', '--name', 'x', '--json']);
  let env = null;
  try { env = JSON.parse(az.out); } catch { /* reported by the next check */ }
  ok('5 db create azure with no host says ok:false, code 2, kind refused (the kind of every exit 2) in the envelope', env && env.ok === false && env.code === 2 && env.error && env.error.kind === 'refused', az.out.slice(0, 200));
  // Which missing input stops it first depends on whether deploy/azure-mysql/site_db.py is in the tree (the package has none); both stops are before any request.
  const pe = await go(['db', 'create', 'azure', '--name', 'x', '--host', 'srv1.mysql.database.azure.com', '--placement', 'azure:eastus', '--json']);
  let penv = null;
  try { penv = JSON.parse(pe.out); } catch { /* reported by the next check */ }
  ok('5 an error with no exit code says ok:false, code 1 in the envelope, never ok:true', penv && penv.ok === false && penv.code === 1 && penv.error && /CLOUDFLARE_API_TOKEN|AZ_MYSQL_ADMIN_USER/.test(penv.error.message), pe.out.slice(0, 200));
  const n = await go(['db', 'create', 'planetscale']);
  ok('5 the no-name refusal still says to set --name', /--name/.test(n.err) && n.out === '', n.err);
}

// 9: the exit code of a bunny-jobs run that stops part way (the schedule calls are faked).
const ledger = { name: 'pf-edge-0123456789abcdef', origin: 'https://x1.bunny.run', backend: 'sqlite' };
const fake = (failOn) => {
  const have = new Map();
  const calls = [];
  const fetcher = async (url, init = {}) => {
    const method = init.method || 'GET';
    const u = new URL(url);
    calls.push(`${method} ${u.pathname}`);
    if (failOn && failOn(method, u.pathname, calls)) return new Response('{}', { status: 500 });
    if (method === 'GET' && u.pathname.startsWith('/v2/schedules/')) {
      const id = u.pathname.slice('/v2/schedules/'.length);
      return have.has(id) ? new Response(JSON.stringify(have.get(id)), { status: 200 }) : new Response('{}', { status: 404 });
    }
    if (method === 'POST') {
      const id = init.headers['Upstash-Schedule-Id'];
      have.set(id, { destination: u.pathname.slice('/v2/schedules/'.length), cron: init.headers['Upstash-Cron'] });
      return new Response('{}', { status: 200 });
    }
    if (method === 'DELETE') { have.delete(u.pathname.slice('/v2/schedules/'.length)); return new Response('{}', { status: 200 }); }
    return new Response('{}', { status: 404 });
  };
  return { fetcher, calls, have };
};
const opts = { token: 't', region: 'us-east-1', snapshot: true };
const codeOf = async (action, failOn, o = opts) => {
  const f = fake(failOn);
  if (action === 'stop' || action === 'check') await jobs.manageBunnyJobs('start', ledger, o, f.fetcher);
  try { await jobs.manageBunnyJobs(action, ledger, o, f.fetcher); return { code: 0, f }; } catch (e) { return { code: e.exitCode ?? 1, e, f }; } // no exit code on an error is exit 1 at the shell
};
{
  const a = await codeOf('start', null);
  ok('9 a start that finishes has no exit code on it', a.code === 0 && a.f.have.size === 2);
  const b = await codeOf('start', (m, p) => m === 'POST' && p.includes('snapshot'));
  ok('9 a start that made the first schedule and failed on the second is exit 3', b.code === 3 && b.f.have.size === 1, `${b.code}`);
  const c = await codeOf('start', (m) => m === 'POST');
  ok('9 a start whose first create was sent and answered 500 is exit 3 (it may exist)', c.code === 3, `${c.code}`);
  const d = await codeOf('start', (m) => m === 'GET');
  ok('9 a start that failed on the first read, before any write, is exit 1', d.code === 1 && !d.f.calls.some((x) => x.startsWith('POST')), `${d.code}`);
  const s = await codeOf('stop', (m) => m === 'DELETE');
  ok('9 a stop whose delete was sent and answered 500 is exit 3 (it may be gone)', s.code === 3, `${s.code}`);
  const k = await codeOf('check', (m, p, calls) => m === 'GET' && calls.length > 6);
  ok('9 a check that cannot read is exit 1, never 3', k.code === 1, `${k.code}`);
  const nt = await codeOf('start', null, { ...opts, token: '' });
  ok('9 a start with no token is refused, exit 2', nt.code === 2, `${nt.code}`);
  const sq = await codeOf('start', null, { ...opts, snapshot: true, ...{} });
  ok('9 control: a sqlite ledger takes --snapshot', sq.code === 0);
  const my = await (async () => { try { await jobs.manageBunnyJobs('start', { ...ledger, backend: 'mysql' }, opts, fake().fetcher); return 0; } catch (e) { return e.exitCode; } })();
  ok('9 a snapshot start on a MySQL ledger is refused, exit 2', my === 2, `${my}`);
  const np = await codeOf('check', null);
  ok('9 a check with no BUNNY_PROBE_TOKEN is refused, exit 2', np.code === 2, `${np.code}`);
}

process.chdir(here);
rmSync(work, { recursive: true, force: true });
done();
