import { __private__dont__use } from '@php-wasm/universal';
import { createHeapReader, heapMiB } from '../heap-reading.mjs';
import { memfsBytes, LEDGER_MIB, currentSerial } from '../mem-ledger.mjs';
import { perfHeadersAllowed } from '../perf-headers.mjs';
import { plainFileCount } from '../opcache-compiled.mjs';
import { OPCACHE_DIR } from './boot.mjs';

// The operator's per-request id (#434): x-perf-id, logged on the memory marks and on the reset
// lines, so a request killed by an isolate reset can be joined to its marks. Operator requests
// only (a valid spike token), and only a short safe token, so a visitor cannot write into logs.
export const MEM_ID_RE = /^[A-Za-z0-9_.-]{1,64}$/;
export async function memIdOf(req, env) {
	const id = req.headers.get('x-perf-id');
	return id && MEM_ID_RE.test(id) && await perfHeadersAllowed(req, env) ? { id } : {};
}

export const heapOf = (p) => p[__private__dont__use].HEAPU8.length; // a runtime's wasm heap bytes (the ledger, the gate)

// hb1202 (#1591): what PHP can say about its own memory owners, for /_heap. Numbers and names of extensions only.
export const HEAP_PHP_PROBE = `<?php
$o = array('limit' => ini_get('memory_limit'), 'opcache_enable' => ini_get('opcache.enable'), 'opcache_mc_mib' => (int) ini_get('opcache.memory_consumption'), 'interned_buffer_mib' => (int) ini_get('opcache.interned_strings_buffer'));
if (function_exists('opcache_get_status') && is_array($st = @opcache_get_status(false))) {
	$m = isset($st['memory_usage']) ? $st['memory_usage'] : array();
	$i = isset($st['interned_strings_usage']) ? $st['interned_strings_usage'] : array();
	$o['opcache'] = array('used' => isset($m['used_memory']) ? $m['used_memory'] : null, 'free' => isset($m['free_memory']) ? $m['free_memory'] : null, 'wasted' => isset($m['wasted_memory']) ? $m['wasted_memory'] : null, 'scripts' => isset($st['opcache_statistics']['num_cached_scripts']) ? $st['opcache_statistics']['num_cached_scripts'] : null);
	$o['interned'] = array('buffer' => isset($i['buffer_size']) ? $i['buffer_size'] : null, 'used' => isset($i['used_memory']) ? $i['used_memory'] : null, 'free' => isset($i['free_memory']) ? $i['free_memory'] : null, 'strings' => isset($i['number_of_strings']) ? $i['number_of_strings'] : null);
}
$o['extensions'] = get_loaded_extensions();
echo json_encode($o);`;

// OPcache statistics of the runtime (php.run, not a WordPress request).
// opHits subtracts 1: this script's own compile counts as a hit or a miss.
export async function opcacheStats(php) {
	try {
		const r = await php.run({ code: '<?php $s = function_exists("opcache_get_status") ? opcache_get_status(false) : false; echo json_encode($s ? array("hits" => $s["opcache_statistics"]["hits"], "misses" => $s["opcache_statistics"]["misses"], "cached" => $s["opcache_statistics"]["num_cached_scripts"], "full" => $s["cache_full"]) : null);' });
		return JSON.parse(r.text) || null;
	} catch {
		return null;
	}
}

export function createMemoryDiagnostics({ rt, heapReaders, ISOLATE_ID, ledger, reuseActive, lfs, oc, sqlMeter, stats }, live) {
	function heapSnap() {
		const php = rt.lastBootedPhp;
		if (!php) return { ok: false, reason: 'no runtime' };
		try {
			let rd = heapReaders.get(php);
			if (!rd) heapReaders.set(php, (rd = createHeapReader()));
			return heapMiB(rd.read(php[__private__dont__use].HEAPU8));
		} catch (e) {
			return { ok: false, reason: String((e && e.message) || e).slice(0, 80) };
		}
	}

	function ledgerSnapshot(at) {
		const php = rt.lastBootedPhp;
		let memfs = null;
		try {
			memfs = php ? memfsBytes(php[__private__dont__use].FS) : null;
		} catch (e) {
			memfs = { error: String((e && e.message) || e).slice(0, 80) };
		}
		return { at, iso: ISOLATE_ID, rt: rt.runtimeSerial, wasmMiB: php ? LEDGER_MIB(heapOf(php)) : null, runtimes: ledger.runtimes(currentSerial(rt.runtimeSerial, !!rt.bootPromise), heapOf), memReuse: { on: reuseActive(), spareMiB: rt.spare.mib, lastOffer: rt.lastSpareOffer, ...rt.spare.counts }, memfs, inflatedMiB: LEDGER_MIB(lfs.inflatedBytes), ocMiB: LEDGER_MIB(oc.objectCacheBytes), sql: sqlMeter.read(), ...(live.heapOk ? { heap: heapSnap() } : {}), inflate: { reqN: stats.inflates - live.ledgerInfl0.n, reqMiB: LEDGER_MIB(stats.inflateBytes - live.ledgerInfl0.b), isoN: stats.inflates, isoMiB: LEDGER_MIB(stats.inflateBytes), reinflateN: stats.reinflates - live.ledgerInfl0.r, ...(lfs.inflateArena ? { arena: { mib: LEDGER_MIB(lfs.inflateArena.size), arenaEvict: lfs.inflateArena.counts.evicts - live.ledgerInfl0.ae, over: lfs.inflateArena.counts.over } } : {}) } };
	}
	// #394 /_headroom: the parts of the ledger that show memory arriving during the probe loop.
	function headroomLedger() {
		const s = ledgerSnapshot('headroom-step');
		return { wasmMiB: s.wasmMiB, live: s.runtimes && s.runtimes.live, boots: s.rt, isoMiB: s.inflate && s.inflate.isoMiB, inflatedMiB: s.inflatedMiB };
	}
	function ledgerLog(at, extra) {
		console.log(JSON.stringify({ m: 'mem-ledger', ...(live.ledgerId ? { id: live.ledgerId } : {}), ...ledgerSnapshot(at), ...(extra || {}) }));
	}

	// #1253: an opcacheStats result plus the file cache's plain-file count and the packed-rewrite counter (null-safe).
	function opcacheMark(st, php) {
		if (!st) return st;
		let plain = null;
		try {
			plain = plainFileCount(php[__private__dont__use].FS.lookupPath(OPCACHE_DIR).node);
		} catch {
			plain = null;
		}
		return { ...st, plain, rewrites: stats.opRewrites || 0 };
	}

	return { heapSnap, ledgerSnapshot, headroomLedger, ledgerLog, opcacheMark };
}
