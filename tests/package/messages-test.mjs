// pagefeather#3306: what a newcomer reads when a command refuses, waits or prints help. Each case names the message, not only the exit.
// Offline: a fake io, no network. The golden record has its own grep (cli-golden-test.mjs) for issue numbers, sprint names and repo paths.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { harness, imp } from './lib.mjs';

const { ok, done } = harness();
try { await import('./restore-collision-cases.mjs'); ok('site restore collision names the requested verb', true); }
catch (e) { ok('site restore collision names the requested verb', false, e.message); }

const tmp = mkdtempSync(join(tmpdir(), 'pf-msgs-'));
const shell = await imp('bin/shell.mjs');
const standalone = await imp('deploy/provision/standalone.mjs');
const cf = await imp('deploy/provision/cf.mjs');
const run = async (argv, env = { HOME: tmp }) => {
  const out = []; const err = [];
  const code = await shell.run(argv, env, { out: (m) => out.push(String(m)), err: (m) => err.push(String(m)) });
  return { code, out: out.join('\n'), err: err.join('\n') };
};

// 1 and 3: a missing credential says what to do, with the real permission list, in the one error style.
{
  const r = await run(['site', 'add', 'my-blog']);
  const line = r.err.split('\n').find((l) => /no Cloudflare credential/.test(l)) ?? '';
  ok('3306 1: a missing token refuses with the error: prefix and exit 2', r.code === 2 && line.startsWith('error: no Cloudflare credential.'), r.err);
  ok('3306 1: it offers auth cloudflare login and CLOUDFLARE_API_TOKEN', line.includes('pagefeather auth cloudflare login') && line.includes('CLOUDFLARE_API_TOKEN'), line);
  ok('3306 1: it names the token permissions, including the delete-data reads', ['Workers Scripts Edit', 'Workers R2 Storage Edit', 'Workers KV Storage Edit', 'Pages Read'].every((p) => line.includes(p)), line);
  ok('3306 1: it says CLOUDFLARE_ACCOUNT_ID may be needed', line.includes('CLOUDFLARE_ACCOUNT_ID'), line);
  ok('3306 1: the text is one shared constant', cf.NO_CREDENTIAL.includes('Pages Read'));
}

// 2: --site-token-out is the output flag; --token-file still works, with a note; a path that exists is refused before a request.
{
  const a = standalone.parseArgs(['add', 'my-blog', '--site-token-out', join(tmp, 'new.token')]);
  ok('3306 2: --site-token-out names the file for the new site token', a.tokenFile === join(tmp, 'new.token') && !a.tokenFileOldName, JSON.stringify(a.tokenFile));
  const b = standalone.parseArgs(['add', 'my-blog', '--token-file', join(tmp, 'old.token')]);
  ok('3306 2: --token-file is an alias and is marked as the old name', b.tokenFile === join(tmp, 'old.token') && b.tokenFileOldName === true);
  let both = '';
  try { standalone.parseArgs(['add', 'my-blog', '--token-file', 'a', '--site-token-out', 'b']); } catch (e) { both = e.message; }
  ok('3306 2: giving both is refused', /once/.test(both), both);
  let restore = {}; let restoreErr = '';
  try { restore = standalone.parseArgs(['restore', 'copy', '--from', 'dir', '--keep-source', '--site-token-out', join(tmp, 'r.token')]); } catch (e) { restoreErr = e.message; }
  ok('3306 2: restore takes --site-token-out too', restore.tokenFile === join(tmp, 'r.token'), restoreErr);
  const exists = join(tmp, 'cloudflare.token');
  writeFileSync(exists, 'not-read\n', { mode: 0o600 });
  const add = ['site', 'add', 'my-blog', '--state', tmp, '--token-file', exists];
  for (const format of [[], ['--json']]) {
    const result = await run([...add, ...format]);
    const message = format.length ? JSON.parse(result.out).error.message : result.err;
    ok(`3760: documented site add flag reaches the file guard without a worker warning (${format[0] ?? 'text'})`,
      result.code === 2 && message.includes('already exists') && !/old name|token-file is now/.test(message + result.err), message);
  }
  const duplicate = await run([...add, '--site-token-out', join(tmp, 'another.token')]);
  ok('3760: both site add spellings still conflict', duplicate.code === 2 && /give the new site token file once/.test(duplicate.err), duplicate.err);
  const { cloudflare, cloudflareWfp } = await imp('deploy/provision/cloudflare-edges.mjs');
  for (const verb of ['add', 'restore']) {
    const extra = verb === 'restore' ? ['--from', tmp, '--keep-source'] : [];
    const result = await run(['site', verb, 'my-blog', '--edge', 'cloudflare', '--state', tmp,
      ...extra, '--site-token-out', exists]);
    ok(`3705: site ${verb} reaches the new-file guard`, result.code === 2 && /already exists/.test(result.err), result.err);
    ok(`3705: standalone ${verb} declares the output path`, cloudflare.verbs[verb].options['site-token-out']?.type === 'string');
  }
  ok('3705: backup and WfP keep their own token-file semantics',
    [cloudflare.verbs.backup, cloudflareWfp.verbs.site].every(v => v.options['token-file'] && !v.options['site-token-out']));
  const err = []; let fetched = 0;
  const code = await standalone.main(['add', 'my-blog', '--token-file', exists], { CLOUDFLARE_API_TOKEN: 'x'.repeat(40) }, { out: () => {}, err: (m) => err.push(m), fetchImpl: async () => { fetched++; throw new Error('no network'); } });
  const text = err.join('\n');
  ok('3306 2: a token file path that exists is refused before any request, naming --cloudflare-token-file', code === 2 && fetched === 0 && /already exists/.test(text) && text.includes('--cloudflare-token-file'), `${code} ${fetched} ${text}`);
  ok('3306 2: the old name prints a note', /note: --token-file is now --site-token-out/.test(text), text);
  ok('3306 2: the usage names the new flag for add and restore', standalone.USAGE.split('\n').filter((l) => /worker (add --kind|restore)/.test(l)).every((l) => l.includes('--site-token-out') && !l.includes('--token-file')));
}

// 3: refusals from the core and from edge setup both start with error:.
{
  const r = await run(['site', 'remove', 'x']);
  ok('3306 3: a core refusal starts with error:', r.err.split('\n').some((l) => l.startsWith('error: ')), r.err);
}

// 4: the message names the command the user typed.
{
  const r = await run(['site', 'remove', 'x', '--delete-data']);
  ok('3306 4: site remove --delete-data says site remove, not worker remove', /site remove x: /.test(r.err) && !/worker remove/.test(r.err), r.err);
  const s = await run(['site', 'status']);
  ok('3306 4: no refusal under site mentions pagefeather worker', !/pagefeather worker/.test(s.err), s.err);
}

// 5: the no-flag note says what to pass and leaks no issue number.
{
  const { NO_FLAG_NOTE } = await imp('deploy/provision/remove-rule.mjs');
  ok('3306 5: the note starts with note:, names both flags, has no issue number', NO_FLAG_NOTE.startsWith('note: ') && NO_FLAG_NOTE.includes('--keep-data') && NO_FLAG_NOTE.includes('--delete-data --confirm') && !/#\d/.test(NO_FLAG_NOTE), NO_FLAG_NOTE);
  ok('3306 5: the note does not say "keeps data" and "is refused" in one breath', !/keeps data/.test(NO_FLAG_NOTE));
}

// 6: a missing name says it needs a name.
{
  const r = await run(['worker', 'status']);
  ok('3306 6: worker status with no name says it needs a <name>, with the error: prefix', /^error: this command needs a <name>/m.test(r.err) && !/""/.test(r.err), r.err);
  const t = await run(['worker', 'add']);
  ok('3306 6: worker add with no name says it needs a <name>', /needs a <name>/.test(t.err) && !/""/.test(t.err), t.err);
}

// 7: a long wait prints progress about every 15 s; the install try line says a 404 is normal.
{
  const slept = []; const lines = [];
  await standalone.sleepWithProgress({ sleep: async (ms) => { slept.push(ms); } }, 40000, (m) => lines.push(m));
  ok('3306 7: a 40 s wait sleeps 15, 15, 10 and prints two progress lines', slept.join(',') === '15000,15000,10000' && lines.length === 2 && /25 s left/.test(lines[0]) && /10 s left/.test(lines[1]), `${slept} ${lines}`);
  const ops = await imp('deploy/provision/ops.mjs');
  const log = [];
  try {
    await ops.installWordPress({ hostname: 'x.example.com', spikeToken: 't', adminPassword: 'a'.repeat(16), fetchImpl: async () => new Response('missing', { status: 404 }), budgetMs: 1, log: (m) => log.push(m), clock: { now: () => 0, sleep: async () => {} } });
  } catch { /* the install gives up; the log line is what is read */ }
  ok('3306 7: a 404 try line says it is normal while a site starts', log.length > 0 && /normal while a new site starts/.test(log[0]) && !/no-site answer/.test(log[0]), log.join('|'));
}

// 9: preflight with a bad credential prints a sentence on stderr, and the JSON on stdout is unchanged.
{
  const pre = await imp('deploy/provision/preflight-command.mjs');
  const out = []; const err = [];
  const code = await pre.main(['worker', 'list'], {}, { out: (m) => out.push(m), err: (m) => err.push(m) });
  ok('3306 9: no token prints the credential sentence and keeps the JSON state', code === 2 && JSON.parse(out[0]).state === 'missing-credential' && err.join('\n').includes('no Cloudflare credential'), err.join('|'));
  const out2 = []; const err2 = [];
  await pre.main(['worker', 'list'], { CLOUDFLARE_API_TOKEN: 'bad token' }, { out: (m) => out2.push(m), err: (m) => err2.push(m) });
  ok('3306 9: a malformed token prints the BAD_TOKEN_SHAPE sentence', JSON.parse(out2[0]).state === 'malformed-credential' && err2.join('\n').includes(cf.BAD_TOKEN_SHAPE), err2.join('|'));
}

// 10: no internal text in help or refusals.
{
  const h = await run(['edge', 'setup', '--help']);
  const w = await run(['site', 'list', '--edge', 'cloudflare-wfp'], { HOME: tmp, CLOUDFLARE_API_TOKEN: 'x'.repeat(40) });
  const su = await run(['edge', 'setup', '--edge', 'cloudflare-wfp']); // the usage text of setup.mjs
  ok('3306 10: edge setup help has no run note', !/np\d{4}|run \d+ on \d/.test(h.out + h.err), h.out);
  ok('3306 10: the setup usage shows the lag bounds and no run note', /measured upper bounds of the lag/.test(su.out + su.err) && !/np\d{4}|run \d+ on \d/.test(su.out + su.err), su.out + su.err);
  ok('3306 10: a no-zone refusal names no repo script', !/deploy\/|docs\/guide/.test(w.err), w.err);
}

rmSync(tmp, { recursive: true, force: true });
done();
