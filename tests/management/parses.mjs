// A mutant that does not parse makes each test red, so its red proves nothing
// about the rule that it removes. Refuse such a mutant before any test runs.
import { spawnSync } from 'node:child_process';

// Return the fault, or null. Nothing of a JavaScript file is executed. A schema
// file holds only SQL, so an empty database can check it.
function fault(file, text) {
  if (file.endsWith('.sql')) {
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    const db = new DatabaseSync(':memory:');
    try { db.exec(text); return null; } catch (error) { return error.message; } finally { db.close(); }
  }
  const { status, signal, stderr, error } = spawnSync(process.execPath, ['--input-type=module', '--check'], { input: text, encoding: 'utf8' });
  if (status === 0) return null;
  return stderr.match(/^\w*Error: .*$/m)?.[0] ?? error?.message ?? 'exit ' + (status ?? signal);
}

const short = names => names.map(name => name.split(' ').pop()).join(' ');

// mutants: [name, file, mutated text]. Print the names that have no full check.
export function refuseUnparsed(mutants) {
  const bad = [], unknown = [], sql = [];
  for (const [name, file, text] of mutants) {
    if (!/\.(?:mjs|sql)$/.test(file)) { unknown.push(name); continue; }
    const found = fault(file, text);
    if (found !== null) bad.push(name + ' does not parse: ' + file + ': ' + found);
    else if (file.endsWith('.mjs') && /\b(?:SELECT|INSERT|UPDATE|DELETE|CREATE|PRAGMA)\b/.test(text)) sql.push(name);
  }
  if (bad.length) throw new Error('Mutants that do not parse: ' + bad.length + '\n' + bad.join('\n'));
  console.log('Parsed ' + (mutants.length - unknown.length) + ' mutants');
  if (unknown.length) console.log('Not checked, unknown file type: ' + short(unknown));
  if (sql.length) console.log('Parsed as JavaScript only, the SQL text in the file is not checked: ' + short(sql));
}
