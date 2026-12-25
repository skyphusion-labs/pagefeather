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

// pagefeather#4683: a long reason with no error line and no usage text is not cut to its last 2000 characters.
{
  const { machine } = await imp('deploy/provision/site-command.mjs');
  const reason = async (said, code = 3) => {
    const o = [];
    await machine('x', ['--json'], {}, { out: (m) => o.push(m), err: () => {} }, async (cio) => { for (const m of said) cio.err(m); return code; });
    return JSON.parse(o.at(-1)).error.message;
  };
  const line = (i) => `line ${String(i).padStart(4, '0')} ${'x'.repeat(89)}`; // 100 characters
  const many = (n) => Array.from({ length: n }, (_, i) => line(i));
  const small = many(19).join('\n');
  ok('4683 control: a reason under 2000 characters is as it was', await reason(many(19)) === small, String(small.length));
  const middle = many(60).join('\n');
  ok('4683 a reason of 6000 characters is kept whole', await reason(many(60)) === middle, (await reason(many(60))).slice(0, 120));
  const full = `${'a'.repeat(3999)}\n${'b'.repeat(4000)}`;
  ok('4683 a reason of exactly 8000 characters is kept whole', await reason([full]) === full, String(full.length));
  const big = await reason(many(200));
  const rows = big.split('\n');
  const at = rows.findIndex((r) => /^\[\d+ characters left out\]$/.test(r));
  const head = rows.slice(0, at);
  const tail = rows.slice(at + 1);
  const gone = many(200).slice(head.length, 200 - tail.length).join('\n').length;
  ok('4683 a reason over 8000 characters keeps whole lines from its start and from its end, and counts what was left out',
    big.length <= 8000 && big.length > 7600 && head.length > 30 && tail.length > 30
    && head.join('\n') === many(200).slice(0, head.length).join('\n') && tail.join('\n') === many(200).slice(200 - tail.length).join('\n')
    && rows[at] === `[${gone} characters left out]`, `${big.length} ${at} ${rows[at]}`);
  const first = `start ${'y'.repeat(5000)}`;
  const wide = await reason([first, 'z'.repeat(5000), 'the end']);
  ok('4683 a long first line that fits is kept whole, before the lines at the end',
    wide === `${first}\n[5000 characters left out]\nthe end`, `${wide.length} ${wide.slice(-80)}`);
  const one = `start ${'y'.repeat(20000)}`;
  const cut = await reason([one]);
  ok('4683 one line longer than 8000 characters keeps its start and says that it was cut',
    cut === `${one.slice(0, 7900)}\n[the line is cut here: ${one.length - 7900} characters left out]`, `${cut.length} ${cut.slice(-80)}`);
  const ended = await reason(['a', 'b', 'x'.repeat(9000)]);
  ok('4683 a last line that does not fit keeps its end and says how much of it was cut',
    ended === `a\nb\n[the line is cut here: ${9000 - 7797} characters left out]\n${'x'.repeat(7797)}`, `${ended.length} ${ended.slice(0, 120)}`);
  const both = await reason(['f'.repeat(7000), 'mm', 'x'.repeat(9000)]);
  ok('4683 a long first line, a middle line and a long last line: every loss is counted and the result fits',
    both.length <= 8000 && both === `${'f'.repeat(3900)}\n[the line is cut here: 3100 characters left out]\n[2 characters left out]\n[the line is cut here: 5100 characters left out]\n${'x'.repeat(3900)}`, `${both.length}`);
  const wideFirst = await reason(['f'.repeat(9000), 'the end']);
  ok('4683 a first line longer than the bound, then a short last line: both ends are kept',
    wideFirst === `${'f'.repeat(3900)}\n[the line is cut here: 5100 characters left out]\nthe end`, `${wideFirst.length} ${wideFirst.slice(-80)}`);
  // pagefeather#4686: a last line of mixed characters, so that its start and its end differ.
  const marked = `${'x'.repeat(9000)}THE END`;
  const lastKept = await reason(['a', marked]);
  ok('4686 a last line that is cut keeps its end, not its start', lastKept === `a\n[the line is cut here: ${marked.length - 7799} characters left out]\n${marked.slice(-7799)}`, `${lastKept.length} ${lastKept.slice(-40)}`);
  const long1 = await reason(['f'.repeat(3920), 'mm', 'nn', 'x'.repeat(9000)]);
  ok('4686 a first line over half of the room, then short lines: the short lines are counted',
    long1 === `${'f'.repeat(3900)}\n[the line is cut here: 20 characters left out]\n[5 characters left out]\n[the line is cut here: 5100 characters left out]\n${'x'.repeat(3900)}`, `${long1.length} ${long1.slice(3890, 4100)}`);
  const help = `usage: x\n${many(100).join('\n')}`;
  const fromUsage = await reason([help], 2);
  ok('4683 control: a text that starts with its usage and has no later one keeps its first 2000 characters, as before', fromUsage === help.slice(0, 2000), `${fromUsage.length} ${fromUsage.slice(0, 80)}`);
  const usage = await reason([`refused\n${many(100).join('\n')}\nusage: x`], 2);
  ok('4683 control: text before a usage text keeps its last 2000 characters, as before', usage === many(100).join('\n').slice(-2000), usage.slice(0, 80));
  const failed = await reason([...many(100), 'error: no', ...many(5)], 1);
  ok('4683 control: text with a late error line keeps its last 2000 characters, as before', failed === [...many(100), 'error: no', ...many(5)].join('\n').slice(-2000), failed.slice(0, 80));
  const block = await reason([`error: no\n${many(100).join('\n')}`], 2);
  ok('4683 control: an error block over 8000 characters keeps its last 2000, as before', block === `error: no\n${many(100).join('\n')}`.slice(-2000), block.slice(0, 80));
}

rmSync(tmp, { recursive: true, force: true });
done();
