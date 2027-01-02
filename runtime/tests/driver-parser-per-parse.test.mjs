// node --test runtime/tests/driver-parser-per-parse.test.mjs  (pagefeather#5202; needs the driver checkout build.sh
// fetches). Two copies of the pinned driver: both with the AST cache of build.sh, one also with
// php/driver-patches/00020-parser-per-parse.py. driver-parser-per-parse.php runs a nested query inside the parse of each statement.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { patchFile } from './driver-patches.mjs';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const plugin = here('../build/cache/sqlite-database-integration/packages/plugin-sqlite-database-integration');
const skip = existsSync(plugin) ? false : 'no driver checkout (run build.sh)';
if (skip && process.env.REQUIRE_REAL_DRIVER === '1') throw new Error('not there: ' + plugin);
const engineFile = 'wp-includes/database/sqlite/class-wp-mysql-on-sqlite.php';

let work;
const results = {};
before(() => {
	if (skip) return;
	work = mkdtempSync(join(tmpdir(), 'parser-per-parse-'));
	for (const [name, patches] of [['without', ['ast-cache']], ['patched', ['ast-cache', 'parser-per-parse']]]) {
		const dir = join(work, name);
		mkdirSync(dir);
		assert.equal(spawnSync('cp', ['-RL', plugin + '/.', dir]).status, 0, 'cp -RL'); // as build.sh does
		for (const patch of patches) assert.equal(spawnSync('python3', ['-I', patchFile(patch), join(dir, engineFile)]).status, 0, patch);
		const php = spawnSync('php', [here('driver-parser-per-parse.php'), dir], { encoding: 'utf8' });
		assert.equal(php.status, 0, php.stdout + php.stderr);
		results[name] = JSON.parse(php.stdout);
	}
});
after(() => { if (work) rmSync(work, { recursive: true, force: true }); });

const result = ({ answer, left }) => ({ answer, left });

for (const name of ['delete', 'alter', 'update', 'columnName', 'foundRows', 'set']) {
	test(`a query inside the parse does not change the outer statement: ${name} (#5202)`, { skip }, () => {
		const { alone, nested } = results.patched[name];
		assert.notEqual(alone.answer[0], 'error', alone.answer[1]);
		for (const run of nested) {
			assert.equal(run.ran, true, 'the nested query ran');
			assert.deepEqual(result(run), result(alone));
		}
	});
}

test('the control: without the patch, DELETE, ALTER and UPDATE answer ok and change nothing (#5202)', { skip }, () => {
	for (const name of ['delete', 'alter', 'update']) {
		const { alone, nested } = results.without[name];
		const [early] = nested;
		assert.deepEqual(early.answer, [0, [{ nested: 7 }]], name + ': ok, with the answer of the nested query');
		assert.notDeepEqual(early.left, alone.left, name + ': the change was not made');
	}
});

test('the AST cache keeps the tree of the statement, not of the nested query (#5202)', { skip }, () => {
	const { first, second, hits, left } = results.patched.again;
	assert.deepEqual([first[0], second[0], hits], [1, 1, 1], 'both deleted one row, the second from the cache');
	assert.deepEqual(left, [{ id: 3 }]);
	assert.deepEqual(results.without.again.left, [{ id: 1 }, { id: 2 }, { id: 3 }], 'the control: the wrong tree was used twice');
});
