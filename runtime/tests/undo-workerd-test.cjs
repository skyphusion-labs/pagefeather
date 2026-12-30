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

// #4573: a site near its storage limit (workerd's page limit, a test-only call). The seed and the request that dies run
// in one process, then requests in a new one, with `free` pages over the size the new process starts with.
const FULL = {
	// No reserve yet (every site at its first deploy): a request dies, and the next one recovers.
	'full-recovery-no-reserve': { seed: 'rows=5000&lo=100&hi=300&salt=1', kill: 'DELETE FROM t WHERE id%7=0', killFree: 400, free: 0, reserve: 0, failed: ['full'] },
	// With the reserve: the recovery uses it, and then makes it again, in the room it had.
	'full-recovery-reserve': { seed: 'rows=200&lo=200&hi=3000&salt=10&reserve=1', kill: 'DELETE FROM t WHERE id>50', killFree: 3000, free: 0, reserve: 1, failed: [] },
	// Healthy, no reserve, not enough room for one: reads and writes go on, with one log line.
	'full-healthy-no-reserve': { seed: 'rows=200&lo=3000&hi=3000', free: 100, reserve: 0, failed: ['full'] },
	// The control: with room, the same site gets its reserve.
	'full-healthy-room': { seed: 'rows=200&lo=3000&hi=3000', free: 900, reserve: 1, failed: [] },
	// Too little room for the reserve and a margin: no reserve, and a 12 KB insert still works. At 600 free pages a
	// reserve with no margin took the room, and the insert got SQLITE_FULL. 782 is just under the limit (785).
	'full-healthy-margin': { seed: 'rows=200&lo=3000&hi=3000', free: 600, bytes: 12000, reserve: 0, failed: ['full'] },
	'full-healthy-under': { seed: 'rows=200&lo=3000&hi=3000', free: 782, bytes: 12000, reserve: 0, failed: ['full'] },
	// An undo log larger than the reserve: the recovery finishes only because it frees each undo row as it goes.
	'full-recovery-large-log': { seed: 'rows=300&lo=20000&hi=20000&reserve=1', kill: 'DELETE FROM t', killFree: 3000, free: 0, reserve: 1, failed: [] },
};

async function fullSites(script) {
	const dir = mkdtempSync(join(tmpdir(), 'pf-undo-full-'));
	const seeded = {};
	const failures = new Set();
	const fail = (name, at, got) => {
		failures.add(name);
		console.error('FAIL', name, at, got);
	};
	const inProcess = async (run) => {
		const mf = new Miniflare({
			cf: false, host: '127.0.0.1', port: 0, compatibilityDate: '2026-07-01', compatibilityFlags: ['experimental'],
			durableObjectsPersist: dir, durableObjects: { FULL: { className: 'Full', useSQLite: true } },
			outboundService: () => new Response(null, { status: 403 }), modules: true, script,
		});
		// A reset object answers with an error page, or not at all: both are one word here.
		const ask = async (path) => {
			try {
				const response = await mf.dispatchFetch('https://test.invalid/full/' + path);
				const text = await response.text();
				return response.status === 200 ? JSON.parse(text) : { error: 'status ' + response.status };
			} catch {
				return { error: 'no answer' };
			}
		};
		try {
			await run(ask);
		} finally {
			await mf.dispose();
		}
	};
	try {
		await inProcess(async (ask) => {
			for (const [name, c] of Object.entries(FULL)) {
				seeded[name] = await ask(name + '/seed?' + c.seed);
				if (seeded[name].error) fail(name, 'seed', seeded[name].error);
				if (!c.kill) continue;
				const killed = await ask(`${name}/kill?free=${c.killFree}&sql=${encodeURIComponent(c.kill)}`);
				if (!(killed.undo > 0)) fail(name, 'kill', killed.error || 'no undo rows');
			}
		});
		await inProcess(async (ask) => {
			for (const [name, c] of Object.entries(FULL)) {
				for (let i = 0; i < 3 && !failures.has(name); i++) {
					const got = await ask(`${name}/write?free=${c.free}&id=${10000 + i}&bytes=${c.bytes || 1}`);
					const want = { site: seeded[name].site, after: i + 1, active: 0, reserve: c.reserve, failed: c.failed };
					if (JSON.stringify(got) !== JSON.stringify(want)) fail(name, 'request ' + (i + 1), JSON.stringify(got));
				}
			}
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	const total = Object.keys(FULL).length;
	console.log('workerd full-database checks passed', total - failures.size, 'of', total);
	if (failures.size) process.exitCode = 1;
}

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
	await fullSites(script);
}
main().catch(() => {
	console.error('Cannot run the workerd undo checks');
	process.exitCode = 1;
});
