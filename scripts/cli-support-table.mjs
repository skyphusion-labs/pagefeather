// Generate or check the CLI section of the support guide.
import { readFileSync, writeFileSync } from 'node:fs';
import { supportTable } from '../deploy/provision/capabilities.mjs';

const file = new URL('../docs/guide/support-matrix.md', import.meta.url);
const start = '<!-- cli-capabilities:start -->';
const end = '<!-- cli-capabilities:end -->';
const text = readFileSync(file, 'utf8');
const a = text.indexOf(start);
const b = text.indexOf(end);
if (a < 0 || b <= a || text.indexOf(start, a + start.length) !== -1 || text.indexOf(end, b + end.length) !== -1) {
  throw new Error('Missing or repeated CLI capability markers');
}
const expected = text.slice(0, a + start.length) + '\n' + supportTable() + '\n' + text.slice(b);
if (process.argv.includes('--write')) writeFileSync(file, expected);
else if (text !== expected) {
  console.error('CLI support table differs. Run node scripts/cli-support-table.mjs --write');
  process.exitCode = 1;
} else console.log('CLI support table matches');
