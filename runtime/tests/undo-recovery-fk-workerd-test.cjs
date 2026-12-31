// pagefeather#5194: a rollback and a recovery over a row that already broke a foreign key, on workerd: its PRAGMAs, its
// commit checks and a stop of the object. Run after npm ci --prefix deploy/tools.
const { createRequire } = require('node:module');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const assert = require('node:assert/strict');
const tools = createRequire(join(__dirname, '../../deploy/tools/package.json'));
const { Miniflare } = tools('miniflare');
const { buildSync } = tools('esbuild');

const BEFORE = { cat: [['leaf', null, 'Leaf'], ['root', 'root', 'Root']], bare: ['bare'], par: [[1]], chi: [[1, 1], [2, 9]], gra: [[1, 2]] };
const KINDS = ['cascade', 'setnull', 'update', 'self', 'replace'];
// name, the failure, objects started when it is over (a stop adds one)
const PATHS = [
	['failed request', 'how=request', 1],
	['PHP ROLLBACK', 'how=rollback', 1],
	['cron run', 'how=cron', 1],
	['ended run', 'how=ended', 1],
	['dead isolate', 'how=dead', 2],
	['stop during the replay', 'how=dead&die=replay', 3],
	['stop before the keys are on again', 'how=dead&die=on', 3],
];

async function main() {
	const script = buildSync({
		entryPoints: [join(__dirname, 'fixtures/recovery-fk-workerd.mjs')],
		bundle: true, write: false, external: ['cloudflare:*', 'node:*'], platform: 'neutral', format: 'esm',
	}).outputFiles[0].text;
	const dir = mkdtempSync(join(tmpdir(), 'pf-recovery-fk-'));
	const mf = new Miniflare({
		cf: false, host: '127.0.0.1', port: 0, compatibilityDate: '2026-07-01', compatibilityFlags: ['nodejs_compat'],
		durableObjectsPersist: dir, durableObjects: { DB: { className: 'Trial', useSQLite: true } },
		outboundService: () => new Response(null, { status: 403 }), modules: true, script,
	});
	// A reset ends the request with an error: null.
	const call = async (path) => {
		try {
			const r = await mf.dispatchFetch('https://test.invalid' + path);
			const text = await r.text();
			return r.status === 200 ? JSON.parse(text) : null;
		} catch {
			return null;
		}
	};
	let failed = 0;
	try {
		for (const kind of KINDS) {
			for (const [path, how, started] of PATHS) {
				const name = `${kind}: ${path}`;
				const object = `${kind}-${path.replace(/ /g, '-')}`;
				try {
					assert.deepEqual(await call(`/setup/${object}?kind=${kind}`), { ok: true });
					await call(`/fail/${object}?${how}&kind=${kind}`);
					let state = null;
					for (let i = 0; i < 3 && !state; i++) state = await call(`/state/${object}`);
					assert.deepEqual(state, { starts: started, ...BEFORE, log: 0, keys: 1, stranded: false, notRepaired: false });
					console.log('ok', name);
				} catch (e) {
					failed++;
					console.log('FAIL', name, e.message);
				}
			}
		}
	} finally {
		await mf.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
	assert.equal(failed, 0, `${failed} cases failed`);
}

main().catch((e) => {
	console.error(e.message);
	process.exitCode = 1;
});
