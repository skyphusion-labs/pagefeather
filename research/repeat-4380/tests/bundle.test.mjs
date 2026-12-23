// entry.mjs bundles against an arm: every export of the runtime entry is still there, and LeanMysql is in the
// bundle once, so the observer patches the class the bridge uses. ARM_ROOT names the arm's tree (default: this one).
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(new URL('../../../deploy/tools/package.json', import.meta.url));
const esbuild = require('esbuild');
const root = path.resolve(process.env.ARM_ROOT || fileURLToPath(new URL('../../..', import.meta.url)));

// The engine and the packs are build outputs; packages come from a runtime install. None of them matter here.
const outside = {
	name: 'outside',
	setup(b) {
		b.onResolve({ filter: /.*/ }, (a) => (a.kind !== 'entry-point' && (!a.path.startsWith('.') || /(^|\/)(vendor|build)\//.test(a.path)) ? { path: a.path, external: true } : undefined));
	},
};
const bundle = (entry) => esbuild.build({ entryPoints: [path.join(root, entry)], bundle: true, format: 'esm', write: false, metafile: true, outdir: 'out', plugins: [outside], logLevel: 'silent' });
const exportsOf = (r) => Object.values(r.metafile.outputs)[0].exports.slice().sort();

test('the entry bundles against ' + (process.env.ARM_ROOT ? 'ARM_ROOT' : 'this tree'), async () => {
	const [entry, runtime] = [await bundle('research/repeat-4380/entry.mjs'), await bundle('runtime/index-a-lean.js')];
	assert.deepEqual(exportsOf(entry), exportsOf(runtime));
	for (const name of ['default', 'Pages', 'PhpRuntime']) assert.ok(exportsOf(entry).includes(name), name);
	const text = entry.outputFiles[0].text;
	assert.equal(text.match(/\bclass _?LeanMysql\b/g)?.length, 1);
	assert.match(text, /observe\(\{ \.\.\.index_a_lean_default, \.\.\.gate\(index_a_lean_default\) \}, LeanMysql\)/);
});
