// Static inspection only. Apply each edit in memory and parse the resulting
// JavaScript or JSON. The report names a mutant of another file type. No package copy, test command or mutated module is executed.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

function parseJavaScript(source) {
  const result = spawnSync(process.execPath, ['--input-type=module', '--check'], {
    input: source, encoding: 'utf8',
  });
  return { ok: result.status === 0, detail: result.stderr || result.error?.message || '' };
}

function parseJson(source) {
  try { JSON.parse(source); return { ok: true }; } catch (error) { return { ok: false, detail: error.message }; }
}

export function checkAnchors(mutants, root, parse = parseJavaScript) {
  const result = { matched: 0, missed: 0, total: 0, loads: 0, failed: 0, unchecked: [], problems: [] };
  const originals = new Map();
  for (const mutant of mutants) {
    const files = new Map();
    let complete = true;
    for (const [file, from, to] of mutant.edits) {
      result.total++;
      if (!originals.has(file)) {
        try { originals.set(file, readFileSync(join(root, file), 'utf8')); }
        catch { originals.set(file, null); }
      }
      const text = files.get(file) ?? originals.get(file);
      if (text === null || typeof from !== 'string' || !from || !text.includes(from)) {
        result.missed++;
        complete = false;
        result.problems.push(`MISSED: ${mutant.label} | ${file}`);
        continue;
      }
      result.matched++;
      files.set(file, text.replace(from, () => to));
    }
    if (!complete) continue;
    for (const [file, source] of files) {
      if (!/\.(?:[cm]?js|json)$/.test(file)) { result.unchecked.push(`${mutant.label} | ${file}`); continue; }
      const checked = file.endsWith('.json') ? parseJson(source) : parse(source);
      if (checked.ok) result.loads++;
      else {
        result.failed++;
        result.problems.push(`PARSE FAILED: ${mutant.label} | ${file} | ${checked.detail.trim().slice(-300)}`);
      }
    }
  }
  return result;
}

export function anchorsPassed(result) {
  return result.total > 0 && result.missed === 0 && result.failed === 0;
}

export function reportAnchors(result) {
  for (const problem of result.problems) console.log(problem);
  for (const name of result.unchecked) console.log(`NOT PARSED, unknown file type: ${name}`);
  console.log(`anchors: matched=${result.matched} missed=${result.missed} total=${result.total}`);
  console.log(`loads: ok=${result.loads} failed=${result.failed}`);
}
