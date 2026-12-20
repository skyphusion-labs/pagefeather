// Help and short usage errors for a newcomer (pagefeather#3305, part of pagefeather#3152). In process, through run() in
// bin/shell.mjs. Every case ends before a network call or a spawn: a help text or a usage refusal.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { imp, pkgRoot, harness } from './lib.mjs';

const { ok, done } = harness();
const shell = await imp('bin/shell.mjs');
const grammar = await imp('deploy/provision/grammar.mjs');

const go = async (argv, env = {}) => {
  const o = [], e = [];
  const realLog = console.log;
  console.log = (...a) => o.push(a.join(' '));
  let code;
  try { code = await shell.run(argv, env, { out: (m) => o.push(m), err: (m) => e.push(m) }); } finally { console.log = realLog; }
  return { code, out: o.join('\n'), err: e.join('\n') };
};
const lines = (s) => s.split('\n').filter((l) => l !== '');

// 1 to 4: a bad command word is one line, a hint, and where to look; never the whole help.
{
  const u = await go(['frobnicate']);
  ok('an unknown command exits 2 with at most 3 lines of stderr', u.code === 2 && lines(u.err).length <= 3, u.err);
  ok('an unknown command names the word and points at pagefeather --help', /unknown command "frobnicate"/.test(u.err) && /pagefeather --help/.test(u.err), u.err);
  ok('an unknown command prints no command table', !/commands:/.test(u.err) && !/commands:/.test(u.out), u.err);
  ok('a word that is far from every command gets no suggestion', !/Did you mean/.test(u.err), u.err);
  const s = await go(['sit']);
  ok('a near miss says Did you mean "site"?', /Did you mean "site"\?/.test(s.err) && lines(s.err).length <= 3, s.err);
  const t = await go(['stie']);
  ok('a swap of two letters is one edit', /Did you mean "site"\?/.test(t.err), t.err);
  const w = await go(['wokrer']);
  ok('a swapped-letter near miss is found too', /Did you mean "worker"\?/.test(w.err), w.err);
  const b = await go(['--bogus']);
  ok('an option in the command place says unknown option', b.code === 2 && /unknown option --bogus/.test(b.err) && !/unknown command/.test(b.err) && lines(b.err).length <= 3, b.err);
  const g = await go(['wfp', 'bogus']);
  ok('a bad word under a group is at most 3 lines', g.code === 2 && /unknown wfp command "bogus"/.test(g.err) && lines(g.err).length <= 3 && /pagefeather wfp --help/.test(g.err), g.err);
}

// 5 and 4: site verb errors are short; a flag in the name place is an unknown option, not a name.
{
  const f = await go(['site', 'add', '--bogus', 'x']);
  ok('site add --bogus x says unknown option --bogus', f.code === 2 && /unknown option --bogus/.test(f.err) && !/needs a <site> name/.test(f.err) && lines(f.err).length <= 3, f.err);
  const k = await go(['site', 'add', '--token-file', 'x']);
  ok('a known flag before the name is told to come after it', k.code === 2 && /name first/.test(k.err) && lines(k.err).length <= 3, k.err);
  const n = await go(['site', 'add']);
  ok('site add with no name is at most 3 lines and names its own help', n.code === 2 && /needs a <site> name/.test(n.err) && /pagefeather site add --help/.test(n.err) && lines(n.err).length <= 3, n.err);
  const v = await go(['site', 'sit', 'x']);
  ok('a bad site verb is at most 3 lines and names site --help', v.code === 2 && /not a site command/.test(v.err) && /pagefeather site --help/.test(v.err) && lines(v.err).length <= 3, v.err);
  const sv = await go(['site', 'chek', 'x']);
  ok('a near miss site verb gets Did you mean', /Did you mean "check"\?/.test(sv.err), sv.err);
  const e = await go(['site', 'add', 'x', '--edge']);
  ok('a flag that lacks its value is at most 3 lines', e.code === 2 && /--edge needs a value/.test(e.err) && lines(e.err).length <= 3, e.err);
  const j = await go(['site', 'jobs', 'zap', 'x']);
  ok('a bad jobs word is at most 3 lines', j.code === 2 && /site jobs takes/.test(j.err) && lines(j.err).length <= 3, j.err);
}

// 1 and 2: each site verb has its own help.
{
  const site = await go(['site', '--help']);
  ok('site --help still lists the verbs and exits 0', site.code === 0 && /usage: pagefeather site </.test(site.out));
  ok('site --help no longer promises per-edge help that does not exist', !/site <verb> --edge <edge> --help/.test(site.out), site.out);
  ok('site --help points at each verb help', /pagefeather site <verb> --help/.test(site.out), site.out);
  const seen = new Set();
  for (const verb of grammar.SITE_VERBS) {
    const h = await go(['site', verb, '--help']);
    seen.add(h.out);
    ok(`site ${verb} --help exits 0 and starts with its own synopsis`, h.code === 0 && h.out.startsWith(`usage: pagefeather site ${verb}`), h.out);
    ok(`site ${verb} --help has an example line`, /^example: pagefeather site /m.test(h.out), h.out);
    ok(`site ${verb} --help differs from the general help`, h.out !== site.out);
  }
  ok('no two verbs print the same help', seen.size === grammar.SITE_VERBS.length);
  const add = (await go(['site', 'add', '--help'])).out;
  for (const f of ['--token-file', '--admin-file', '--resume', '--retry-file', '--placement', '--attach', '--create', '--db', '--edge', '--state', '--json']) {
    ok(`site add --help lists ${f}`, add.includes(f), add);
  }
  ok('site add --help says the first install takes about 2 minutes', /2 minutes/.test(add), add);
  const rm = (await go(['site', 'remove', '--help'])).out;
  for (const f of ['--delete-data', '--confirm', '--keep-data', '--report']) ok(`site remove --help lists ${f}`, rm.includes(f), rm);
  ok('site remove --help says there is no undo', /no undo/.test(rm), rm);
  const withEdge = await go(['site', 'add', '--edge', 'cloudflare', '--help']);
  ok('site add --edge cloudflare --help lists only that edge', withEdge.code === 0 && /Available databases:[\s\S]*cloudflare  sqlite[\s\S]*cloudflare  mysql/.test(withEdge.out) && !/  bunny  /.test(withEdge.out), withEdge.out);
  const st = (await go(['site', 'status', '--help'])).out;
  const ck = (await go(['site', 'check', '--help'])).out;
  ok('site status --help says how it differs from check', /read-only/i.test(st) && /site check/.test(st), st);
  ok('site check --help says how it differs from status', /homepage/.test(ck) && /site status/.test(ck), ck);
  // Every flag a verb help lists exists: a shell flag, or a quoted flag of the Cloudflare edge parser.
  const edgeSrc = readFileSync(join(pkgRoot, 'deploy/provision/standalone.mjs'), 'utf8');
  const wfpSrc = readFileSync(join(pkgRoot, 'deploy/provision/cli.mjs'), 'utf8');
  const known = (f) => f === '--help' || grammar.SITE_USAGE.includes(f) || edgeSrc.includes(`'${f}'`) || wfpSrc.includes(`'${f}'`);
  let bad = [];
  for (const verb of grammar.SITE_VERBS) {
    const h = (await go(['site', verb, '--help'])).out;
    for (const f of new Set(h.match(/--[a-z][a-z-]*/g) || [])) if (!known(f)) bad.push(`${verb} ${f}`);
  }
  ok('every flag a site verb help lists is a flag the parser knows', bad.length === 0, bad.join(', '));
}

// 5, 6, 7: the top-level help puts the supported path first and says how to sign in.
{
  const h = await go(['--help']);
  const all = lines(h.out);
  const idx = (re) => all.findIndex((l) => re.test(l));
  ok('the help names how to sign in', /pagefeather auth cloudflare login/.test(h.out) && /CLOUDFLARE_API_TOKEN/.test(h.out), h.out);
  ok('no help line is longer than 100 characters', all.every((l) => l.length <= 100), all.filter((l) => l.length > 100).join(' | '));
  const first = all.find((l) => /^  [a-z]/.test(l));
  ok('site is the first command listed', /^  site\b/.test(first), first);
  ok('db and auth come before every Preview or Research edge', idx(/^  db\b/) !== -1 && idx(/^  auth\b/) !== -1 && idx(/^  db\b/) < idx(/^  azion\b/) && idx(/^  auth\b/) < idx(/^  azion\b/));
  ok('Preview and Research edges sit under their own heading', idx(/Preview and Research/) !== -1 && idx(/Preview and Research/) < idx(/^  azion\b/) && idx(/Preview and Research/) < idx(/^  bunny\b/) && idx(/Preview and Research/) < idx(/^  wasmer\b/) && idx(/Preview and Research/) < idx(/^  fastedge\b/));
  ok('the old spellings sit under their own heading, after the edges', idx(/Old spellings/) > idx(/^  wasmer\b/) && idx(/Old spellings/) < idx(/^  worker\b/) && idx(/Old spellings/) < idx(/^  onboard\b/));
  ok('worker is marked as the old spelling of site', /^  worker .*old spelling of "site"/.test(all[idx(/^  worker\b/)]), all[idx(/^  worker\b/)]);
  ok('onboard is marked as the old spelling of db create and db attach', /^  onboard .*old spelling of "db/.test(all[idx(/^  onboard\b/)]), all[idx(/^  onboard\b/)]);
  ok('each command is listed once', ['site', 'db', 'auth', 'worker', 'onboard', 'azion', 'bunny', 'wasmer', 'fastedge', 'wfp'].every((c) => all.filter((l) => new RegExp(`^  ${c}\\s`).test(l)).length === 1));
  const fake = shell.helpText({ alpha: { about: 'first one' }, beta: { about: 'second one' } });
  ok('a table of other commands is still listed in full', /^  alpha\s+first one/m.test(fake) && /^  beta\s+second one/m.test(fake), fake);
}

const caps = await imp('deploy/provision/capabilities.mjs');
for (const words of [[], ['status'], ['check']]) {
  const help = await go(['site', ...words, '--help']);
  for (const edge of caps.CAPABILITY_EDGES) {
    const verbs = caps.CAPABILITY_VERBS.filter(v => caps.CAPABILITY_DBS.some(db => caps.capabilityFor(edge, db, v).status !== 'no'));
    ok('site ' + words.join(' ') + ' help lists the verbs for ' + edge,
      help.code === 0 && lines(help.out).includes('  ' + edge + '  ' + verbs.join(', ')));
  }
  if (words.length) {
    const result = await go(['site', ...words, 'demo', '--edge', 'cloudflare-wfp', '--json']);
    ok('WfP refuses site ' + words[0], result.code === 2 && JSON.parse(result.out).error.kind === 'unsupported');
  }
}
done();
