// Each test entry bundles against this tree and exports what the product entry exports, with the wrapper in place.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const esbuild = createRequire(new URL('../../../deploy/tools/package.json', import.meta.url))('esbuild');
const root = fileURLToPath(new URL('../../..', import.meta.url));
// The engine and the packs are build outputs; packages come from a runtime install. None of them matter here.
const outside = {
	name: 'outside',
	setup(b) {
		b.onResolve({ filter: /.*/ }, (a) => (a.kind !== 'entry-point' && (!a.path.startsWith('.') || /(^|\/)(vendor|build)\//.test(a.path)) ? { path: a.path, external: true } : undefined));
	},
};
const bundle = (entry) => esbuild.build({ entryPoints: [path.join(root, entry)], bundle: true, format: 'esm', write: false, metafile: true, outdir: 'out', plugins: [outside], logLevel: 'silent' });
const exportsOf = (r) => Object.values(r.metafile.outputs)[0].exports.slice().sort();

for (const [approach, main, marks] of [['b', 'index.js', ['gateway', 'object']], ['a', 'index-a-lean.js', ['gateway']]]) {
	test(`entry-${approach}.mjs exports what ${main} exports`, async () => {
		const entry = await bundle(`research/cold-start/entry-${approach}.mjs`);
		assert.deepEqual(exportsOf(entry), exportsOf(await bundle(`runtime/${main}`)));
		for (const name of ['default', 'Pages', 'PhpRuntime']) assert.ok(exportsOf(entry).includes(name), name);
		const used = [...entry.outputFiles[0].text.matchAll(/\bmarked\("(\w+)"/g)].map((m) => m[1]).sort();
		assert.deepEqual(used, marks);
		// The sittings are compared by build, so the mark that the split reads must carry it.
		assert.match(entry.outputFiles[0].text, /build: String\(/);
		// 2a counts alarms from this line, so b-dosql's object must wrap the product's alarm.
		assert.equal((entry.outputFiles[0].text.match(/\balarmed\(\(\) => super\.alarm\(info\)/g) || []).length, approach === 'b' ? 1 : 0);
	});
}
