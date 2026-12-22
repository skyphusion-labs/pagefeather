// pagefeather#1595, the PHP level: WordPress writes an option whose cache value is over the per-value limit. The cache
// refuses it, and the next request must read the new value (a miss that falls through to the database), never the old one.
// The real drop-in (php/object-cache-js.php) talks to the real objectCacheOp; see object-cache-oversize-option-wp.php.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { OBJECT_CACHE_BYTES, objectCacheOp, ocReqBegin } from '../index/object-cache.mjs';

const PHP = fileURLToPath(new URL('./object-cache-oversize-option-wp.php', import.meta.url));
// base64 makes this longer than a quarter of the default cap, which is the per-value limit.
const BYTES = Math.ceil(OBJECT_CACHE_BYTES / 4 * 0.8);

const newOc = () => ({ objectCache: new Map(), objectCacheBytes: 0, objectCacheCap: OBJECT_CACHE_BYTES, ocReq: null, ocCtx: null, ocL2W: null, ocvMissLogged: false });
const fakeKv = () => { const m = new Map(); const kv = { puts: 0, get: async (k) => m.get(k) ?? null, put: async (k, v) => { kv.puts++; m.set(k, v); }, delete: async (k) => { m.delete(k); } }; return kv; };

async function run(autoload, l2) {
	const store = fakeKv();
	const env = l2 ? { SITE_NAME: 'shop', SITE_ORIGIN: 'https://shop.example.com', OC_KV: store, OBJECT_CACHE_L2: 'on' } : {};
	const stats = { ocCalls: 0, ocHits: 0, ocGroups: {}, l2N: 0, l2Ms: 0, l2Hits: 0 };
	const child = spawn('php', ['-d', 'display_errors=stderr', PHP, autoload, String(BYTES)], { stdio: ['pipe', 'pipe', 'pipe'] });
	let err = '';
	child.stderr.on('data', (d) => { err += d; });
	let oc = newOc(), waits = [], refused = 0, done = null;
	for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
		const at = line.indexOf(' ');
		const [verb, rest] = [line.slice(0, at), line.slice(at + 1)];
		if (verb === 'DONE') { done = JSON.parse(rest); continue; }
		if (verb === 'REQUEST') {
			await Promise.all(waits.splice(0));
			if (rest === 'cold') oc = newOc();
			ocReqBegin(oc);
			oc.ocCtx = { waitUntil: (p) => waits.push(p) };
			child.stdin.write('\n');
			continue;
		}
		assert.equal(verb, 'OC', `unexpected line from PHP: ${line.slice(0, 200)}`);
		const { oc: op } = JSON.parse(rest);
		const reply = await objectCacheOp(op, () => env, oc, stats, () => null, 'iso1');
		if (op.op === 'set' && reply.ok === false) refused++;
		child.stdin.write(JSON.stringify(reply) + '\n');
	}
	assert.ok(done, `PHP did not finish: ${err}`);
	return { done, refused, l2Puts: store.puts };
}

for (const autoload of ['yes', 'no']) {
	for (const l2 of [false, true]) {
		test(`an option over the value limit is never read old (autoload ${autoload}, L2 ${l2 ? 'on' : 'off'})`, async () => {
			const r = await run(autoload, l2);
			assert.ok(r.refused > 0, 'the cache refused a set, so the oversize path ran');
			if (l2) assert.ok(r.l2Puts > 0, 'the old value reached the L2 store');
			assert.deepEqual(r.done, { before: 'old', same_isolate: 'new', new_isolate: 'new' });
		});
	}
}
