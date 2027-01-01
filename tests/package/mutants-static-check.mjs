// pagefeather#3291: a fast static check of the mutant list in mutations-test.mjs. The mutation suite runs in GitHub CI only, so a stale
// search string (a target file edited, the mutant not) was found only after a full CI run. This reads the list WITHOUT running a mutant
// (mutations-test.mjs exports it when PF_MUTANTS_STATIC=1 is set) and checks that every edit's search string occurs in its target file.
// It exits 1 and names each mutant, file and string that does not match, and each target file that is missing. It does not replace the
// CI mutation gate: a mutant that stays green is still caught only there.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { repoRoot } from './lib.mjs';
import { anchorCount } from './mutation-anchor.mjs';
import { isMain } from '../../deploy/provision/is-main.mjs';

export async function loadMutants() {
  process.env.PF_MUTANTS_STATIC = '1';
  return (await import(pathToFileURL(join(repoRoot, 'tests', 'package', 'mutations-test.mjs')).href)).mutants;
}

// Every edit of every mutant: [file, from, to]. Returns one problem line per missing file or absent search string.
export function findStale(mutants, root = repoRoot) {
  const bad = [];
  for (const m of mutants) {
    m.edits.forEach(([file, from], i) => {
      let text;
      try { text = readFileSync(join(root, file), 'utf8'); } catch { bad.push(`MISSING FILE: ${m.label} | edit ${i + 1} | ${file}`); return; }
      const count = anchorCount(text, from);
      if (count === 0) bad.push(`STALE: ${m.label} | edit ${i + 1} | ${file} | ${JSON.stringify(from).slice(0, 100)}`);
      else if (count !== 1) bad.push(`AMBIGUOUS: ${m.label} | edit ${i + 1} | ${file} | matches=${count}`);
    });
  }
  return bad;
}

if (isMain(import.meta.url)) {
  const mutants = await loadMutants();
  const bad = findStale(mutants);
  for (const b of bad) console.log(b);
  const edits = mutants.reduce((n, m) => n + m.edits.length, 0);
  console.log(`mutants=${mutants.length} edits=${edits} stale=${bad.length}`);
  process.exit(bad.length === 0 && mutants.length > 0 ? 0 : 1);
}
