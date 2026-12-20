// pagefeather#3291: red control for mutants-static-check.mjs. The check must say OK on the real list, and must go RED (name the mutant)
// when one search string, a second edit, or a target file is changed to something absent.
import { harness } from './lib.mjs';
import { loadMutants, findStale } from './mutants-static-check.mjs';
import { anchorCount, replaceUnique } from './mutation-anchor.mjs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const { ok, done } = harness();
const mutants = await loadMutants();
ok('the mutant list is read (not empty)', mutants.length > 100, `${mutants.length} mutants`);
ok('the real list has no stale search string', findStale(mutants).length === 0, findStale(mutants).join('\n'));

const clone = () => mutants.map((m) => ({ ...m, edits: m.edits.map((e) => [...e]) }));
const multi = mutants.findIndex((m) => m.edits.length > 1);
ok('there is a multi-edit mutant to test against', multi >= 0);

const a = clone(); a[0].edits[0][1] = 'ZZ-absent-search-string-ZZ';
const ra = findStale(a);
ok('a changed search string goes RED and names its mutant', ra.length === 1 && ra[0].includes(a[0].label) && ra[0].startsWith('STALE'), ra.join('\n'));

const b = clone(); b[multi].edits[1][1] = 'ZZ-absent-search-string-ZZ';
const rb = findStale(b);
ok('a changed SECOND edit goes RED', rb.length === 1 && rb[0].includes('edit 2'), rb.join('\n'));

const c = clone(); c[0].edits[0][0] = 'no/such/target-file.mjs';
const rc = findStale(c);
ok('a missing target file goes RED', rc.length === 1 && rc[0].startsWith('MISSING FILE'), rc.join('\n'));

ok('overlapping anchors are ambiguous and cannot be replaced', anchorCount('aaa', 'aa') === 2 &&
  replaceUnique('aaa', 'aa', 'x').text === null);
ok('a missing or empty anchor cannot be replaced', replaceUnique('abc', 'z', 'x').count === 0 &&
  replaceUnique('abc', '', 'x').text === null);
ok('a unique anchor is replaced literally', replaceUnique('abc', 'b', '$&').text === 'a$&c');
const kv = mutants.filter(m => /worker add --kind (wp|a): an existing KV namespace is adopted/.test(m.label));
ok('both KV adoption paths have distinct unique edits', kv.length === 2 &&
  kv[0].edits[0][1] !== kv[1].edits[0][1] && findStale(kv).length === 0);

const duplicate = [{ label: 'duplicate KV anchor', edits: [['deploy/provision/standalone.mjs',
  "refuseAdoption('kv', title, kv.created !== true, retry);", '']] }];
const rd = findStale(duplicate);
ok('an ambiguous search string goes RED and names its mutant', rd.length === 1 &&
  rd[0].startsWith('AMBIGUOUS') && rd[0].includes('duplicate KV anchor'), rd.join('\n'));

const r = spawnSync(process.execPath, [fileURLToPath(new URL('./mutants-static-check.mjs', import.meta.url))], { encoding: 'utf8' });
ok('the command exits 0 on the real tree and prints the count', r.status === 0 && /^mutants=\d+ edits=\d+ stale=0$/m.test(r.stdout), `${r.status} ${r.stdout}${r.stderr}`);
done();
