// The edge adapter contract and the one shell parser (pagefeather#3155, design docs/engineering/cli-unification.md 3.5).
//
// Proves: an adapter that misses a required field is refused at load; the six edges load and pass the same check; the shell
// parser refuses before the verb's run (so before any request or spawn); a missing checkout is a refusal; and a spawned
// child's exit code is mapped onto the shell's four (0 done, 1 failed, 2 refused, 3 partly done).
// tests/package/mutations-test.mjs turns each of these red by one edit to deploy/provision/edge-adapter.mjs.
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { imp, harness } from './lib.mjs';

const { ok, done } = harness();
const A = await imp('deploy/provision/edge-adapter.mjs');

// ---------- the contract: a field that is missing is refused at load
const good = () => ({
  edge: 'demo', tier: 'preview', needsCheckout: false, credentials: ['demo'], db: { sqlite: { create: true } },
  usage: 'usage: demo add <dir>',
  verbs: { add: { options: { name: { type: 'string' } }, run: async () => 0 } },
});
const loads = (spec) => { try { A.defineEdge(spec); return null; } catch (e) { return e; } };
ok('a complete adapter loads', loads(good()) === null);
for (const field of ['edge', 'tier', 'needsCheckout', 'credentials', 'db', 'verbs', 'usage']) {
  const spec = good(); delete spec[field];
  const e = loads(spec);
  ok(`an adapter without ${field} is refused`, e instanceof TypeError && e.message.includes('demo') || (field === 'edge' && e instanceof TypeError), String(e));
}
ok('an unknown tier is refused', loads({ ...good(), tier: 'beta' }) instanceof TypeError);
ok('needsCheckout without checkout { script, refusal } is refused', loads({ ...good(), needsCheckout: true }) instanceof TypeError);
ok('needsCheckout with checkout loads', loads({ ...good(), needsCheckout: true, checkout: { script: 'x.py', refusal: 'no' } }) === null);
ok('a verb without run is refused', loads({ ...good(), verbs: { add: { options: {} } } }) instanceof TypeError);
ok('a verb without options is refused (shell parse)', loads({ ...good(), verbs: { add: { run: async () => 0 } } }) instanceof TypeError);
ok('an unknown db engine is refused', loads({ ...good(), db: { oracle: {} } }) instanceof TypeError);
ok('the hand-written parse mode is gone: any parse field is refused (pagefeather#3157)', loads({ ...good(), parse: 'edge' }) instanceof TypeError && loads({ ...good(), parse: 'shell' }) instanceof TypeError);
ok('a positionals pair that is backwards is refused', loads({ ...good(), verbs: { add: { options: {}, positionals: [2, 1], run: async () => 0 } } }) instanceof TypeError);
ok('a positionals [min, max] pair loads', loads({ ...good(), verbs: { add: { options: {}, positionals: [0, 2], run: async () => 0 } } }) === null);
ok('parseFailure that is not a function is refused', loads({ ...good(), parseFailure: 'x' }) instanceof TypeError);
ok('a loaded adapter is frozen', Object.isFrozen(A.defineEdge(good())));

// ---------- the six edges load and carry the same data
const edges = [
  (await imp('deploy/bunny/cli.mjs')).default, (await imp('deploy/azion/cli.mjs')).default,
  (await imp('deploy/fastedge/cli.mjs')).default, (await imp('deploy/wasmer/cli.mjs')).default,
  (await imp('deploy/provision/cloudflare-edges.mjs')).cloudflare, (await imp('deploy/provision/cloudflare-edges.mjs')).cloudflareWfp,
];
ok('six edges are behind the contract', edges.length === 6 && edges.every(Boolean));
ok('their names are distinct', new Set(edges.map((e) => e.edge)).size === 6, edges.map((e) => e.edge).join(','));
ok('every edge declares a tier from the list and a boolean needsCheckout', edges.every((e) => A.TIERS.includes(e.tier) && typeof e.needsCheckout === 'boolean'));
ok('the three installer edges need a checkout; wasmer and the Cloudflare edges do not',
  ['bunny', 'azion', 'fastedge'].every((n) => edges.find((e) => e.edge === n).needsCheckout)
  && ['wasmer', 'cloudflare', 'cloudflare-wfp'].every((n) => !edges.find((e) => e.edge === n).needsCheckout));
ok('every verb of every edge has options and a run (no edge keeps its own parser)', edges.every((e) => Object.values(e.verbs).every((v) => v.options && typeof v.run === 'function')));
ok('every edge that can delete data marks a remove verb deletes or has no data flag (fastedge keeps data)',
  ['bunny', 'azion', 'wasmer'].every((n) => edges.find((e) => e.edge === n).verbs.remove.deletes === true));

// ---------- the shell parser refuses before run
const sink = () => { const out = []; const err = []; return { out: (m) => out.push(m), err: (m) => err.push(m), outL: out, errL: err }; };
let ran = 0;
const demo = A.defineEdge({
  ...good(),
  repeatRefusal: 'one setting each',
  verbs: {
    add: { options: { name: { type: 'string' }, net: { type: 'string', multiple: true } }, run: async (s) => { ran++; return s.options.name === 'x' ? 5 : 0; } },
    pair: { options: {}, positionals: 2, run: async () => { ran++; return 0; } },
  },
});
const refusal = async (argv) => { const before = ran; try { await A.runEdge(demo, argv, {}, sink()); return { thrown: false, ran: ran - before }; } catch (e) { return { thrown: true, code: e.exitCode, message: e.message, ran: ran - before }; } };
let r = await refusal(['bogus', 'dir']);
ok('an unknown verb is refused with the usage text, exit 2, run not called', r.thrown && r.code === 2 && r.message === 'usage: demo add <dir>' && r.ran === 0, JSON.stringify(r));
r = await refusal([]);
ok('no verb is refused, exit 2', r.thrown && r.code === 2 && r.ran === 0);
r = await refusal(['add', 'dir', '--nope']);
ok('an unknown flag is refused, exit 2, run not called', r.thrown && r.code === 2 && r.ran === 0, JSON.stringify(r));
r = await refusal(['add', 'dir', '--name', 'a', '--name', 'b']);
ok('a repeated flag is refused with the edge message, run not called', r.thrown && r.code === 2 && r.message === 'one setting each' && r.ran === 0, JSON.stringify(r));
r = await refusal(['add', 'dir', '--name', '']);
ok('an empty value is refused, run not called', r.thrown && r.code === 2 && r.ran === 0, JSON.stringify(r));
r = await refusal(['add']);
ok('a missing positional is refused with the usage, run not called', r.thrown && r.message === 'usage: demo add <dir>' && r.ran === 0, JSON.stringify(r));
r = await refusal(['add', 'a', 'b']);
ok('an extra positional is refused, run not called', r.thrown && r.ran === 0, JSON.stringify(r));
r = await refusal(['add', '']);
ok('an empty positional is refused, run not called', r.thrown && r.ran === 0, JSON.stringify(r));
r = await refusal(['pair', 'a']);
ok('a verb that takes two positionals refuses one', r.thrown && r.ran === 0, JSON.stringify(r));
r = await refusal(['add', 'dir', '--net', 'a', '--net', 'b']);
ok('a flag declared multiple may repeat', !r.thrown && r.ran === 1, JSON.stringify(r));
r = await refusal(['pair', 'a', 'b']);
ok('a verb with two positionals runs with two', !r.thrown && r.ran === 1, JSON.stringify(r));
const s1 = sink();
const helped = await A.runEdge(demo, ['add', '--help'], {}, s1).catch((e) => `threw: ${e.message}`);
ok('--help prints the usage and runs nothing', helped === 0 && s1.outL.join('') === 'usage: demo add <dir>', String(helped));
const code = await A.runEdge(demo, ['add', 'dir', '--name', 'x'], {}, sink());
ok('the verb run code is the result', code === 5);

// ---------- a [min, max] positional range, and the edge's own refusal for a bad argv (pagefeather#3157)
{
  let ranRange = 0;
  const failures = [];
  const ranged = A.defineEdge({
    ...good(),
    parseFailure: async (verb, args, io) => {
      failures.push([verb, ...args].join(' '));
      if (args.includes('--own-code')) { io.err('printed by the edge'); return 9; }
      if (args.includes('--own-text')) return 'the edge text';
      if (args.includes('--own-throw')) throw Object.assign(new Error('the edge threw'), { exitCode: 4 });
      return undefined;
    },
    verbs: { pick: { options: { x: { type: 'string' } }, positionals: [0, 2], run: async () => { ranRange++; return 0; } } },
  });
  const tryRange = async (argv) => { const io = sink(); try { return { code: await A.runEdge(ranged, argv, {}, io), io }; } catch (e) { return { e, io }; } };
  let q = await tryRange(['pick']);
  ok('a [0, 2] range accepts none', q.code === 0 && ranRange === 1);
  q = await tryRange(['pick', 'a', 'b']);
  ok('a [0, 2] range accepts two', q.code === 0 && ranRange === 2);
  q = await tryRange(['pick', 'a', 'b', 'c']);
  ok('a [0, 2] range refuses three, run not called', q.e?.exitCode === 2 && ranRange === 2, String(q.e));
  q = await tryRange(['pick', '--bogus']);
  ok('parseFailure that returns nothing leaves the shell text, exit 2', q.e?.exitCode === 2 && /bogus/.test(q.e.message), String(q.e));
  q = await tryRange(['pick', '--bogus', '--own-code']);
  ok('parseFailure that returns a number is the exit code, and the run is not called', q.code === 9 && q.io.errL.join() === 'printed by the edge' && ranRange === 2, JSON.stringify([q.code, q.io.errL]));
  q = await tryRange(['pick', '--bogus', '--own-text']);
  ok('parseFailure that returns text is a refusal with that text, exit 2', q.e?.exitCode === 2 && q.e.message === 'the edge text', String(q.e));
  q = await tryRange(['pick', '--bogus', '--own-throw']);
  ok('parseFailure that throws is that error, with its own exit code', q.e?.exitCode === 4 && q.e.message === 'the edge threw', String(q.e));
  q = await tryRange(['nope']);
  ok('an unknown verb also goes to parseFailure', failures.includes('nope'), failures.join('|'));
}

// Golden first lines from the four adapters. Keep the run directory syntax
// of their CLI. The site envelope must also name the requested verb.
const golden = {
  bunny: {
    check: '<run-dir> --bunny-key-file <file> [--qstash-token-file <file>] [--verify-admin] [--backup-max-age-hours <hours>]',
    update: '<run-dir> --bunny-key-file <file> --assets <dir> [--public-assets <dir>]',
    rollback: '<run-dir> --bunny-key-file <file>',
    backup: '<run-dir> --bunny-key-file <file> (--out <file> | --archive-dir <dir>) [--quiesce-script <file>] [--alert-url-file <file>]',
    remove: '<run-dir> --bunny-key-file <file> (--keep-data | --delete-data --confirm <site-in-run.json>) [--source <checkout>] [--qstash-token-file <file>]',
  },
  fastedge: {
    check: '<run-dir> --gcore-token-file <file> [--source <checkout>]',
    update: '<run-dir> --artifact <wasm> --build <id> --gcore-token-file <file> [--source <checkout>]',
    rollback: '<run-dir> --gcore-token-file <file> [--source <checkout>]',
    remove: '<run-dir> --gcore-token-file <file> [--source <checkout>]',
  },
  azion: {
    add: '<run-dir> --source <checkout>',
    update: '<run-dir> --source <checkout>',
    rollback: '<run-dir> --source <checkout> --azion-token-file <file>',
    backup: '<run-dir> --source <checkout> (--out <file> | --archive-dir <dir>)',
    restore: '<new-run-dir> --source <checkout> --wordpress-archive <file>',
  },
  wasmer: { update: '<run-dir> <candidate-dir>' },
};
const { siteMain } = await imp('deploy/provision/site-command.mjs');
const state = mkdtempSync(join(tmpdir(), 'pf-usage-'));
try {
  for (const [name, verbs] of Object.entries(golden)) {
    const adapter = (await imp(`deploy/${name}/cli.mjs`)).default;
    for (const [verb, args] of Object.entries(verbs)) {
      const expected = `usage: pagefeather ${name} ${verb} ${args}`;
      const usage = await A.usageOf(adapter, verb);
      const io = sink();
      const code = await siteMain([verb, 'demo', '--edge', name, '--state', state,
        ...(verb === 'remove' ? ['--keep-data'] : []), '--json'], {}, io);
      const body = JSON.parse(io.outL.join('\n'));
      const message = body.error?.message ?? '';
      ok(`${name} ${verb} refusal matches the verb golden`, usage.split('\n')[0] === expected
        && !usage.includes('\n       pagefeather ') && code === 2 && body.code === 2 && body.command === 'site ' + verb
        && body.error?.kind === 'refused' && message === usage,
        message.split('\n')[0]);
    }
  }
} finally { rmSync(state, { recursive: true, force: true }); }

// ---------- the checkout, once, for every edge
const base = mkdtempSync(join(tmpdir(), 'pf-edge-adapter-'));
try {
  mkdirSync(join(base, 'tools'));
  writeFileSync(join(base, 'tools', 'install.py'), '# installer\n');
  let seen = null;
  const withCheckout = A.defineEdge({ ...good(), needsCheckout: true, checkout: { script: 'tools/install.py', refusal: 'point --source at a checkout' },
    verbs: { add: { options: { source: { type: 'string' } }, run: async (s) => { seen = await s.requireCheckout(); return 0; } } } });
  await A.runEdge(withCheckout, ['add', 'dir', '--source', base], {}, sink());
  ok('requireCheckout returns the root and the installer when it exists', seen && seen.root === base && seen.script === join(base, 'tools', 'install.py'), JSON.stringify(seen));
  let refused = null;
  try { await A.runEdge(withCheckout, ['add', 'dir', '--source', join(base, 'missing')], {}, sink()); } catch (e) { refused = e; }
  ok('requireCheckout refuses a missing installer with the edge text, exit 2', refused && refused.exitCode === 2 && refused.message === 'point --source at a checkout', String(refused));
  refused = null;
  try { await A.runEdge(withCheckout, ['add', 'dir', '--source', join(base, 'tools')], {}, sink()); } catch (e) { refused = e; }
  ok('requireCheckout refuses a checkout whose installer path is not a file', refused && refused.exitCode === 2, String(refused));

  // ---------- exit codes: a table, then a real child for each code
  const table = [[0, 0], [1, 1], [2, 2], [3, 3], [4, 1], [7, 1], [127, 1], [130, 1], [255, 1], [-1, 1], [null, 1], [undefined, 1]];
  for (const [from, want] of table) ok(`mapChildExit(${from}) is ${want}`, A.mapChildExit(from) === want, String(A.mapChildExit(from)));
  ok('EXIT names the four codes', A.EXIT.DONE === 0 && A.EXIT.FAILED === 1 && A.EXIT.REFUSED === 2 && A.EXIT.PARTIAL === 3);
  for (const [from, want] of [[0, 0], [1, 1], [2, 2], [3, 3], [7, 1]]) {
    const io = sink();
    const got = await A.spawnChild(process.execPath, ['-e', `console.log('out'); console.error('err'); process.exit(${from})`], { cwd: base, env: { PATH: process.env.PATH }, io });
    ok(`a spawned child that exits ${from} is ${want}`, got === want, String(got));
    ok(`its lines reach the sink (exit ${from})`, io.outL.includes('out') && io.errL.includes('err'), JSON.stringify([io.outL, io.errL]));
  }
  const killed = await A.spawnChild(process.execPath, ['-e', "process.kill(process.pid, 'SIGKILL')"], { cwd: base, env: { PATH: process.env.PATH }, io: sink() });
  ok('a child killed by a signal is a failure, never 0', killed === 1, String(killed));
  const buf = sink();
  const bufCode = await A.spawnChild(process.execPath, ['-e', "console.log('a'); console.error('b'); process.exit(3)"], { cwd: base, env: { PATH: process.env.PATH }, io: buf, buffered: true });
  ok('a buffered child delivers its text once and maps 3', bufCode === 3 && buf.outL.join() === 'a' && buf.errL.join() === 'b', JSON.stringify([bufCode, buf.outL, buf.errL]));
  let missing = null;
  try { await A.spawnChild(join(base, 'no-such-tool'), [], { cwd: base, env: {}, io: sink(), notFound: 'tool missing' }); } catch (e) { missing = e; }
  ok('a tool that is not found is the edge message', missing && missing.message === 'tool missing', String(missing));
} finally { rmSync(base, { recursive: true, force: true }); }
done();
