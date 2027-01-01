// node tests/ci/undef/undef-check-test.mjs (#1995)
// The undefined-name check must go RED on a missed import and stay green on legal code. Each case runs the
// checker on a small text; the last two run the real script on a temp copy of a module with an import removed.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { undefinedNames } from './undef-check.mjs';

let fails = 0;
const check = (name, got, want) => {
	try { assert.deepEqual(got, want); console.log('PASS ' + name); } catch { console.log('FAIL ' + name + ': got ' + JSON.stringify(got) + ', want ' + JSON.stringify(want)); fails++; }
};
const names = (t) => undefinedNames(t, 'f').map((l) => l.replace(/^f:(\d+):\d+ (\S+) .*$/, 'f:$1 $2'));

check('a name declared in the file is fine, even used before its function', names("export const a = f(1);\nfunction f(x) { return x; }\n"), []);
check('an imported name is fine', names("import { g } from './g.mjs';\nexport const a = g();\n"), []);
check('Worker and ES globals are fine', names("export const a = [new Response('x'), fetch, crypto.subtle, btoa('a'), new TextDecoder(), Symbol.dispose, WebAssembly, caches, globalThis];\n"), []);
check('a name used and declared nowhere is red', names("export const a = missing(1);\n"), ['f:1 missing']);
check('a name removed from an import line is red', names("import { g } from './g.mjs';\nexport const a = g() + h();\n"), ['f:2 h']);
check('an implicit global write is red', names("export function f() { leaked = 1; }\n"), ['f:1 leaked']);
check('a name inside a function body is red too', names("export function f() { return nope; }\n"), ['f:1 nope']);
check('a local, a parameter and a catch binding are fine', names("export function f(a) { let b = a; try { b++; } catch (e) { return e; } return b; }\n"), []);

const d = mkdtempSync(join(tmpdir(), 'undef-check-test.'));
try {
	const script = join(fileURLToPath(new URL('.', import.meta.url)), 'undef-check.mjs');
	const run = (file) => { try { execFileSync('node', [script, file], { encoding: 'utf8', stdio: 'pipe' }); return 0; } catch (e) { return e.status; } };
	writeFileSync(join(d, 'ok.mjs'), "import { inflateSync } from 'fflate';\nexport const z = (b) => inflateSync(b);\n");
	writeFileSync(join(d, 'bad.mjs'), "import { other } from 'fflate';\nexport const z = (b) => inflateSync(b);\n");
	check('the script exits 0 on a file with its import', run(join(d, 'ok.mjs')), 0);
	check('the script exits 1 on the same file with the import removed', run(join(d, 'bad.mjs')), 1);
	// #5269: started through a linked folder, the checker still checks. It exited 0 and did nothing before.
	symlinkSync(join(script, '..'), join(d, 'linked'));
	let linked = 0;
	try { execFileSync('node', [join(d, 'linked', 'undef-check.mjs'), join(d, 'bad.mjs')], { stdio: 'pipe' }); } catch (e) { linked = e.status; }
	check('the script started through a linked folder exits 1 on that file too', linked, 1);
} finally { rmSync(d, { recursive: true, force: true }); }
console.log(fails + ' failing case(s)');
process.exit(fails ? 1 : 0);
