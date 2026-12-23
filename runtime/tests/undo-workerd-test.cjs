// #4338, #4339, #4343, #4344. Run after npm ci --prefix deploy/tools.
// Use the same workerd that ships with the pinned Wrangler, offline.
const { createRequire } = require('node:module');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const tools = createRequire(join(__dirname, '../../deploy/tools/package.json'));
const { Miniflare } = tools('miniflare');
const { buildSync } = tools('esbuild');

const cases = [];
for (const op of ['update', 'delete']) {
	for (const value of ['small', 'plain150k', 'nul150k', 'plain1m', 'nul1m', 'invalid', 'invalidNul', 'wide47', 'wide48', 'wide97', 'wide98', 'wide99', 'wide100']) {
		for (const path of ['restart', 'rollback', 'savepoint']) cases.push([value, op, path]);
	}
	for (const value of ['upgradeSmall', 'upgradeBlocked', 'nearLimit']) cases.push([value, op, 'restart']);
}
cases.push(['upgradeEmpty', 'delete', 'restart']);
cases.push(['grow', 'update', 'restart']);
for (const path of ['restart', 'rollback', 'savepoint']) cases.push(['wide100', 'move', path]);

async function main() {
	const script = buildSync({
		entryPoints: [join(__dirname, 'fixtures/undo-workerd.mjs')],
		bundle: true, write: false, external: ['cloudflare:*'], platform: 'neutral', format: 'esm',
	}).outputFiles[0].text;
	const dir = mkdtempSync(join(tmpdir(), 'pf-undo-workerd-'));
	const failures = new Set();
	try {
		// Discard the whole workerd process between the interrupted write and
		// recovery. Only the SQLite files survive. One fresh object per case.
		for (const phase of ['write', 'recover']) {
			const mf = new Miniflare({
				cf: false, host: '127.0.0.1', port: 0, compatibilityDate: '2026-07-01',
				durableObjectsPersist: dir, durableObjects: { DB: { className: 'Trial', useSQLite: true } },
				outboundService: () => new Response(null, { status: 403 }), modules: true, script,
			});
			try {
				for (const scenario of cases) {
					const key = scenario.join('/');
					if (failures.has(key) || (phase === 'recover' && scenario[2] !== 'restart')) continue;
					const response = await mf.dispatchFetch('https://test.invalid/' + phase + '/' + key);
					const result = await response.text();
					if (response.status !== 200 || result !== 'ok') {
						failures.add(key);
						console.error('FAIL', key, phase, /^[a-z -]{1,80}$/.test(result) ? result : 'worker error');
					}
				}
			} finally {
				await mf.dispose();
			}
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	console.log('workerd undo checks passed', cases.length - failures.size, 'of', cases.length);
	if (failures.size) process.exitCode = 1;
}
main().catch(() => {
	console.error('Cannot run the workerd undo checks');
	process.exitCode = 1;
});
