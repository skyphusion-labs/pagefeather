// node --test runtime/tests/engine-src.test.mjs (#1994)
// engineSrc() is the one way a test reads the engine source: runtime/index.js, then each
// runtime/index/*.mjs in sorted name order, joined with a newline. The shell and PHP forms give the same bytes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { engineSrc } from './engine-src.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const RUNTIME = join(HERE, '..');

function tree(modules) {
	const d = mkdtempSync(join(tmpdir(), 'engine-src-test.'));
	writeFileSync(join(d, 'index.js'), 'const main = 1;\n');
	if (modules) {
		mkdirSync(join(d, 'index'));
		for (const [name, text] of Object.entries(modules)) writeFileSync(join(d, 'index', name), text);
	}
	return d;
}
const viaShell = (d) => execFileSync('sh', [join(HERE, 'engine-src.sh'), d], { encoding: 'utf8' });
const viaPhp = (d) => execFileSync('php', ['-r', `require ${JSON.stringify(join(HERE, 'engine-src.php'))}; echo engine_src(${JSON.stringify(d)});`], { encoding: 'utf8' });

test('no runtime/index/ folder: the text is index.js, byte for byte (node, shell, PHP)', () => {
	const d = tree(null);
	try {
		const want = readFileSync(join(d, 'index.js'), 'utf8');
		assert.equal(engineSrc(d), want);
		assert.equal(viaShell(d), want);
		assert.equal(viaPhp(d), want);
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test('an empty runtime/index/ folder, or one with no .mjs file in it, is the same', () => {
	for (const mods of [{}, { 'notes.md': 'x\n', 'a.js': 'y\n' }]) {
		const d = tree(mods);
		try {
			const want = readFileSync(join(d, 'index.js'), 'utf8');
			assert.equal(engineSrc(d), want);
			assert.equal(viaShell(d), want);
			assert.equal(viaPhp(d), want);
		} finally { rmSync(d, { recursive: true, force: true }); }
	}
});

test('modules follow index.js in sorted name order, joined with one newline; node, shell and PHP agree', () => {
	// C sorts before a (code-unit order, as LC_ALL=C); a file with no final newline is joined as is.
	const d = tree({ 'b.mjs': 'const b = 2;\n', 'a.mjs': 'const a = 1;', 'C.mjs': 'const C = 0;\n', 'skip.txt': 'no\n' });
	try {
		const want = 'const main = 1;\n' + '\n' + 'const C = 0;\n' + '\n' + 'const a = 1;' + '\n' + 'const b = 2;\n';
		assert.equal(engineSrc(d), want);
		assert.equal(viaShell(d), want);
		assert.equal(viaPhp(d), want);
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test('the real tree: runtime/index.js first, then every runtime/index/*.mjs in order', () => {
	const own = readFileSync(join(RUNTIME, 'index.js'), 'utf8');
	const src = engineSrc();
	assert.ok(src.startsWith(own), 'index.js text comes first');
	const dir = join(RUNTIME, 'index');
	const names = existsSync(dir) ? readdirSync(dir).filter((n) => n.endsWith('.mjs')).sort() : [];
	if (names.length === 0) assert.equal(src, own, 'no modules yet: byte-identical to index.js');
	let at = own.length;
	for (const n of names) {
		const i = src.indexOf(readFileSync(join(dir, n), 'utf8'), at);
		assert.ok(i >= 0, n + ' follows the one before it');
		at = i;
	}
	assert.equal(viaShell(RUNTIME), src, 'the shell form agrees on the real tree');
	assert.equal(viaPhp(RUNTIME), src, 'the PHP form agrees on the real tree');
});
