// #5001: pack-store-e2e.sh needs a remote-pack build. On a plain build it must say so and stop, not start a server and
// fail its pack checks. The script runs here from a copy, beside a stand-in run.sh and port.sh.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

function run(t, index, site = 'export default null;\n') {
	const dir = mkdtempSync(join(tmpdir(), 'pack-store-e2e-build-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	mkdirSync(join(dir, 'tests'));
	mkdirSync(join(dir, 'build'));
	copyFileSync(new URL('./pack-store-e2e.sh', import.meta.url), join(dir, 'tests', 'pack-store-e2e.sh'));
	if (index !== null) writeFileSync(join(dir, 'build', 'opcache-remote-index.js'), index);
	writeFileSync(join(dir, 'build', 'site-remote-index.js'), site);
	writeFileSync(join(dir, 'port.sh'), '');
	writeFileSync(join(dir, 'run.sh'), '#!/bin/sh\necho "run.sh $*" >> ran\nexit 1\n', { mode: 0o755 });
	const r = spawnSync('bash', [join(dir, 'tests', 'pack-store-e2e.sh')], { encoding: 'utf8', timeout: 30_000 });
	return { status: r.status, out: r.stdout + r.stderr };
}

for (const [name, index] of [['a plain build', 'export default null;\n'], ['no build', null]]) {
	test(`#5001 pack-store-e2e.sh stops before the server on ${name}`, (t) => {
		const { status, out } = run(t, index);
		assert.equal(status, 1);
		assert.match(out, /^FAIL: this is not a remote-pack build/m);
		assert.match(out, /opcache-remote\.py build\/opcache\.zip build\/file-trace\.json build\/build-id\.js/);
		assert.doesNotMatch(out, /dev server|copied no pack/);
	});
}

test('#5001 pack-store-e2e.sh goes on to the server on a remote-pack build', (t) => {
	const { out } = run(t, 'export default {"id":"x","packs":[]};\n');
	assert.match(out, /the dev server did not start/);
	assert.doesNotMatch(out, /not a remote-pack build/);
});

test('#5001 pack-store-e2e.sh goes on to the server on a build with site packs only', (t) => {
	const { out } = run(t, 'export default null;\n', 'export default {"id":"x","packs":[]};\n');
	assert.match(out, /the dev server did not start/);
});
