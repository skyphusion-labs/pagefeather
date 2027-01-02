// node --test runtime/tests/driver-patches.test.mjs  (pagefeather#5277; needs python3 only)
// The runner of the driver patches, on made folders: it keeps the order of the numbers and stops on each bad folder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { patchNames } from './driver-patches.mjs';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
// A made patch adds its name to the file it gets.
const made = (name, head = '') => `${head}\nimport sys\nopen(sys.argv[1], "a").write("${name} ")\n`;

function apply(files, ...args) {
	const dir = mkdtempSync(join(tmpdir(), 'driver-patches-'));
	const out = mkdtempSync(join(tmpdir(), 'driver-engine-'));
	try {
		for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, file), text);
		const engine = join(out, 'engine.php');
		writeFileSync(engine, '');
		const r = spawnSync('python3', ['-I', here('../php/apply-driver-patches.py'), engine, '--dir', dir, ...args], { encoding: 'utf8' });
		return { status: r.status, stderr: r.stderr, ran: readFileSync(engine, 'utf8').trim() };
	} finally {
		rmSync(dir, { recursive: true, force: true });
		rmSync(out, { recursive: true, force: true });
	}
}

const GOOD = {
	'99010-last.py': made('last'),
	'00010-one.py': made('one'),
	'05311-new.py': made('new', '# needs: one'),
	'00020-two.py': made('two', '# after: one'),
	'00030-three.py': made('three', '# after: two'),
};

test('the patches run in the order of the numbers', () => {
	const r = apply(GOOD);
	assert.equal(r.status, 0, r.stderr);
	assert.equal(r.ran, 'one two three new last');
});

test('--without leaves out the patch and each patch that is after it or needs it', () => {
	assert.equal(apply(GOOD, '--without', 'two').ran, 'one new last');
	assert.equal(apply(GOOD, '--without', 'one').ran, 'last');
});

test('a bad folder or a bad name stops before any patch runs', () => {
	for (const [files, args, error] of [
		[{ ...GOOD, '00010-other.py': made('other') }, [], /have one number/],
		[{ ...GOOD, '00040-one.py': made('one') }, [], /have one name/],
		[{ ...GOOD, 'patch-x.py': made('x') }, [], /not of the form/],
		[{ ...GOOD, '00005-early.py': made('early', '# after: one') }, [], /runs before one/],
		[{ ...GOOD, '00040-lost.py': made('lost', '# needs: gone') }, [], /gone, which is not there/],
		[GOOD, ['--without', 'gone'], /there is no such patch/],
		[{}, [], /no patch in/],
	]) {
		const r = apply(files, ...args);
		assert.equal(r.status, 1, String(error));
		assert.match(r.stderr, error);
		assert.equal(r.ran, '', String(error));
	}
});

test('a patch that fails stops the run, and no later patch runs', () => {
	const r = apply({ ...GOOD, '00020-two.py': 'import sys\nsys.exit("the text is not there")\n' });
	assert.equal(r.status, 1);
	assert.match(r.stderr, /two failed with status 1/);
	assert.equal(r.ran, 'one');
});

test('build.sh calls the runner one time, and plan runs last', () => {
	const calls = readFileSync(here('../build.sh'), 'utf8').match(/^python3 -I php\/apply-driver-patches\.py "[^"]*\/class-wp-mysql-on-sqlite\.php"$/gm);
	assert.equal(calls?.length, 1);
	assert.equal(patchNames().at(-1), 'plan');
});
