// pagefeather#3304: with --json, stdout holds ONE envelope on every command and verb, ok is (code === 0), the process exit equals
// code, and a failure carries its reason in error.message. The real bin runs in a child process with an empty environment (no
// credential), so every case ends in a refusal before it reaches a network. Offline: this proves the decision path of the
// envelope, tests/package/mutations-test.mjs turns each check red. `worker preview` prints its own report (documented in its usage)
// and is the one verb that is not enveloped; it is checked on its own below.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { harness, imp, pkgRoot } from './lib.mjs';

const { ok, done } = harness();
const tmp = mkdtempSync(join(tmpdir(), 'pf-json-'));
const bin = join(pkgRoot, 'bin', 'pagefeather.mjs');
// Four children at a time: each one only starts node and refuses.
const run = (argv) => new Promise((resolve) => {
  const c = spawn(process.execPath, [bin, ...argv], { cwd: tmp, env: { PATH: argv[0] === 'auth' && argv[1] === 'azure' ? tmp : process.env.PATH, HOME: tmp }, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 });
  let stdout = ''; let stderr = '';
  c.stdout.on('data', (d) => { stdout += d; }); c.stderr.on('data', (d) => { stderr += d; });
  c.on('close', (status) => resolve({ status, stdout, stderr }));
});
const pool = async (items, fn, width = 4) => { const out = new Array(items.length); let next = 0; await Promise.all(Array.from({ length: width }, async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i]); } })); return out; };

const WFP = ['wfp'];
const cases = [
  ['site', 'add', 'x'], ['site', 'list'], ['site', 'status', 'x'], ['site', 'check', 'x'], ['site', 'update', 'x'], ['site', 'rollback', 'x'],
  ['site', 'backup', 'x'], ['site', 'restore', 'x'], ['site', 'remove', 'x'], ['site', 'jobs', 'start', 'x'], ['site', 'hostname', 'x'],
  ['site', 'add', 'x', '--edge', 'cloudflare'], ['site', 'list', '--edge', 'cloudflare'], ['site', 'list', '--edge', 'cloudflare-wfp'],
  ['site', 'list', '--edge', 'bunny'],
  ['db', 'create', 'planetscale', '--name', 'x'], ['db', 'create', 'azure', '--name', 'x'], ['db', 'attach', 'external', '--name', 'x'],
  ['db', 'attach', 'aws', '--name', 'x'], ['db', 'attach', 'gcp', '--name', 'x'], ['db'],
  ['edge', 'setup', '--edge', 'cloudflare-wfp'], ['edge', 'teardown', '--edge', 'cloudflare-wfp'], ['edge', 'setup', '--edge', 'azion'], ['edge'],
  ['auth'], ['auth', 'cloudflare', 'status'], ['auth', 'cloudflare', 'login'], ['auth', 'azure', 'status'],
  ['onboard', 'azure', '--name', 'x'], ['onboard', 'external', '--name', 'x'], ['onboard', 'planetscale', '--name', 'x'], ['onboard'],
  [...WFP, 'site', 'list'], [...WFP, 'site', 'add', 'x'], [...WFP, 'site', 'remove', 'x'], [...WFP, 'setup'], [...WFP, 'teardown'],
  ['worker', 'add', 'x'], ['worker', 'list'], ['worker', 'status', 'x'], ['worker', 'update', 'x'], ['worker', 'remove', 'x'], ['worker', 'doctor'],
  ['worker', 'preview', 'add', 'x'], ['worker', 'preview', 'remove', 'x'], ['worker', 'preview'], ['worker', 'doctor', 'x'], ['worker', 'backup', 'x'], ['worker', 'restore', 'x'], ['worker', 'rollback', 'x'], ['worker', 'remove-status', 'x'],
  ['preflight', 'worker', 'list'], ['preflight', 'worker', 'add', 'x'], ['preflight', 'wfp', 'site', 'list'], ['preflight'],
  ['azion', 'add'], ['bunny', 'add'], ['fastedge', 'add'], ['wasmer', 'add'], ['bunny-jobs', 'check'], ['azion'], ['bunny'],
  ['nothere'], [],
];

const results = await pool(cases, (argv) => run([...argv, '--json']));
for (const [n, argv] of cases.entries()) {
  const label = `pagefeather ${argv.join(' ')} --json`;
  const r = results[n];
  let j = null;
  try { j = JSON.parse(r.stdout); } catch { /* reported below */ }
  const oneObject = j !== null && typeof j === 'object' && !Array.isArray(j) && r.stdout.trim().split('\n').length === 1;
  ok(`${label}: stdout is ONE JSON object`, oneObject, `exit ${r.status} stdout ${JSON.stringify(r.stdout.slice(0, 200))} stderr ${JSON.stringify(r.stderr.slice(0, 200))}`);
  if (!oneObject) continue;
  ok(`${label}: schema 1, ok is (code === 0), the process exit equals code`, j.schema === 1 && j.ok === (j.code === 0) && r.status === j.code, `exit ${r.status} ${r.stdout.slice(0, 300)}`);
  if (j.code === 0) ok(`${label}: success carries no error`, j.error === null, r.stdout.slice(0, 300));
  else ok(`${label}: a failure carries a reason in error.message, not a placeholder`, typeof j.error?.message === 'string' && j.error.message.trim() !== '' && !/the command ended with exit code|the reason is on stderr/.test(j.error.message), r.stdout.slice(0, 300));
}

// The four cases the issue names, each by itself.
{
  const noCode = await run(['db', 'create', 'planetscale', '--name', 'x', '--json']);
  const j = JSON.parse(noCode.stdout);
  ok('3304 1: a thrown error with no exit code is ok:false, code 1, exit 1, not ok:true with an error', j.ok === false && j.code === 1 && noCode.status === 1 && j.error.message.includes('CLOUDFLARE_API_TOKEN'), noCode.stdout);
  const add = await run(['site', 'add', 'x', '--json']);
  const a = JSON.parse(add.stdout);
  ok('3304 2: site add with no token puts the reason in error.message (scrubbed)', a.code === 2 && /no Cloudflare credential/.test(a.error.message), add.stdout);
  for (const argv of [['worker', 'list'], ['worker', 'status', 'x']]) {
    const w = await run([...argv, '--json']);
    const p = JSON.parse(w.stdout);
    ok(`3304 3: pagefeather ${argv.join(' ')} --json is an envelope, not usage text`, p.schema === 1 && p.command === argv.slice(0, 2).join(" ") && !/is not understood/.test(p.error?.message ?? '') && !/usage:/.test(w.stdout), w.stdout.slice(0, 300));
  }
  const pre = await run(['preflight', 'worker', 'list', '--json']);
  ok('3304 3: preflight worker list --json names its command', JSON.parse(pre.stdout).command === 'preflight worker list', pre.stdout.slice(0, 300));
  ok('3304 3: a failed preflight puts its state line in error.message', /preflight worker list: missing-credential\. The report is above/.test(JSON.parse(pre.stdout).error?.message ?? ''), pre.stdout.slice(0, 300));
}

// 4: the help says --json belongs to each command.
{
  const shell = await imp('bin/shell.mjs');
  ok('3304 4: the help says --json is per command, not global', /--json.*(per command|each command)/.test(shell.helpText()));
}

// The wrapper takes --json off the argv of a wrapped command (a command that does not know the flag would refuse it), and only
// before a bare `--`. The fake records the argv it receives; the real commands tolerate the flag, so only a fake can see this.
{
  const shell = await imp('bin/shell.mjs');
  const seen = [];
  const worker = { about: 'w', usage: async () => '', run: async (a) => { seen.push(a); return 0; } };
  const go = (argv) => shell.run(argv, { HOME: tmp }, { out: () => {}, err: () => {}, subcommands: { worker } });
  await go(['worker', 'status', 'x', '--json']);
  ok('3304 5: --json is taken off the argv of a wrapped command', seen[0] && !seen[0].includes('--json') && seen[0].join(' ') === 'status x', JSON.stringify(seen[0]));
  await go(['worker', 'status', 'x', '--json', '--', '--json']);
  ok('3304 5: a --json after a bare -- stays on the argv', seen[1] && seen[1].join(' ') === 'status x -- --json', JSON.stringify(seen[1]));
}

// worker preview is enveloped too: its report is result.report, ok and code follow the exit. The fake `worker` prints the report only
// when --json is still on its argv (as the real preview does), so this proves the flag reaches preview and the report lands in result.
{
  const shell = await imp('bin/shell.mjs');
  const worker = { about: 'w', usage: async () => '', run: async (a, e, io) => { if (a.includes('--json')) io.out(JSON.stringify({ plan: 'delete blog', writes: 'none' }, null, 2)); return 0; } };
  const o = [];
  const code = await shell.run(['worker', 'preview', 'remove', 'blog', '--json'], { HOME: tmp }, { out: (m) => o.push(m), err: () => {}, subcommands: { worker } });
  let j = null; try { j = JSON.parse(o.join('\n')); } catch { /* reported below */ }
  ok('3304 worker preview --json: ONE envelope, ok:true, code 0, the report in result.report', code === 0 && o.length === 1 && j?.schema === 1 && j.ok === true && j.code === 0 && j.command === 'worker preview' && j.result?.report?.plan === 'delete blog' && j.result.output.length === 0, o.join('|').slice(0, 300));
}

rmSync(tmp, { recursive: true, force: true });
done();
