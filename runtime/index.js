// Spike B2: WordPress in a Worker, database on D1.
import { handleInner } from './index/php-request.mjs';
import { fetchRuntimeObject } from './index/object-request.mjs';
import { runRuntimeAlarm } from './index/alarm-driver.mjs';
import { routePhpMessage } from './index/php-message.mjs';
import { boot as bootRuntime, OPCACHE_DIR } from './index/boot.mjs';
import { createRuntimeLife, runSiteWpCli } from './index/runtime-life.mjs';
import { sqlImport } from './sql-import.js';
import { serveSqlImport } from './sqlimport-route.mjs';
import { MAX_BODY_BYTES, MAX_UPLOAD_BYTES, deleteFrameR2 as deleteFrameR2WithState, serveInvoice } from './index/r2-ops.mjs';
import { collapsedSlashRedirect } from './slash-path.mjs';
import { boundedWait, TIMED_OUT } from './promise-bound.mjs';
import { wpCronState, idleDecision, parseGmt, IDLE_KEY } from './cron-idle.mjs';
import { armBeforeRun, recordAlarmFatal, setAlarmRecorded } from './alarm-arm.mjs';
import { classifyObjectError, objectErrorHeaders, fetchWithMemoryRetry, isResetKind, objectErrorOutcome } from './object-error.mjs';
import { readRetryBody, attemptRequest } from './retry-body.mjs';
import { callPhpObject, isObjectCallDeadline, objectCallDeadlineMs, objectCallExempt } from './object-deadline.mjs';
import { startByMs, startByExempt, tagCallId, disconnectAnswer, tickResponse, TICK_PATH, START_BY_HEADER, CALL_HEADER } from './start-by.mjs';
import { SNAPSHOT_PATH, snapshotGate, gateResponse } from './db-snapshot.mjs';
import { EMAIL_DUE_PATH, aCronObjectOff, approachACronEnabled, approachACronScheduled, cronSelfTickOn, CRON_TICK_PATH, CRON_OBJECT_NAME, CRON_BUILD_PATH, cronVersionAbort, cronBuildState, CRON_WAKE_PATH, CRON_WAKE_HEADER, cronWakeRoute } from './a-cron.mjs';
import { turnstileEnabled, verifyToken, siteHost, TURNSTILE_ACTION, setResultHeader, turnstileRoute, readRouteFields, readGatedToken, encodeResult, TurnstileSlot, turnstileTimeoutMs, retryAfterFor } from './turnstile.mjs';
import { adminGate, xmlrpcOff } from './access-gate.mjs';
import { perfHeadersAllowed, scrubPerfHeaders, isOperatorRequest, noStoreAnywhere, operatorNoStore, serverTimingPhp } from './perf-headers.mjs';
import * as pageVersions from './page-versions.mjs';
import { resetFailures, writeLossResponse, rolledBackResponse, lossKindOf, frontProbesAnswer, frameProvesRollback, wantsJson, setShapeTables } from './write-loss.mjs';
import { holdPending } from './mail-gate.mjs'; // #1633: a request's mail is decided after its last failure point
import { createLedger, memfsBytes, createSqlMeter, LEDGER_MIB, currentSerial } from './mem-ledger.mjs';
import { createHeapReader, heapMiB } from './heap-reading.mjs'; // hb1202 (#1591): the live malloc heap, operator only
import { createCronState, CRON_VERSION_PENDING_KEY, CRON_VERSION_ABORT_KEY, CRON_ALARM_BUILD_KEY } from './index/cron.mjs';
import { OBJECT_CACHE_BYTES, ocReqForget } from './index/object-cache.mjs';
import { createDbState, createFaultState, shapeTableNames, d1ping, undoFor, txnRecover } from './index/db-bridge.mjs'; // #1999: the database bridge
import { PHP_ENGINE, ENGINE_RECYCLE_MIB } from './vendor/engine.mjs'; // #771: written by prepare.sh
import { MAIL_RETRY_PATH, SEND_TIMEOUT_MS, mailRetryDrain, consumeEmailQueue } from './index/email.mjs';
import wasmModule from './vendor/php_8_3.wasm';
import * as loader from './vendor/php_8_3.js';
import { __private__dont__use } from '@php-wasm/universal';
import { tablePrefix, phpShedResponse, isMediaUpload, newStats, disposeRpc } from './index/pure.mjs'; // #1995: the pure helpers
import { createLfs } from './index/lazy-fs.mjs'; // #2012: the lazy file system
import { createPacks } from './index/packs.mjs'; // #2012: the remote and site packs
import { createVersionsGuard } from './versions-guard.mjs';
import { createRetirer } from './runtime-drop.mjs';
import { createGateClock, withBootRefusal } from './boot-gate.mjs'; // #598
import { createSpare, moduleImportsMemory } from './memory-reuse.mjs'; // #598 / #603
import { createPhpLock, PHP_SHED, shedMsFor } from './php-lock.mjs';
import { withDbRun } from './db-lifecycle.mjs';
import { createDbClock } from './db-clock.mjs'; // pq1210 (#2099): the DB wait timing mode, off by default
import { serveUpload } from './upload-scope.mjs';
import { tokensEqual } from './token-equal.mjs';
import { templateQueuePriority, templateLookupYield, templateLookupForwardYield } from './template-boot.mjs';
import * as cacheVersions from './cache-versions.mjs';
import { withBootPrefetch } from './boot-prefetch.mjs';
import { overflowSettings, shouldOverflow, createPicker, overflowName, overHeld, overflowCapResponse, overflowHeldBlocksLocal, overflowHeldBlockResponse, overflowHeldToPool } from './overflow.mjs';
import { SELF_CACHE_ONLY_HEADER, selfCacheMissResponse } from './self-fetch.mjs';
import { probeTrace } from './probe-trace.mjs';
import { phpRunTraceOn, phpRunLine } from './php-run-trace.mjs';
import { pageCacheRoute, busyAnswerFor } from './page-copy.mjs';
import { stampRendered } from './page-stamp.mjs';
import { NO_CACHE_API, purgeWindowMs, onAsk, onDue, onResult } from './purge-state.mjs';
import { schedulePurge, kickPurge, versionedPagesRequest } from './index/page-cache.mjs'; // #1998
import { budgetAcquire, budgetRefused } from './purge-budget-client.mjs';
import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';
import siteZip from './build/site.zip';
import { probeArm, traceColo, renderRequest, probeObjectName } from './placement-probe.mjs';
import { plainFileCount } from './opcache-compiled.mjs';
// Compiled PHP (OPcache file cache) made by opcache.sh with this same PHP build.
import opcacheZip from './build/opcache.zip';
// #1022: the bundle's own zips, a fixed cost (#394 floor probes): memfs-held.mjs leaves views of them out.
const BUNDLE_BUFFERS = [siteZip, opcacheZip];
// #394 L1 (opcache-split.py): the BOOT part of the OPcache file cache is not a static module. It is
// fetched from the Assets binding when a runtime boots and dropped after that request. null when
// the build was not split (build.sh writes the default).
import OPCACHE_BOOT from './build/opcache-boot-index.js';
// #563 (#394 Gate 1, OPCACHE_REMOTE=1): ALL OPcache files in static-asset packs, fetched when PHP
// opens one (remote-packs.mjs, opcache-remote.py). No split and no boot pack. null on a default
// build (build.sh writes it): nothing changes then.
import OPCACHE_REMOTE from './build/opcache-remote-index.js';
// #569 (#394 Gate 2, SITE_REMOTE=1, on top of OPCACHE_REMOTE): site.zip in packs too (site-remote.py).
// null on a default build. There is NO runtime off switch: the bytes are not in the bundle, so the
// rollback is a deploy without SITE_REMOTE.
import SITE_REMOTE from './build/site-remote-index.js';
// The build id baked at build time (build.sh writes build/build-id.js), so the
// object can report which code version it runs (issue #35 slice 5).
import BUILD_ID from './build/build-id.js';

// WebAssembly memory never shrinks. Past the recycle line, boot a fresh runtime for the next request.
// OPcache shared memory (48 MB since #394) is part of it. Measured 2026-11-04 on Paid:
// 81 MiB after the first page with OPcache on. The line is recycle-line.mjs's: RECYCLE_WASM_MIB, default
// 100 MiB (#598). A bad value is logged once per isolate.
let recycleRefusedLogged = false;
let ENV;
// Approach A (index-a.js) registers a MySQL handler here. B leaves it null and
// every database message goes to D1.
let dbHandler = null;
export function setDbHandler(h) {
	// BOOT_SQL_PREFETCH=on (skyphusion-labs/pagefeather#2201, runtime/boot-prefetch.mjs): the fixed boot statements are sent from here while the PHP
	// runtime starts and answer PHP's matching statements.
	dbHandler = h ? withBootPrefetch(h, { tablePrefix }) : h;
}
const dbState = createDbState(); // #1999: the state of index/db-bridge.mjs, passed in (a local `db` is the SQL connection in many places here)
setShapeTables(() => shapeTableNames(dbState));
const fault = createFaultState(); // #1999: the fault-injection seams, armed in PhpRuntime.fetch and read by index/db-bridge.mjs
const WRITE_LOSS_EVENT = 'write-loss'; // the counted event (write-loss.mjs); the newer lines (frame close #1576, cron leg #1581) name it by this constant

// The object-cache state (#2011): the bindings the object cache (runtime/index/object-cache.mjs) reads and writes, as one object
// passed in. Were seven module lets and consts in this file; the fields keep their meaning:
//   objectCache, objectCacheBytes, objectCacheCap   the L1 Map, its byte count and its cap (#963: a product admin request may lower it)
//   ocReq     the object-cache keys this request wrote, so a request with a reset-class SQL failure can take them back (#766)
//   ocCtx     the current request ctx: L2 write-through via waitUntil, and the self-fetch recursion guard (inObject, overflowed)
//   ocL2W     the one KV writer per isolate (#500), made on first use
//   ocvMissLogged   a missing versions table is logged once per isolate (#734)
const oc = { objectCache: new Map(), objectCacheBytes: 0, objectCacheCap: OBJECT_CACHE_BYTES, ocReq: null, ocCtx: null, ocL2W: null, ocvMissLogged: false };

// #1720: the versions read's own verdict (versions-guard.mjs): per isolate, a missing table skips the read for a short time.
const versionsGuard = createVersionsGuard();
// Counters only grow. A request reports the difference, so a nested request
// (WordPress calling its own URL) cannot reset an outer one.
const stats = newStats();
// The PHP runtime and its boot, retirement, reuse, and service counters.
const rt = {
	bootPromise: undefined,
	// The most recently booted PHP. The /_memprobe bridge reads its live Wasm heap size.
	lastBootedPhp: null,
	bootGen: 0, // bumped on every drop so a late boot knows it was superseded
	retirer: createRetirer((php) => releaseRuntime(php)),
	spare: createSpare(), // retired runtime memory offered to the next boot (#598, #603)
	memOf: new WeakMap(), // PHP runtime to its WebAssembly.Memory
	lastSpareOffer: null,
	droppedAtSerial: new WeakMap(), // runtime serial at each drop (#705)
	reuseMismatchLogged: false,
	instantiating: null, // boot between taking the spare and completing instantiation (#724)
	gateDecisions: 0, // decision serial reported on a boot refusal (#705)
	gateClock: createGateClock(), // duration of the current refusal streak
	runtimeSerial: 0, // runtimes booted in this isolate
	runtimeServed: 0, // requests served by the current runtime
	runtimeBootAt: 0,
	runtimeBootBytes: 0, // includes inherited memory when reuse is on (#603)
	bootOrigin: null, // the current runtime's WP_HOME origin
};
// #603 (C): a build that defines its memory cannot reuse an imported spare.
const { runtimeLive, releaseRuntime, reuseActive, dropRuntime, dropRuntimeIdle } = createRuntimeLife(rt, {
	get env() { return ENV; },
	importsMemory: moduleImportsMemory(wasmModule),
});
// The admin memory trace of the request now running (#434, php/mem-trace.php): set by the
// memTrace message at PHP shutdown, read once into the operator-only x-mem-trace header.
let lastMemTrace = null;
// #1424: the per-call R2 bridge trace of the request now running (php/r2-uploads.php), same life as lastMemTrace.
let lastR2Trace = null;
// The operator's per-request id (#434): x-perf-id, logged on the memory marks and on the reset
// lines, so a request killed by an isolate reset can be joined to its marks. Operator requests
// only (a valid spike token), and only a short safe token, so a visitor cannot write into logs.
const MEM_ID_RE = /^[A-Za-z0-9_.-]{1,64}$/;
async function memIdOf(req, env) {
	const id = req.headers.get('x-perf-id');
	return id && MEM_ID_RE.test(id) && await perfHeadersAllowed(req, env) ? { id } : {};
}
// The isolate memory ledger (#394, mem-ledger.mjs): off unless MEM_LEDGER=on or an operator request
// sends x-mem-ledger: 1. ledgerActive is set per request (and per cron leg), ledgerId is its x-perf-id.
const ledger = createLedger();
const sqlMeter = createSqlMeter();
let ledgerActive = false;
// #296 step 3: the query trace of THIS request (qtrace.mjs), or null. Spike token AND x-pf-qtrace: 1 only.
let qtrace = null;
// pq1210 (#2099, TM-PQ1210-4): the clock-tick timing of THIS request (db-clock.mjs), or null (off, the default). Set inside the PHP
// lock at the start of a request (handleInner) and cleared in its finally, so a request that throws leaves nothing on for the
// next run or for a cron leg. fetchesInFlight counts the requests in the Worker's PHP path in this isolate, queued ones included (decremented in a finally).
let dbClockCur = null;
let fetchesInFlight = 0;
const dbClockOff = createDbClock(); // the old path: one stamp before, one after
let ledgerId = null;
let ledgerFailLogged = false;
// The inflate counters when this request (or cron leg) started (#394): every inflated copy is a new
// buffer, and an evicted one stays in the isolate until V8 collects it. The ledger reports what was
// inflated so far in the request and in the isolate, the upper bound on that garbage.
let ledgerInfl0 = { n: 0, b: 0, r: 0, ae: 0 };
const heapOf = (p) => p[__private__dont__use].HEAPU8.length; // a runtime's wasm heap bytes (the ledger, the gate)
// hb1202 (#1591): the heap instrument (heap-reading.mjs). memory_get_usage() reads 0 here, so the live malloc heap is read from
// the wasm memory. OFF unless heapOk: set per request, only for HEAP_PROBE=on (a throwaway, deploy/heap-probe.sh) AND a valid spike token AND x-mem-trace naming "heap"; a cron leg
// clears it. Nothing here runs, and the heapRead bridge message answers {off:true}, when it is false.
const heapReaders = new WeakMap();
let heapOk = false;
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
// hb1202 (#1591): what PHP can say about its own memory owners, for /_heap. Numbers and names of extensions only.
const HEAP_PHP_PROBE = `<?php
$o = array('limit' => ini_get('memory_limit'), 'opcache_enable' => ini_get('opcache.enable'), 'opcache_mc_mib' => (int) ini_get('opcache.memory_consumption'), 'interned_buffer_mib' => (int) ini_get('opcache.interned_strings_buffer'));
if (function_exists('opcache_get_status') && is_array($st = @opcache_get_status(false))) {
	$m = isset($st['memory_usage']) ? $st['memory_usage'] : array();
	$i = isset($st['interned_strings_usage']) ? $st['interned_strings_usage'] : array();
	$o['opcache'] = array('used' => isset($m['used_memory']) ? $m['used_memory'] : null, 'free' => isset($m['free_memory']) ? $m['free_memory'] : null, 'wasted' => isset($m['wasted_memory']) ? $m['wasted_memory'] : null, 'scripts' => isset($st['opcache_statistics']['num_cached_scripts']) ? $st['opcache_statistics']['num_cached_scripts'] : null);
	$o['interned'] = array('buffer' => isset($i['buffer_size']) ? $i['buffer_size'] : null, 'used' => isset($i['used_memory']) ? $i['used_memory'] : null, 'free' => isset($i['free_memory']) ? $i['free_memory'] : null, 'strings' => isset($i['number_of_strings']) ? $i['number_of_strings'] : null);
}
$o['extensions'] = get_loaded_extensions();
echo json_encode($o);`;
function ledgerSnapshot(at) {
	const php = rt.lastBootedPhp;
	let memfs = null;
	try {
		memfs = php ? memfsBytes(php[__private__dont__use].FS) : null;
	} catch (e) {
		memfs = { error: String((e && e.message) || e).slice(0, 80) };
	}
	return { at, iso: ISOLATE_ID, rt: rt.runtimeSerial, wasmMiB: php ? LEDGER_MIB(heapOf(php)) : null, runtimes: ledger.runtimes(currentSerial(rt.runtimeSerial, !!rt.bootPromise), heapOf), memReuse: { on: reuseActive(), spareMiB: rt.spare.mib, lastOffer: rt.lastSpareOffer, ...rt.spare.counts }, memfs, inflatedMiB: LEDGER_MIB(lfs.inflatedBytes), ocMiB: LEDGER_MIB(oc.objectCacheBytes), sql: sqlMeter.read(), ...(heapOk ? { heap: heapSnap() } : {}), inflate: { reqN: stats.inflates - ledgerInfl0.n, reqMiB: LEDGER_MIB(stats.inflateBytes - ledgerInfl0.b), isoN: stats.inflates, isoMiB: LEDGER_MIB(stats.inflateBytes), reinflateN: stats.reinflates - ledgerInfl0.r, ...(lfs.inflateArena ? { arena: { mib: LEDGER_MIB(lfs.inflateArena.size), arenaEvict: lfs.inflateArena.counts.evicts - ledgerInfl0.ae, over: lfs.inflateArena.counts.over } } : {}) } };
}
// #394 /_headroom: the parts of the ledger that show memory arriving during the probe loop.
function headroomLedger() {
	const s = ledgerSnapshot('headroom-step');
	return { wasmMiB: s.wasmMiB, live: s.runtimes && s.runtimes.live, boots: s.rt, isoMiB: s.inflate && s.inflate.isoMiB, inflatedMiB: s.inflatedMiB };
}
function ledgerLog(at, extra) {
	console.log(JSON.stringify({ m: 'mem-ledger', ...(ledgerId ? { id: ledgerId } : {}), ...ledgerSnapshot(at), ...(extra || {}) }));
}
// Performance instrument (docs/research/perf-dosql.md), PHP object only. Counts do not
// need the clock: in a Worker or a Durable Object, Date.now() moves only at
// I/O, so a time measured across synchronous PHP and SQLite work can read 0.
const ISOLATE_ID = Math.random().toString(36).slice(2, 8);
// Set on the first request this isolate serves (#474). Date.now() reads 0 at module scope in
// Workers (time does not move outside a request), so a module-scope value made isoAgeS epoch seconds.
let isolateStart = 0;
// Runtimes dropped without a plan (recycled for memory, crashed, a stale lock, a
// failed request, another origin). /_activate restarts on purpose and is not
// counted. opcache.sh needs 0, so one runtime compiled what the pages used.
let runtimeDrops = 0;
let phpPending = 0; // object requests in the PHP queue or running
// When the last deploy-time spike long-op (/_install, /_activate) finished. The cron alarm
// skips a run within SPIKE_CRON_GRACE_MS of it, so an externally-armed alarm (a visitor to the
// public URL) cannot fire runCron in the gap between /_install and /_activate, where /_activate
// would then reuse the cron runtime and its output (#185).
let lastSpikeEndAt = 0;

// The site's own origin, for WP_HOME and every link (issue #33): the var
// SITE_ORIGIN when it is set (deploy/deploy.sh and run.sh set it), so no first
// request can choose it: not PHP's own WebSocket (#55), not a health probe, not
// a second host name. Without SITE_ORIGIN (an unconfigured local run), the
// request's origin, as before; the runtime then reboots when that changes.
const ORIGIN_RE = /^https?:\/\/[a-z0-9.-]+(:[0-9]{1,5})?$/i;
let siteOriginWarned = false;
function siteOrigin(env, url) {
	const o = env && env.SITE_ORIGIN;
	if (typeof o === 'string' && ORIGIN_RE.test(o)) return o.toLowerCase();
	if (o && !siteOriginWarned) {
		siteOriginWarned = true;
		console.log(JSON.stringify({ m: 'site-origin-invalid', value: String(o).slice(0, 100) }));
	}
	return url.origin;
}
// One PHP runtime per isolate, and PHP is not re-entrant. Measured 2026-11-04:
// with 30 parallel requests on one isolate, about half crashed. So requests
// that use PHP run one at a time (php-lock.mjs). A templates list GET goes ahead of other queued boot calls (#962).
// If the request ahead never finishes, a waiter would wait forever. On Free a
// request stopped for CPU can leave the isolate alive with the lock held
// (measured 2026-11-04: 524 timeouts). Once the run AHEAD has executed
// LOCK_STALE_MS, a waiter goes on with a new PHP runtime. 60 s: the installer runs
// about 32 s on Paid. #296: a long WAIT behind healthy runs is never stale any more:
// it booted a second runtime beside a live one and reset the isolate's whole queue.
const LOCK_STALE_MS = 60000;
// #1060: a head is stale only when it has ALSO made no progress (a PHP bridge message: a query, a cache or R2 op) for
// this long. A slow run that is working (cross-region MySQL, #1054) is never stale. And no run takes a stale lock over:
// request runs shed (a retryable 503), background runs wait (withPhp staleAction). Measured on cf759hl, 2026-11-20:
// the takeover booted a second runtime beside the live one and the isolate died with every queued request.
const LOCK_STALL_MS = 30000;
// One line per contended event (php-lock.mjs: queued, granted, shed, stale), with this isolate's id.
const phpLock = createPhpLock({ staleMs: LOCK_STALE_MS, stallMs: LOCK_STALL_MS, staleAction: 'wait', log: (e) => console.log(JSON.stringify({ m: 'php-lock', iso: ISOLATE_ID, ...e })) });
// bd1201 (#1571): the RUN EPOCH. A head that made no progress for LOCK_STALL_MS and is LOCK_STALE_MS old is ENDED (abandonRun): the
// epoch moves on, every bridge message of the old run is refused (fencedReply), its request answers the write-loss 500 and never
// closes the NEW run's frame. Without it the lock was freed (or not) while the old run still owned module state (sqlDb, stats,
// the armed frame) and its late statements landed in the next request.
let runEpoch = 0;
let phpShedRefusedLogged = false;
// #714: the overflowed requests this Worker isolate holds in flight now (PHP_OVERFLOW_MAX_HELD caps it).
let ovHeld = 0;
// The shed bound of this path (PHP_QUEUE_SHED_MS; php-lock.mjs shedMsFor), with a bad value logged once.
function phpShedMs(env, inObject) {
	const b = shedMsFor(env, inObject);
	if (b.refused && !phpShedRefusedLogged) {
		phpShedRefusedLogged = true;
		console.log(JSON.stringify({ m: 'php-lock-setting', refused: b.refused }));
	}
	return b.ms;
}
// The cron alarm holds off this long after a deploy-time spike op finishes (#185).
const SPIKE_CRON_GRACE_MS = 2000;
// withPhp(fn, { shedMs, held }): fn's result, or PHP_SHED when the wait passed shedMs (0: never; only the
// two request paths pass one). Cron, snapshots, dumps and imports always wait their turn.
// #720: held reuses the lock the caller already holds. A second phpLock.run waits out staleMs, then
// onStale drops the runtime. The lock is not reentrant. Only /_runcron passes held, because that
// route is already inside the request withPhp. The alarm does not, so it always takes the lock.
// #1101: the call id of the PHP run executing now. PHP runs are serialized per isolate (the PHP lock), so it is exact for
// the run's length. Approach A's local run sets it (withRunCall); in the object it stays null and ctx.callId is used.
let runCallId = null;
// #1119: approach A's run's PHP lock wait (arrival to grant), for its perf line; wallMs starts after it. Exact for the
// same reason as runCallId: runs are serialized per isolate.
let runLockWaitMs = null;
async function withRunCall(callId, fn, lockWaitMs = null) {
	runCallId = callId;
	runLockWaitMs = Number.isFinite(lockWaitMs) ? lockWaitMs : null;
	try {
		return await fn();
	} finally {
		if (runCallId === callId) { runCallId = null; runLockWaitMs = null; }
	}
}
// The call id for a log line (#708, #1101): the object's ctx.callId, or approach A's run id.
function callTag(ctx) {
	const call = (ctx && ctx.callId) || runCallId;
	return call ? { call } : {};
}
// bd1201 (#1571): END the stuck run. Order matters: fence first (its late bridge messages are refused from now on), then undo what
// it left open (its frame, exactly as a reset's recovery would), drop its runtime, and only then free the lock for the next waiter.
function runEndedResponse(req, url) {
	const wl = writeLossResponse('unknown', wantsJson(url.pathname, url.search, req.headers.get('accept')), 'internal');
	console.log(JSON.stringify({ '@event': WRITE_LOSS_EVENT, m: WRITE_LOSS_EVENT, kind: 'internal', phase: 'run-ended', method: req.method, path: url.pathname, failed: 'unknown', answered: wl.status, ...callTag(null) }));
	return new Response(wl.body, { status: wl.status, headers: wl.headers });
}
// #1633 (RV-1642 B1): the mail of a run the lock ENDS is held where it is ended. pendingEmails is the isolate's, and one PHP run holds the
// lock at a time, so at this point the list is the ended run's own: no cron drain (the alarm, /_runcron) can send it, and the run's late
// settle (RunEnded in the fetch) must not touch the list, which by then may be the NEXT run's.
function holdEndedRunMail() {
	return holdPending({ peek: () => mailState.pendingEmails, clear: () => { mailState.pendingEmails = []; }, log: (e) => console.log(JSON.stringify(e)) }, 'run-ended', {});
}
async function abandonRun(info = {}) {
	runEpoch++;
	holdEndedRunMail();
	let rb = null;
	try { rb = dbState.undoLog && dbState.sqlDb ? dbState.undoLog.rollbackFrame(dbState.sqlDb, dbState.sqlStorage) : null; } catch (e) { console.log(JSON.stringify({ m: 'frame-rollback-failed', error: String((e && e.message) || e).slice(0, 160) })); }
	try { if (dbState.undoLog) await dbState.undoLog.finishCacheDrops(); } catch { /* the rows are back; a cache miss reads them */ }
	// The other rollback sites delete the frame's R2 files too (deleteFrameR2, #1039); the ended run's files go with its rows.
	try { if (rb && rb.r2 && rb.r2.length) await deleteFrameR2(rb.req, rb.r2); } catch { /* a leftover file is swept by the upload sweep */ }
	ocReqForget(oc, () => ENV);
	mailState.tickMail = null;
	cron.cronMoreGate = null;
	if (rt.bootPromise) runtimeDrops++;
	dropRuntime();
	console.log(JSON.stringify({ m: 'php-lock', iso: ISOLATE_ID, event: 'run-ended', epoch: runEpoch, undone: rb ? rb.undone : null, ...info }));
	phpLock.forceRelease({ epoch: runEpoch });
}
function withPhp(fn, { shedMs = 0, tag = null, shedWhy = null, recheck = null, held = false, signal = null, priority = 0, staleAction = 'wait' } = {}) {
	if (held) return fn();
	return phpLock.run(
		async () => {
			// #1277 (the main measurement): with PF_TRACE_PHP_RUNS=1 only, one m: php-run line per run (php-run-trace.mjs).
			const runTrace = phpRunTraceOn(ENV);
			const runStart = runTrace ? Date.now() : 0;
			rt.retirer.runStart();
			try {
				return await withDbRun(dbHandler, fn); // #1087: approach A's MySQL connection lives exactly this run
			} finally {
				rt.retirer.runEnd();
				if (runTrace) console.log(JSON.stringify(phpRunLine(ISOLATE_ID, runStart, Date.now(), tag)));
			}
		},
		{
			shedMs,
			tag, // #708: the forwarded request's correlation id, on its lock lines
			shedWhy,
			recheck,
			signal, // #721: the caller's request.signal (a disconnect sheds a waiter)
			priority, // #962: a templates list GET runs before other queued boot calls
			staleAction, // #1060: shed (request paths) or wait (everything else); never take over a live runtime
			onStuck: abandonRun, // bd1201 (#1571): a stuck head is ended, not only shed around
			onStale: () => {
				if (rt.bootPromise) runtimeDrops++;
				dropRuntime(); // the old runtime's state is unknown; the stale run still counts as running, so it is released when that run ends too
			},
		},
	);
}
// Every statement failure goes through here. resetFailTotal counts the isolate memory resets among
// them and only grows, so a cron tick can read how many writes it has lost so far (#362) even when
// trimStats cuts the list.
let resetFailTotal = 0;
let failureSeq = 0; // #744: each failure's number, so /_activate can name the failures of its own run
function noteFailure(f) {
	f.seq = ++failureSeq;
	stats.failures.push(f);
	resetFailTotal += resetFailures([f]);
}

// The log and failure lists live as long as the isolate. Keep the newest only.
function trimStats() {
	if (stats.log.length > 2000) stats.log.splice(0, stats.log.length - 1000);
	if (stats.failures.length > 500) stats.failures.splice(0, stats.failures.length - 250);
}

const lfs = createLfs(() => ENV); // #2012: the lazy file system state of index/lazy-fs.mjs, passed in
const packs = createPacks(); // #2012: the remote and site packs state of index/packs.mjs, passed in
// The cron state and the context the cron leg runs with (#1997): index/cron.mjs reads these. cron.cronMoreGate was the module let cronMoreGate.
// Accessors are read live where the old code read the binding; setTickMail writes mailState.tickMail (the email state, #1996).
const cron = createCronState();
const cronCtx = {
	cron, oc, fault, stats, lfs, packs, WRITE_LOSS_EVENT, ENGINE_RECYCLE_MIB, OPCACHE_BOOT, PRIVATE: __private__dont__use,
	getEnv: () => ENV, runEpoch: () => runEpoch, failureSeq: () => failureSeq,
	withPhp: (fn, o) => withPhp(fn, o), dropRuntime: () => dropRuntime(), undo: (env) => undo(env),
	setTickMail: (m) => { mailState.tickMail = m; },
};
const remoteOn = () => Boolean(OPCACHE_REMOTE && ENV && ENV.OPCACHE_REMOTE !== 'off');

const turnstileSlot = new TurnstileSlot();

// One message from PHP: a D1 statement, an R2 or Images operation, a cache
// purge, or a failure report. In the Worker it comes through php.onMessage; in
// the former checkout Container (removed, #1812).
function handleMessage(raw, epoch = runEpoch) {
	return routePhpMessage(phpMessageContext, raw, epoch);
}

// Boot reads these bindings after awaits and from the PHP message callback.
const bootContext = {
	rt, lfs, packs, stats, ledger, heapOf, reuseActive, dropRuntime, dropRuntimeIdle, remoteOn, handleMessage,
	assets: { wasmModule, loader, siteZip, opcacheZip, OPCACHE_BOOT, OPCACHE_REMOTE, SITE_REMOTE },
	get env() { return ENV; },
	get dbHandler() { return dbHandler; },
	get runEpoch() { return runEpoch; },
};
const boot = (origin) => bootRuntime(origin, bootContext);
const wpCliRuntime = { withPhp, boot, dropRuntime, dropRuntimeIdle };

// Upload state belongs to the Worker. Read the live bindings when an R2 operation uses them.
const r2State = {
	dbState, stats, reserveTableReady: false, uploadRun: null, uploadSweepAt: 0,
	get env() { return ENV; },
	get dbHandler() { return dbHandler; },
	get runCallId() { return runCallId; },
};

// Set by the Edge Cache mu-plugin when content changes. Read after the request.
const purge = { purgeRequested: false, gatewayPurger: null }; // #1998: the purge state of index/page-cache.mjs, passed in
// The mail state (#1996): the bindings the email area (runtime/index/email.mjs) reads and writes, as one object passed in. Were six
// module lets in this file; the fields keep their meaning:
//   tickMail         the mail side of the cron tick that is running PHP now, or null. Set and cleared by runCron inside its
//                    withPhp turn, so only that tick's PHP sees it.
//   cronRunSink      the running cron leg's record writer (#471, cron-health.mjs), set by the alarm around runCron.
//   objStorage       this object's durable mail store (#1057, mailStoreFor in email.mjs decides whether it is the one).
//   inCronLeg        true while the object's alarm runs the cron leg (#1057).
//   pendingEmails    the wp_mail messages collected by emailOp, sent after the response or by the alarm (sendPending).
//   emailDueRequest  the request asked for the email-due wake (#969); handleInner sends it after the answer.
const mailState = { tickMail: null, cronRunSink: null, objStorage: null, inCronLeg: false, pendingEmails: [], emailDueRequest: false };
let lastOrigin = null;
let selfTickKicked = false; // #1310: this isolate sent its one self-tick kick (CRON_SELF_TICK=on)
// Workers Cache purges always have Free-tier limits: 5 a minute, bursts of 25,
// per account (#699). The object keeps a refused purge pending and retries it (#699); approach A's gateway hands
// its purges to the site cron object or retries them itself (a-purge.mjs, #837).
// The object's purge state (issue #78, #699): purge-state.mjs, in its storage.
const PURGE_STATE_KEY = 'skyphusion-purge';
// #837: set on approach A's purge object (requestPurge with purgeOnly): its alarm only sends purges.
const PURGE_ONLY_KEY = 'skyphusion-purge-only';
const ORIGIN_KEY = 'skyphusion-origin';

// Keep the two-argument rollback callback used by txnRecover.
function deleteFrameR2(req, keys) {
	return deleteFrameR2WithState(req, keys, r2State);
}

// Read the live Worker state when each HTTP hop uses it.
const httpContext = {
	oc, dbState, stats, purge, toPhpObject, isolateId: ISOLATE_ID,
	get env() { return ENV; },
	get dbHandler() { return dbHandler; },
	get bootOrigin() { return rt.bootOrigin; },
	get runCallId() { return runCallId; },
	get ovHeld() { return ovHeld; },
	set ovHeld(value) { ovHeld = value; },
};

// #1999: undo() stays here for its callers; the log is made by undoFor in index/db-bridge.mjs. The default env = ENV is read at the call, as before.
function undo(env = ENV) {
	return undoFor(dbState, stats, oc, () => ENV, env);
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
// OPcache statistics of the runtime (php.run, not a WordPress request).
// opHits subtracts 1: this script's own compile counts as a hit or a miss.
async function opcacheStats(php) {
	try {
		const r = await php.run({ code: '<?php $s = function_exists("opcache_get_status") ? opcache_get_status(false) : false; echo json_encode($s ? array("hits" => $s["opcache_statistics"]["hits"], "misses" => $s["opcache_statistics"]["misses"], "cached" => $s["opcache_statistics"]["num_cached_scripts"], "full" => $s["cache_full"]) : null);' });
		return JSON.parse(r.text) || null;
	} catch {
		return null;
	}
}

// When the Worker sent the request (Date.now()). The object's inbox wait is its
// own Date.now() at the start of fetch minus this. With the database in the
// object, PHP never yields to the event loop (no I/O), so a second request
// cannot start until the first ends: that wait is before fetch, where no
// counter in the object can see it. On Cloudflare the two clocks are on two
// machines (skew of a few ms).
const SENT_HEADER = 'x-perf-sent';
// The visitor's origin, from the Worker. On Cloudflare the object got the URL
// as http://<host>:443/..., so WP_HOME was wrong and every logged-out page
// answered 301 to that URL (measured 2026-11-05, wp-do-free). The Worker
// always sets this header (a visitor's value is replaced), and only the
// Worker can reach the object, so the object can trust it.
const ORIGIN_HEADER = 'x-wp-public-origin';
// #296 (3): set by the front Worker on a request it moved to an overflow pool object (overflow.mjs). Only
// the Worker sets it; a client copy is always dropped. The object then does not arm its cron alarm: N pool
// objects must not become N WordPress cron runners.
const OVERFLOW_HEADER = 'x-pf-overflow';
// #296 (3)(c): set by the front Worker when it can retry this request elsewhere (not Turnstile-gated). The object then
// answers busy (503, x-php-busy) instead of queueing, before it runs anything. Only the Worker sets it.
const OVERFLOW_BUSY_OK_HEADER = 'x-pf-busy-ok';
// A request whose declared body is over this stays in the Worker, which stages large bodies in R2 (#296 (3)).
const OVERFLOW_MAX_BODY = 1024 * 1024;
// One picker per isolate, per pool size (the in-flight counts are what this isolate sent).
let ovPicker = null;
function ovPickerFor(pool) {
	if (!ovPicker || ovPicker.pool !== pool) ovPicker = { pool, p: createPicker(pool) };
	return ovPicker.p;
}
export class PhpRuntime extends DurableObject {
	// #352: an isolate that died with a frame or a transaction open is rolled back FIRST, before any request,
	// alarm, /_dbexport or snapshot reads the database (blockConcurrencyWhile holds them all).
	constructor(ctx, env) {
		super(ctx, env);
		ENV = env;
		if (env.DB_IN_DO === 'on' && env.REAL_TRANSACTIONS !== 'off') ctx.blockConcurrencyWhile(async () => { await txnRecover(ctx.storage.sql, ctx.storage, undo, deleteFrameR2); });
	}
	// Page cache purges for the whole site (issue #78). PHP runs in this one
	// object (PHP_DO_POOL=1), so every change of content passes here. The
	// Worker's PURGE_GAP_MS was per isolate: a burst of parallel writes reached
	// several isolates and each purged (measured on wp-perf-dosql: 20 purges in
	// 32 s). Here one alarm sends one purge for everything asked since the last
	// purge, at most one per PURGE_GAP_MS, as c1 does in its Store object. The
	// state is stored, so a purge asked for survives an evicted object. A
	// refused purge stays pending and is retried with a back-off until no cached
	// copy can still be served (#699, purge-state.mjs). With a pool of more than
	// one object, each object coalesces on its own.
	async requestPurge(opts) {
		const now = Date.now();
		// #837: approach A's gateway asks with purgeOnly. This object is then the site's purge object: its alarm sends
		// purges and nothing else (no cron leg, no cron cadence), so a write never starts WP-Cron (a-cron-e2e.sh CONTROL).
		if (opts && opts.purgeOnly) await this.ctx.storage.put(PURGE_ONLY_KEY, 1);
		// #699: the rules are purge-state.mjs onAsk. A purge already pending (or waiting out a refusal) covers this change.
		const a = onAsk(await this.ctx.storage.get(PURGE_STATE_KEY), now);
		await this.ctx.storage.put(PURGE_STATE_KEY, a.st);
		if (a.alarmAt != null) await setAlarmRecorded(this.ctx.storage, a.alarmAt, now, 'purge-request');
		console.log(JSON.stringify({ m: 'purge', asked: 1, t: now, coalesced: a.coalesced ? 1 : 0, waitMs: a.alarmAt != null ? a.alarmAt - now : 0, where: 'object' }));
		return a.coalesced ? 'coalesced' : 'scheduled';
	}

	// #699 (moved here by #837, unchanged): send a due purge, with the budget, the back-off and the expiry.
	async sendDuePurge() {
		// #699: purge-state.mjs. A refused purge stays pending and is retried with a back-off (12, 24, 48 s) until no
		// cached copy can still be served (PAGE_CACHE_TTL + stale-while-revalidate, purgeWindowMs); then it expires.
		const due = onDue(await this.ctx.storage.get(PURGE_STATE_KEY), Date.now(), purgeWindowMs(this.env));
		// #699 part B: before a send, ask the account's purge budget (pf-purge-budget) for a token. Fail-open: with no
		// binding, or a budget that cannot answer, the send goes ahead as part A (purge-budget-client.mjs).
		const budgetSite = due.action === 'send' ? siteHost(this.env.SITE_ORIGIN) : '';
		const gate = due.action === 'send' ? await budgetAcquire(this.env, budgetSite) : null;
		if (gate && gate.via === 'budget' && !gate.grant) {
			// Not now: the stored state is untouched (still pending, no attempt counted); come back when the budget says.
			const now = Date.now();
			await setAlarmRecorded(this.ctx.storage, gate.retryAt, now, 'purge-budget');
			console.log(JSON.stringify({ m: 'purge-budget', grant: false, waitMs: gate.retryAt - now, where: 'object' }));
		} else if (due.action === 'expire') {
			await this.ctx.storage.put(PURGE_STATE_KEY, due.st);
			// Not an m: purge line: doctor's guard counts every m: purge line as asked or sent (#688).
			console.log(JSON.stringify({ m: 'purge-expired', expired: due.st.expired, where: 'object' }));
		} else if (due.action === 'send') {
			// Cleared before the purge: a change during the purge asks for the next one.
			await this.ctx.storage.put(PURGE_STATE_KEY, due.st);
			let r;
			try {
				r = await this.ctx.exports.Pages.purge(['wp-pages']);
			} catch (e) {
				r = { ok: false, errors: [String((e && e.message) || e).slice(0, 200)] };
			}
			const ok = !!(r && r.ok);
			const errors = (r && r.errors) || [];
			const error = (r && r.error) || null;
			disposeRpc(r); // #510: its fields are copied above
			const now = Date.now();
			// A change during the purge may have asked again: onResult reads the current state.
			const res = onResult(await this.ctx.storage.get(PURGE_STATE_KEY), now, { ok, errors, error }, due.covered);
			const sent = { t: due.st.lastSent, ok, errors, error, attempt: due.covered.attempts + 1, ageMs: due.st.lastSent - due.covered.firstAsked, outcome: res.outcome, retryMs: res.alarmAt != null ? res.alarmAt - now : 0, budget: gate ? gate.via : null };
			console.log(JSON.stringify({ m: 'purge', sent: 1, ...sent, where: 'object' }));
			// The last 20 sends, for /_purgestate: wrangler tail does not show alarm runs.
			res.st.sends = [...(res.st.sends || []), sent].slice(-20);
			await this.ctx.storage.put(PURGE_STATE_KEY, res.st);
			if (res.alarmAt != null) await setAlarmRecorded(this.ctx.storage, res.alarmAt, now, 'purge-retry');
			// Refused although the budget granted it: another user spent the account bucket. The budget empties itself.
			if (res.outcome === 'refused' && gate && gate.via === 'budget') await budgetRefused(this.env, budgetSite);
		}
	}

	async alarm() {
		// #1186: on a cron-off approach A build this object has no alarm work (the Cron Trigger is cleared too, #1192):
		// the alarm deletes itself and does not re-arm, so due work never runs a leg here. Logged, so the opt-out shows.
		if (aCronObjectOff(this.env)) {
			await this.ctx.storage.deleteAlarm();
			console.log(JSON.stringify({ '@event': 'cron-off', m: 'cron-off', action: 'alarm-deleted' }));
			return;
		}
		// #1152: the build this alarm runs on, from this code's own BUILD_ID, before anything else (an abort below included):
		// /_cron-build reports it, so a readback is ok only once an alarm has run the deployed code.
		await this.ctx.storage.put(CRON_ALARM_BUILD_KEY, { build: BUILD_ID, at: Date.now() });
		// #837: the purge object runs only the purge block. No cron leg, no re-arm of the cron cadence. After the #1186
		// cron-off opt-out and the #1152 build record (cron-version.test.mjs), before armBeforeRun (alarm-arm.test.mjs).
		// No error leaves alarm() (#291); a .catch, not a try, so alarm-arm.test.mjs's source order holds.
		if (await this.ctx.storage.get(PURGE_ONLY_KEY)) {
			await this.sendDuePurge().catch((e) => console.log(JSON.stringify({ m: 'alarm', purgeOnlyError: String((e && e.message) || e).slice(0, 200) })));
			return;
		}
		// The next tick is armed FIRST (#291, alarm-arm.mjs armBeforeRun): a run killed below (an
		// isolate reset) still leaves a future alarm. A purge retry sets a sooner one, which replaces it.
		this.tickAt = await armBeforeRun(this.ctx.storage, Date.now(), Number((this.env && this.env.CRON_INTERVAL_MS) || 60000));
		// #1152: a tick from a newer (or other) Worker build. At the START of the leg (the next tick is armed above; nothing
		// is claimed yet; no PHP run in flight in this isolate), reset onto the deployed version: the next event starts the
		// new code. At most once per VERSION_ABORT_GAP_MS (a split deployment's ticks alternate builds: no flapping).
		const vp = await this.ctx.storage.get(CRON_VERSION_PENDING_KEY);
		if (vp && phpPending === 0 && cronVersionAbort({ own: BUILD_ID, tick: vp.build, lastAbortAt: await this.ctx.storage.get(CRON_VERSION_ABORT_KEY), now: Date.now() })) {
			await this.ctx.storage.put(CRON_VERSION_ABORT_KEY, Date.now());
			await this.ctx.storage.delete(CRON_VERSION_PENDING_KEY);
			console.log(JSON.stringify({ '@event': 'cron-version-abort', m: 'cron-version-abort', own: BUILD_ID, tick: vp.build }));
			this.ctx.abort('cron-version');
			return;
		}
		// No error leaves alarm() (#291): a throw spends the platform retry budget, and an object that
		// used it up got no alarm at all afterwards. The error is stored for /_purgestate instead.
		try {
			// #1057: this object's durable mail store (email-retry.mjs): its due retries go first, with no PHP, bounded
			// like the cron drain; a cron leg below that fails a send stores it here too (inCronLeg).
			mailState.objStorage = this.ctx.storage;
			mailState.inCronLeg = true;
			const drained = await boundedWait(mailRetryDrain(this.env, this.ctx.storage, stats).catch((e) => console.log(JSON.stringify({ m: 'email-retry', drainError: String((e && e.message) || e).slice(0, 160) }))), SEND_TIMEOUT_MS);
			// #1059: the next mail retry, so the idle back-off below never passes it (mailRetryArm only pulls sooner).
			this.mailNext = drained && drained !== TIMED_OUT ? drained.next : null;
			await this.alarmRun();
		} catch (e) {
			const rec = await recordAlarmFatal(this.ctx.storage, e, Date.now());
			console.log(JSON.stringify({ m: 'alarm', fatal: rec.error, count: rec.count }));
		} finally {
			mailState.inCronLeg = false;
		}
	}

	alarmRun() {
		return runRuntimeAlarm.call(this, runtimeAlarmContext);
	}

	// #390: is the cron leg idle? Reads the cron option and Action Scheduler's next pending action from this object's
	// database (the object's SQLite, Hyperdrive MySQL, or D1), with no PHP. Returns idleDecision plus what it read.
	async cronIdle(now) {
		const env = this.env;
		const st = (await this.ctx.storage.get(IDLE_KEY)) || { n: 0 };
		const p = tablePrefix(env);
		const q = async (sql) => {
			if (env.DB_IN_DO === 'on') return [...this.ctx.storage.sql.exec(sql).raw()];
			if (dbHandler && typeof dbHandler.oneShot === 'function') {
				const r = await dbHandler.oneShot(env, sql);
				if (!r || !r.ok) throw new Error(String((r && r.error) || 'no answer'));
				return r.rows || [];
			}
			if (env.DB) return (await env.DB.prepare(sql).raw()) || [];
			throw new Error('no database');
		};
		let wp = null;
		let as = { known: false };
		try {
			const r = await q(`SELECT option_value FROM ${p}options WHERE option_name = 'cron'`);
			wp = r.length ? wpCronState(String(r[0][0]), Math.floor(now / 1000)) : { due: false, next: null };
		} catch {
			wp = null;
		}
		try {
			const r = await q(`SELECT MIN(scheduled_date_gmt) FROM ${p}actionscheduler_actions WHERE status = 'pending'`);
			as = { known: true, next: r.length ? parseGmt(r[0][0]) : null };
		} catch (e) {
			// No Action Scheduler table (no WooCommerce): nothing pending. Any other error: unknown, so the leg runs.
			as = /no such table|doesn't exist|1146/i.test(String((e && e.message) || e)) ? { known: true, next: null } : { known: false };
		}
		const d = idleDecision({ now, intervalMs: Number(env.CRON_INTERVAL_MS || 60000), streak: Number(st.n) || 0, emailRush: false, wp, as, mailNext: this.mailNext, selfTick: cronSelfTickOn(env) });
		return { ...d, streak: Number(st.n) || 0, wp, as };
	}

	fetch(raw) {
		return fetchRuntimeObject.call(this, objectRequestContext, raw);
	}
}

// Which object serves a request. PHP_DO_POOL objects (default 1) share the
// load; each boots its own PHP. Spike endpoints (/_install, /_opcache-dump,
// /_last, /_mem) always go to php-0, so they see the runtime the tests used.
function phpObjectName(env, url) {
	// DB_IN_DO: the object IS the database, so there is one object.
	const pool = env.DB_IN_DO === 'on' ? 1 : Math.max(1, Math.floor(Number(env.PHP_DO_POOL || 1)));
	if (pool === 1 || url.pathname.startsWith('/_')) return 'php-0';
	return 'php-' + Math.floor(Math.random() * pool);
}

// Seconds a client waits after an overload 503. One object serves about 5
// uncached pages a second (docs/research/perf-dosql.md), so a full queue drains in
// seconds, not minutes.
const OVERLOAD_RETRY_AFTER_S = '5';

// The front Worker verifies a gated POST before it reaches the object (#351, turnstile.mjs). It
// returns the header value for the object, or null when the request is not a gated form or carries
// no token (its PHP gate then fails closed on its own). The token and the secret are never logged.
async function preverifyTurnstile(req, env, url) {
	const fields = turnstileEnabled(env) ? await readRouteFields(req) : null;
	const route = turnstileRoute(env, req.method, url, fields);
	if (!route) return null;
	const token = await readGatedToken(route, req.clone());
	if (!token) return { route, value: null, res: null };
	const t0 = Date.now();
	const res = await verifyToken(env.TURNSTILE_SECRET, token, req.headers.get('cf-connecting-ip') || '', {
		timeoutMs: turnstileTimeoutMs(env),
		expect: { hostname: siteHost(env.SITE_ORIGIN), action: TURNSTILE_ACTION },
	});
	console.log(JSON.stringify({ m: 'turnstile', where: 'front', route, success: res.success, codes: res.codes || [], error: res.error, tries: res.tries, ms: Date.now() - t0 }));
	return { route, value: encodeResult(res, token), res };
}

// #352: ask the object (a NEW isolate after a reset) what became of a request's frame. One subrequest, on
// the write-loss path only. null when it cannot answer: then the client gets today's message.
async function frameProbe(env, name, id) {
	return (await frameProbeRaw(env, name, id)).frame;
}
// bd1201 (#1580): { ok, frame }. ok is true only when the object ANSWERED (frame null then means "no frame row: the request
// wrote nothing"); a failed probe is ok false, which frameProbe flattens to null as before.
async function frameProbeRaw(env, name, id) {
	if (env.REQUEST_FRAMES !== 'on' || !id) return { ok: false, frame: null };
	try {
		const stub = env.PHP_RUNTIME.get(env.PHP_RUNTIME.idFromName(name), env.PHP_LOCATION ? { locationHint: env.PHP_LOCATION } : undefined);
		const r = await stub.fetch(new Request('https://php-object/_frame?id=' + encodeURIComponent(id)));
		const text = await r.text();
		let j = null;
		try { j = JSON.parse(text); } catch {}
		// The raw answer, so a null state is never a blind spot: status, the body keys, the frame or the reason.
		console.log(JSON.stringify({ m: 'frame-probe-raw', status: r.status, keys: j && typeof j === 'object' ? Object.keys(j) : null, frame: j ? j.frame ?? null : null, reason: j ? j.reason ?? null : null, body: j ? undefined : text.slice(0, 120) }));
		if (!r.ok) return { ok: false, frame: null };
		return { ok: Boolean(j && typeof j === 'object' && !j.reason), frame: (j && j.frame) || null }; // a reason (no undo log) is no proof
	} catch (e) {
		console.log(JSON.stringify({ m: 'frame-probe-raw', error: String((e && e.message) || e).slice(0, 200) }));
		return { ok: false, frame: null };
	}
}
// target (#296 (3), overflow): { name, hint, overflow: true } sends the request to that pool object
// instead of the PHP_IN_DO object. Without it, everything is as before.
// #708: the client sees the call id on every answer of the object path (review 5), so a client-seen 503 joins to its
// object lines. One id per client request (a retry keeps it). /_frame is the operator's own probe and is left as is.
async function toPhpObject(req, env, url, ctx, target = null) {
	const callId = (target && target.callId) || crypto.randomUUID();
	const r = await toPhpObjectCall(req, env, url, ctx, target, callId);
	return url.pathname === '/_frame' ? r : tagCallId(r, callId); // only an answer no cache keeps (review2 1)
}
async function toPhpObjectCall(req, env, url, ctx, target, callId) {
	const name = target ? target.name : phpObjectName(env, url);
	const hint = target ? target.hint : env.PHP_LOCATION;
	// #352: /_frame is the Worker's own probe of the object. A client gets 404; a spike-token holder gets the
	// frame of ?id= (the proof reads it; the request id is in the x-pf-req response header).
	const frameSpikeOk = await tokensEqual(req.headers.get('x-spike-token'), env.SPIKE_TOKEN);
	if (url.pathname === '/_frame' && frameSpikeOk) return Response.json({ frame: await frameProbe(env, name, url.searchParams.get('id') || '') }, { headers: { 'cache-control': 'no-store' } });
	if (url.pathname === '/_frame') return new Response('Not Found', { status: 404 });
	// #352: one id per client request (a retry keeps it), so the probe can ask for this request's frame.
	const pfReq = env.REQUEST_FRAMES === 'on' ? crypto.randomUUID() : null;
	// Turnstile (#351): verified here, before the object, so the object never waits on siteverify.
	const pre = await preverifyTurnstile(req, env, url);
	// The hint applies only when the object is made. D1's primary is in the
	// Chicago area; "enam" is Eastern North America.
	let t0 = Date.now();
	// A GET or HEAD that dies in an object reset (memory #335, or storage #398) is sent once more
	// (object-error.mjs fetchWithMemoryRetry); each attempt makes its own stub and request. A #605 no-answer on GET/HEAD/OPTIONS is retried once.
	// #605: if this attempt has not started answering within the deadline, abort it. Exempt
	// paths (install, import, sqlimport, cron) pass 0 and are not cut. 0 also means the
	// operator set OBJECT_CALL_DEADLINE_S=off.
	const objectDeadlineMs = objectCallExempt(url.pathname) ? 0 : objectCallDeadlineMs(env);
	// #708: a start-by per attempt: the object never starts a request it has not granted by then, so the deadline
	// above only ever catches a request that started. An exempt path never gets one (review 6).
	const startByQ = startByMs(env, objectDeadlineMs, { exempt: startByExempt(url.pathname) }); // review2 6: control paths too
	// #1352: new Request(req) disturbs the body, so a retry threw before the second
	// fetch. attemptRequest sends the same bytes on every attempt.
	const replay = await readRetryBody(req);
	const res = await fetchWithMemoryRetry(
		() => {
			const stub = env.PHP_RUNTIME.get(env.PHP_RUNTIME.idFromName(name), hint ? { locationHint: hint } : undefined);
			const ac = objectDeadlineMs > 0 ? new AbortController() : null;
			const fwd = attemptRequest(req, replay);
			// Only this Worker sets the Turnstile answer: a copy from the client is always dropped.
			setResultHeader(fwd.headers, pre && pre.value);
			// The same for the overflow mark (#296 (3)).
			fwd.headers.delete(OVERFLOW_HEADER);
			if (target && target.overflow) fwd.headers.set(OVERFLOW_HEADER, '1');
			fwd.headers.delete(OVERFLOW_BUSY_OK_HEADER);
			if (target && target.busyOk) fwd.headers.set(OVERFLOW_BUSY_OK_HEADER, '1');
			fwd.headers.set(ORIGIN_HEADER, siteOrigin(env, url));
			t0 = Date.now();
			fwd.headers.set(SENT_HEADER, String(t0));
			if (pfReq) fwd.headers.set('x-pf-req', pfReq);
			else fwd.headers.delete('x-pf-req');
			// #708: the call id, and this attempt's start-by or none (serve() already dropped any client copy).
			fwd.headers.set(CALL_HEADER, callId);
			if (startByQ > 0) fwd.headers.set(START_BY_HEADER, String(t0 + startByQ));
			else fwd.headers.delete(START_BY_HEADER);
			// The signal goes on the request that is sent. Headers are copied from fwd, which
			// already has the Turnstile answer and the other marks.
			const sent = ac ? new Request(fwd, { signal: ac.signal }) : fwd;
			return callPhpObject(stub, sent, {
				deadlineMs: objectDeadlineMs,
				controller: ac,
				method: req.method,
				objectName: name,
				json: wantsJson(url.pathname, url.search, req.headers.get('accept')),
				pfReq,
			});
		},
		req.method,
		async (e, a) => console.log(JSON.stringify({ m: isObjectCallDeadline(e) ? 'object-deadline-retry' : 'isolate-reset-retry', attempt: a, kind: classifyObjectError(e) || (isObjectCallDeadline(e) ? 'no-answer' : null), path: url.pathname, deadlineMs: e.deadlineMs || null, ...(await memIdOf(req, env)), error: String(e.message).slice(0, 200) })),
		// bd1201 (#1580): retry only a dead attempt that kept nothing: no frame (it never wrote), or a frame proven rolled back.
		// A frame the probe cannot read while frames are on is unknown, so it is not retried either.
		async () => {
			if (env.REQUEST_FRAMES !== 'on' || !pfReq) return true; // frames off: no proof is possible; today's retry
			const pr = await frameProbeRaw(env, name, pfReq);
			const fr = pr.frame;
			const ok = pr.ok && (fr === null || frameProvesRollback(fr));
			console.log(JSON.stringify({ m: 'retry-gate', answered: pr.ok, state: fr ? fr.state : null, points: fr ? fr.points : null, retry: ok, path: url.pathname }));
			return ok;
		},
	).catch((e) => {
		if (req.signal && req.signal.aborted) return { gone: true }; // #721: the caller disconnected (not an object error)
		throw e;
	});
	if (res.gone) {
		console.log(JSON.stringify({ m: 'disconnect', path: url.pathname, method: req.method, call: callId, writeLoss: disconnectAnswer(req.method).headers.get('x-write-loss') }));
		return disconnectAnswer(req.method);
	}
	if (res.deadline) {
		console.log(JSON.stringify({ m: 'object-deadline', path: url.pathname, method: req.method, deadlineMs: res.deadlineMs, attempts: res.attempts, call: callId, ...(await memIdOf(req, env)), answered: res.deadline.status }));
		return res.deadline;
	}
	const retried = res.attempts > 1;
	if (res.error) {
		const e = res.error;
		const kind = res.kind;
		// The object runs one PHP request at a time. Past its queue limit the
		// runtime refuses with "Durable Object is overloaded" (measured
		// 2026-11-05: 27 of 400 at 100 clients, docs/research/perf-dosql.md). Uncaught,
		// that was an exception and a bare 503 with no body. Answer it: a 503
		// the client can act on, never stored by the page cache in front of the
		// Worker (a cached error would reach readers after the queue drains).
		// An isolate memory reset also comes with e.overloaded set; it gets its own
		// header, x-isolate-reset: memory, not x-overloaded (#335, object-error.mjs).
		// A storage reset (#398) is a reset too: x-isolate-reset: storage, the same retry and the same
		// write-loss answer. A platform internal error (#976) is not a reset. On a method that may
		// have written it still takes the write-loss path (#1004): rows may already be saved, so
		// the client is not told to try again. GET, HEAD and OPTIONS keep the 503. Other errors
		// are thrown as before (fetchWithMemoryRetry rethrows them).
		const reset = isResetKind(kind);
		const tag = reset ? 'isolate-reset' : kind === 'internal' ? 'platform-internal' : 'overloaded';
		console.log(JSON.stringify({ m: tag, kind, path: url.pathname, retried, ...(await memIdOf(req, env)), call: callId, error: String(e.message).slice(0, 200) }));
		// A method that may have written (anything but GET, HEAD or OPTIONS) and died in a reset,
		// or in a platform internal error (#1004): its earlier writes may be saved (#350; #398 saw
		// a page create and a delete saved), so no 503 "try again" and never the dispatcher 502
		// (write-loss.mjs). The frame probe answers rolled back only when it proves rollback.
		if (objectErrorOutcome(kind, req.method, res.unsafe === true) === 'write-loss') {
			// #352: "nothing was saved" only when the object PROVES the frame rolled back.
			const fr = await frameProbe(env, name, pfReq);
			console.log(JSON.stringify({ m: 'frame-probe', phase: 'request-killed', state: fr ? fr.state : null, points: fr ? fr.points : null }));
			const wl = frameProvesRollback(fr) ? rolledBackResponse(wantsJson(url.pathname, url.search, req.headers.get('accept')), kind, fr.undone) : writeLossResponse('unknown', wantsJson(url.pathname, url.search, req.headers.get('accept')), kind);
			// #596: id is the operator perf id. answered is this response's status. PHP never answered here, so there is no phpStatus.
			console.log(JSON.stringify({ '@event': 'write-loss', m: 'write-loss', kind, method: req.method, path: url.pathname, failed: 'unknown', phase: 'request-killed', ...(await memIdOf(req, env)), call: callId, answered: wl.status }));
			wl.headers['x-php-object'] = name;
			if (pfReq) wl.headers['x-pf-req'] = pfReq; // the request id, for a spike-token /_frame read (#352)
			return new Response(wl.body, { status: wl.status, headers: wl.headers });
		}
		const headers = objectErrorHeaders(kind, name, OVERLOAD_RETRY_AFTER_S);
		if (retried) headers['x-isolate-retry'] = '1';
		const bodyText = reset
			? 'The site restarted. Please try again in a few seconds.\n'
			: kind === 'internal'
				? 'The site had an internal error. Please try again in a few seconds.\n'
				: 'The site is busy. Please try again in a few seconds.\n';
		return new Response(bodyText, {
			status: 503,
			headers,
		});
	}
	const r = res.r;
	// #352: the object answered write-loss itself (its storage failed after a reset, PHP ran on): the frame
	// was left open in storage; ask the new isolate whether it was rolled back.
	if (pfReq && frontProbesAnswer(r.status, r.headers)) { // #1631: a refused write or read keeps its own answer
		const fr = await frameProbe(env, name, pfReq);
		console.log(JSON.stringify({ m: 'frame-probe', phase: 'object-answered', state: fr ? fr.state : null, points: fr ? fr.points : null }));
		if (frameProvesRollback(fr)) {
			const rb = rolledBackResponse(wantsJson(url.pathname, url.search, req.headers.get('accept')), lossKindOf(r.headers), fr.undone); // #1617: carry the object's kind through, never relabel an internal loss as memory
			rb.headers['x-php-object'] = name;
			if (pfReq) rb.headers['x-pf-req'] = pfReq;
			return new Response(rb.body, { status: rb.status, headers: rb.headers });
		}
	}
	const out = new Response(r.body, r);
	out.headers.set('x-php-object', name);
	// A Store API checkout refused because the verifier was unreachable: nothing was written, so
	// the client may retry (#351).
	const ra = retryAfterFor(pre && pre.route, pre && pre.res, out.status);
	if (ra) out.headers.set('retry-after', ra);
	// The answer came from the retry after a memory reset (#335): the instrument for the A/B.
	if (retried) out.headers.set('x-isolate-retry', '1');
	// Wall time from the Worker to the object and back, PHP time included.
	const objectMs = Date.now() - t0;
	out.headers.set('x-object-ms', String(objectMs));
	// Server-Timing (docs/research/perf-dosql.md): object = the Worker's own wall time
	// for the object (its clock moves at this I/O); the rest is from the object.
	try {
		const p = JSON.parse(out.headers.get('x-perf') || '{}');
		const q = JSON.parse(out.headers.get('x-perf-queue') || '{}');
		const t = [`object;dur=${objectMs}`];
		if (q.inboxMs !== undefined && q.inboxMs !== null) t.push(`inbox;dur=${q.inboxMs}`);
		if (q.waitMs !== undefined) t.push(`queue;dur=${q.waitMs};desc="ahead ${q.ahead}"`);
		if (q.inMs !== undefined && q.inboxMs !== undefined && q.inboxMs !== null) t.push(`in;dur=${q.inMs}`, `outbox;dur=${objectMs - q.inboxMs - q.inMs}`);
		if (p.bootWaitMs !== undefined) t.push(`boot;dur=${p.bootWaitMs};desc="boot ${p.boot}"`);
		t.push(...serverTimingPhp(p)); // #716: php is wall time at I/O points, not CPU (the desc says so)
		out.headers.set('server-timing', t.join(', '));
		out.headers.set('x-perf-worker', JSON.stringify({ colo: (req.cf && req.cf.colo) || null, iso: ISOLATE_ID }));
	} catch {}
	return out;
}

const site = {
	// Every answer passes through here, so the performance headers leave only on a request that
	// may see them (perf-headers.mjs), whichever branch of serve() built the response.
	async fetch(req, env, ctx) {
		// Never store operator responses at the edge (perf-headers.mjs operatorNoStore).
		// #1328: a busy 503 for a request that misses a stored copy (a WP cookie on a cacheable URL) is a 429, or the edge
		// would serve that copy STALE in its place (page-copy.mjs busyAnswerFor).
		return operatorNoStore(scrubPerfHeaders(busyAnswerFor(req, new URL(req.url), env, await this.serve(req, env, ctx)), await perfHeadersAllowed(req, env)), req);
	},
	async serve(req, env, ctx) {
		ENV = env;
		// #708 review 8: only this Worker sets the start-by and the call id. A client copy is dropped on EVERY path
		// (the object path, and this Worker's own PHP, where WordPress would see HTTP_X_PF_*).
		if (req.headers.has(START_BY_HEADER) || req.headers.has(CALL_HEADER)) {
			req = new Request(req);
			req.headers.delete(START_BY_HEADER);
			req.headers.delete(CALL_HEADER);
		}
		const url = new URL(req.url);
		if (url.pathname === '/_ping') return new Response('ok');
		// Approach A's MySQL connection lives one PHP run, inside the PHP lock (#1087, db-lifecycle.mjs withDbRun). A reset
		// here, outside the lock, nulled the socket of a run still executing in another context.
		// Spike endpoints need the SPIKE_TOKEN secret when it is set (always on a deploy).
		// #1258: b-dosql and b-do forward to the object. Approach A runs here. Unset stays the 404 below.
		if (url.pathname === '/_pf/wp-cli' && env.WP_CLI_ENDPOINT === 'on') {
			const { serveWpCli } = await import('./wp-cli-endpoint.mjs');
			return serveWpCli(req, env, {
				forward: (r) => toPhpObject(r, env, url, ctx),
				runCli: (argv, ctl) => runSiteWpCli(argv, ctl, siteOrigin(env, url), wpCliRuntime),
			});
		}
		// #394 L1: the OPcache boot packs live under /_pf/ in the static assets. They hold compiled PHP of
		// the site's code, so no request may read them; only the object fetches them, through the binding.
		if (url.pathname.startsWith('/_pf/')) return new Response('Not Found', { status: 404 });
		// The scheduled snapshot (#533): the dispatcher's cron calls it with SNAPSHOT_TOKEN (db-snapshot.mjs),
		// so it is gated by that key, not by SPIKE_TOKEN, and goes to the object, which is the database.
		if (url.pathname === SNAPSHOT_PATH) {
			const gate = await snapshotGate(req, env);
			if (gate !== 'ok') return gateResponse(gate);
			if (env.PHP_IN_DO !== 'on' || !env.PHP_RUNTIME) return Response.json({ ok: false, error: 'no-object' }, { status: 409 });
			return toPhpObject(req, env, url, ctx);
		}
		const spikeOk = await tokensEqual(req.headers.get('x-spike-token'), env.SPIKE_TOKEN);
		if (url.pathname.startsWith('/_') && !spikeOk) return new Response('forbidden', { status: 403 });
		// #1152: the Worker's build and the cron object's (its /_build answers from the object's own code), so a deploy can
		// tell whether the cron object moved to the new version. Spike token (the gate above).
		if (url.pathname === CRON_BUILD_PATH) {
			if (!approachACronEnabled(env) || !env.PHP_RUNTIME) return Response.json({ worker: BUILD_ID, cron: null, why: 'no A_CRON cron object' }, { headers: { 'cache-control': 'no-store' } });
			const stub = env.PHP_RUNTIME.get(env.PHP_RUNTIME.idFromName(CRON_OBJECT_NAME));
			let cron = null;
			let alarm = null;
			let alarmAt = null;
			try {
				const r = await stub.fetch(new Request('https://do.internal/_build', { headers: { 'x-spike-token': env.SPIKE_TOKEN, 'x-wp-public-origin': siteOrigin(env, url) } }));
				const j = await r.json();
				cron = j && typeof j.build === 'string' ? j.build : null;
				alarm = j && typeof j.alarmBuild === 'string' ? j.alarmBuild : null;
				alarmAt = j && Number.isFinite(j.alarmAt) ? j.alarmAt : null;
			} catch { cron = null; }
			return Response.json({ worker: BUILD_ID, cron, alarm, alarmAt, state: cronBuildState({ worker: BUILD_ID, cron, alarm }), same: cronBuildState({ worker: BUILD_ID, cron, alarm }) === 'ok' }, { headers: { 'cache-control': 'no-store' } });
		}
		// #1360: pull the cron object's alarm in to now. The route sets the alarm only; the object's own alarm runs the tick.
		// Spike token: the /_ gate above. Cron off: answer that and do not call the object. A second call is a no-op (pullIn).
		if (url.pathname === CRON_WAKE_PATH) {
			if (req.method !== 'POST') return new Response('method', { status: 405 });
			if (cronWakeRoute(env) !== 'wake') return Response.json({ ok: false, cron: 'off' }, { headers: { 'cache-control': 'no-store' } });
			const stub = env.PHP_RUNTIME.get(env.PHP_RUNTIME.idFromName(CRON_OBJECT_NAME));
			const r = await stub.fetch(new Request(`https://do.internal${CRON_WAKE_PATH}`, {
				method: 'POST',
				headers: { 'x-spike-token': env.SPIKE_TOKEN, [CRON_WAKE_HEADER]: '1', 'x-wp-public-origin': siteOrigin(env, url) },
			}));
			const out = new Response(r.body, r);
			out.headers.set('cache-control', 'no-store');
			return out;
		}
		if (env.MEDIA && (req.method === 'GET' || req.method === 'HEAD') && url.pathname.startsWith('/wp-content/uploads/')) return serveUpload(req, env, url);
		// Signed invoice PDF download (issue #227). The Worker verifies the HMAC the
		// browserRender op minted and streams the PDF from R2; PHP never holds the secret.
		if (env.MEDIA && env.INVOICE_TOKEN && (req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/skyphusion-invoice') return serveInvoice(req, env, url);
		// Static files (build/public) never reach this code (#412). The asset router serves them
		// BEFORE the Worker runs, on a WfP site (measured on ggc.sh 2026-11-13, and the WfP static
		// assets page) and on every spike env and deploy.sh site alike. The Worker sees only a miss,
		// or a run_worker_first path (only /_pf/*, refused above). So a gateway asset lookup here
		// could only miss again; it was removed. The ASSETS binding exists only so the object can
		// fetch the OPcache boot packs (#394 L1): a WfP site has it only with OPCACHE_SPLIT=1.
		// XML-RPC lets one request try many passwords (system.multicall). Off unless XMLRPC=on.
		if (xmlrpcOff(req.url, env)) return new Response('XML-RPC is off', { status: 403 });
		const maxBody = env.MEDIA && isMediaUpload(req, url) ? Number(env.MAX_UPLOAD_BYTES || MAX_UPLOAD_BYTES) : Number(env.MAX_BODY_BYTES || MAX_BODY_BYTES);
		if (Number(req.headers.get('content-length') || 0) > maxBody) return new Response('request body too large', { status: 413 });
		// WordPress serves no WebSockets. PHP's socket layer opens them to the site
		// itself (during /_install, measured 2026-11-05), and such a request must
		// never reach PHP: it booted a runtime with a wrong origin. This holds for
		// every variant: in variant a (PHP in the Worker) such a request booted the
		// runtime right after /_install with the origin http://127.0.0.1:<port>,
		// while the site is http://localhost:<port>, so every page linked to
		// 127.0.0.1 (2026-11-06, tests/a2/opcache-diag.sh, issue #50).
		if (req.headers.get('upgrade')) {
			console.log(JSON.stringify({ m: 'ws-refused', host: req.headers.get('host'), path: url.pathname }));
			return new Response('WebSocket is not served', { status: 426 });
		}
		// Import a MySQL dump (issue #31): variant a, where dbHandler is the MySQL
		// bridge. With PHP_IN_DO=on that bridge lives in the PhpRuntime isolate
		// (index-a-lean.js), so the request goes there (#551). Every other variant
		// gets the 404 of sql-import.js. A missing object binding is the same 500
		// as every other PHP_IN_DO request.
		if (url.pathname === '/_sqlimport') {
			if (env.PHP_IN_DO === 'on') {
				return env.PHP_RUNTIME ? toPhpObject(req, env, url, ctx) : new Response('PHP_IN_DO=on needs the PHP_RUNTIME Durable Object binding', { status: 500 });
			}
			// #1478, #1498 (sqlimport-route.mjs): replace=1 is refused with a 409 (keyed on the HYPERDRIVE binding a real
			// kind a site has, not on PHP_IN_DO); the import runs under the PHP lock (withPhp's withDbRun), on a
			// connection of its own that ends with the request.
			return serveSqlImport(req, env, url, dbHandler, (fn) => withPhp(fn, { tag: 'sqlimport' }), sqlImport);
		}
		// The cache versions table and its triggers (#296 (2), cache-versions.mjs): approach A only.
		// op=status (default), install (all or nothing; versioned false when the provider cannot make
		// triggers) or remove. Spike-gated like every /_ path above. It works with the flag off too, so
		// the schema is installed and read back before OBJECT_CACHE_VERSIONS=on is deployed.
		if (url.pathname === '/_ocversions') {
			if (!dbHandler || env.PHP_IN_DO === 'on') return new Response('approach A only', { status: 404 });
			const op = url.searchParams.get('op') || 'status';
			if (!['status', 'install', 'remove'].includes(op)) return new Response('op is status, install or remove', { status: 400 });
			if (op !== 'status' && req.method !== 'POST') return new Response('install and remove need POST', { status: 405 });
			const q = (sql) => dbHandler.query(env, { mysql: sql });
			const out = await withPhp(() => cacheVersions[op](q, tablePrefix(env))); // #1087: under the lock, its own connection
			if (op !== 'status') versionsGuard.reset(); // #1720: install or remove changes the answer
			// #1840: the site's own flag, so deploy/doctor --check judges a no-table answer against the site, not a default.
			return Response.json({ ...out, objectCacheVersions: env.OBJECT_CACHE_VERSIONS === 'on' ? 'on' : 'off' }, { status: out.ok ? 200 : 500 });
		}
		// The page version counter and its triggers (#296 step 1, page-versions.mjs): approach A only.
		// op=status (default), install (all or nothing; versioned false when the provider cannot make
		// triggers) or remove. Spike-gated like every /_ path above. It works with the flag off too, so
		// the schema can be installed and checked before PAGE_CACHE_VERSIONS=on is deployed.
		if (url.pathname === '/_pcversions') {
			if (!dbHandler || env.PHP_IN_DO === 'on') return new Response('approach A only', { status: 404 });
			const op = url.searchParams.get('op') || 'status';
			if (!['status', 'install', 'remove'].includes(op)) return new Response('op is status, install or remove', { status: 400 });
			if (op !== 'status' && req.method !== 'POST') return new Response('install and remove need POST', { status: 405 });
			const q = (sql) => dbHandler.query(env, { mysql: sql });
			const out = await withPhp(() => pageVersions[op](q, tablePrefix(env))); // #1087: under the lock, its own connection
			return Response.json(out, { status: out.ok ? 200 : 500 });
		}
		// PHP in a Durable Object (PHP_IN_DO=on, issue #28): every request that
		// needs PHP goes to the object, including /_d1ping (D1 as PHP sees it).
		// DB_IN_DO needs the object; without it the Worker would use D1 silently.
		if (env.DB_IN_DO === 'on' && env.PHP_IN_DO !== 'on') return new Response('DB_IN_DO=on needs PHP_IN_DO=on', { status: 500 });
		// Without the binding, fail: a silent fallback would run PHP in the Worker.
		if (env.PHP_IN_DO === 'on') {
			if (!env.PHP_RUNTIME) return new Response('PHP_IN_DO=on needs the PHP_RUNTIME Durable Object binding', { status: 500 });
			// #962: forward a lookup after a short beat so the templates list
			// sent with it reaches the object first.
			const forwardYield = templateLookupForwardYield(req.method, url);
			if (forwardYield) await new Promise((resolve) => setTimeout(resolve, forwardYield));
			return toPhpObject(req, env, url, ctx);
		}
		// Spike: time N sequential D1 statements from where this Worker runs.
		if (url.pathname === '/_d1ping') return d1ping(req, env, url, ctx, dbHandler, withPhp);
		// #296 (3): a request that would WAIT here (this isolate busy, the queue at the depth) runs on a pool
		// object instead, before it has run. Wherever PHP runs in this Worker with the database outside the
		// object (approach A; also a D1 Worker, which is how it is tested locally), with the binding.
		const ovs = overflowSettings(env);
		// #1277 probe (off unless PLACEMENT_PROBE_KEY): the object arms render on a pool object, with the pool's hint.
		const objProbe = probeArm(req, env);
		if ((objProbe === 'object' || objProbe === 'object-new') && env.PHP_RUNTIME && env.PHP_IN_DO !== 'on' && env.DB_IN_DO !== 'on') {
			return toPhpObject(req, env, url, ctx, { name: objProbe === 'object' ? overflowName(0) : probeObjectName(env), hint: ovs.hint, overflow: true, callId: crypto.randomUUID() });
		}
		let ovCall = null; // #1101: the overflow call id, when this request was offered to the pool first
		// Uploads never move: media uploads, and any request whose declared body is over 1 MiB (the Font Library, #591).
		const ovUpload = isMediaUpload(req, url) || Number(req.headers.get('content-length') || 0) > OVERFLOW_MAX_BODY;
		if (ovs.on && env.PHP_RUNTIME && env.PHP_IN_DO !== 'on' && env.DB_IN_DO !== 'on' && (shouldOverflow(ovs, { running: phpLock.running, waiting: phpLock.waiting }, url, ovUpload) || overflowHeldToPool(ovs, ovHeld, runtimeLive(), url, ovUpload))) {
			// #714: at the cap, refuse before anything is forwarded: a fast, retry-safe 503 that never ran.
			if (overHeld(ovs, ovHeld)) {
				console.log(JSON.stringify({ m: 'php-lock', iso: ISOLATE_ID, event: 'overflow-capped', held: ovHeld, max: ovs.maxHeld }));
				return overflowCapResponse();
			}
			const picker = ovPickerFor(ovs.pool);
			const callId = crypto.randomUUID(); // #708: one id for this request across its choices
			ovCall = callId; // #1101: kept if the request falls through to run here
			ovHeld++;
			// #714 measurement: with MEM_LEDGER=on, what this isolate holds while it forwards (the ledger is otherwise taken
			// only in handle(), which a forwarded request never calls here).
			if (env.MEM_LEDGER === 'on') console.log(JSON.stringify({ m: 'mem-ledger', ...ledgerSnapshot('overflow-held'), held: ovHeld }));
			try {
			// #296 (3)(c), PHP_OVERFLOW_BUSY=on (default off): a retry-safe request asks the object to answer busy instead
			// of queueing; it then tries the second choice, then runs here. A Turnstile-gated request is verified once at
			// the front, so it is sent once. With busy off, each request goes to one choice and may queue in the object.
			const busyFields = turnstileEnabled(env) ? await readRouteFields(req) : null;
			const busyOk = ovs.busy && !turnstileRoute(env, req.method, url, busyFields);
			const choices = busyOk ? picker.pickTwo() : [picker.pick()];
			for (const i of choices) {
				picker.start(i);
				console.log(JSON.stringify({ m: 'php-lock', iso: ISOLATE_ID, event: 'overflow', obj: overflowName(i), running: phpLock.running, waiting: phpLock.waiting, inflight: picker.inflight(i), call: callId }));
				let r;
				try {
					// A copy per attempt: a busy answer leaves the original request (and its body) unread for the next one.
					r = await toPhpObject(busyOk ? req.clone() : req, env, url, ctx, { name: overflowName(i), hint: ovs.hint, overflow: true, busyOk, callId });
				} finally {
					picker.end(i);
				}
				if (busyOk && r.status === 503 && r.headers.get('x-php-busy') === '1') {
					console.log(JSON.stringify({ m: 'php-lock', iso: ISOLATE_ID, event: 'overflow-busy', obj: overflowName(i) }));
					continue;
				}
				r.headers.set('x-php-overflow', overflowName(i));
				// The object handed a content change's purge back (x-cache-purge: front): this Worker owns the page cache.
				if (r.headers.get('x-cache-purge') === 'front') schedulePurge(ctx, ENV, purge);
				return r;
			}
			} finally {
				ovHeld--;
			}
			// Both choices were busy: run here, as without overflow (the request has not run anywhere), unless this
			// isolate still holds other overflowed requests (#714: a booted runtime beside held waiters exceeded memory).
			if (overflowHeldBlocksLocal(ovs, ovHeld, runtimeLive())) {
				console.log(JSON.stringify({ m: 'php-lock', iso: ISOLATE_ID, event: 'overflow-held-block', held: ovHeld, call: callId }));
				return overflowHeldBlockResponse();
			}
			console.log(JSON.stringify({ m: 'php-lock', iso: ISOLATE_ID, event: 'overflow-local', running: phpLock.running, waiting: phpLock.waiting, call: callId })); // review2 8 (callId is always set here)
		}
		if (overflowHeldBlocksLocal(ovs, ovHeld, runtimeLive()) && !url.pathname.startsWith('/_') && !ovUpload) {
			console.log(JSON.stringify({ m: 'php-lock', iso: ISOLATE_ID, event: 'overflow-held-block', held: ovHeld }));
			return overflowHeldBlockResponse();
		}
		// #962: same beat as the object, for a Worker that runs PHP itself.
		const workerLookupYield = templateLookupYield(req.method, url, phpLock);
		if (workerLookupYield) await new Promise((resolve) => setTimeout(resolve, workerLookupYield));
		// #1101: approach A's local run has a call id too, on the lock lines, the error lines and the answer (x-pf-call).
		const callId = ovCall || crypto.randomUUID(); // #1101
		const lockT0 = Date.now();
		const workerRun = await withPhp(() => withRunCall(callId, () => handle(req, env, url, spikeOk, maxBody, ctx), Date.now() - lockT0), { shedMs: phpShedMs(env, false), priority: templateQueuePriority(req.method, url), staleAction: 'shed', tag: { call: callId } }); // #1060
		return tagCallId(workerRun === PHP_SHED ? phpShedResponse() : workerRun, callId);
	},
};

// The cached entrypoint (wrangler.toml: exports.Pages.cache). It gets only what
// pageCacheRoute() lets through, with no Cookie header.
export class Pages extends WorkerEntrypoint {
	async fetch(req) {
		probeTrace(req, 'pages', { iso: ISOLATE_ID });
		// #1170 lever: an engine self-hop asked for the cached copy ONLY. Reaching code means a miss: answer it now, never
		// render here (this isolate's PHP is held by the request that asked). A hit never reaches this line.
		if (req.headers.get(SELF_CACHE_ONLY_HEADER) === '1') return selfCacheMissResponse();
		// #296 step 1: the page version is part of the cache key only; WordPress never sees it.
		if (pageVersions.pageVersionsOn(this.env, dbHandler)) req = pageVersions.stripPcv(req);
		const probe = probeArm(req, this.env); // #1277 probe, explained below
		const probeColo = probe === 'pages' || probe === 'loop' ? await traceColo(fetch) : null;
		const r = probe !== 'loop' ? await site.fetch(req, this.env, this.ctx) : await this.ctx.exports.default.fetch(renderRequest(req, this.env.PLACEMENT_PROBE_KEY));
		// So a test can see which entrypoint answered (the gateway sets nothing).
		const out = new Response(r.body, r);
		out.headers.set('x-entrypoint', 'pages');
		// #628: when PHP rendered this answer. A cached copy keeps it (page-stamp.mjs).
		stampRendered(out.headers);
		// An operator request (it carries the token header) may be answered with the performance
		// headers; never let the edge cache keep that copy for the next visitor. cache-control alone
		// was not enough: the edge obeys cloudflare-cdn-cache-control over it (perf-headers.mjs).
		if (isOperatorRequest(req)) noStoreAnywhere(out.headers);
		// #1277 probe: pages rendered here as today, loop handed the render to the gateway's fetch handler (above). The
		// answer says where each side ran, and is never stored.
		if (probeColo) {
			out.headers.set('x-pf-probe-arm', probe);
			out.headers.set('x-pf-probe-colo-pages', probeColo);
			noStoreAnywhere(out.headers);
			console.log(JSON.stringify({ m: 'placement-probe', at: 'pages', arm: probe, colo: probeColo, id: req.headers.get('x-perf-id') || undefined }));
		}
		return out;
	}
	// An RPC method, so not cached. A purge reaches only the cache of the
	// entrypoint that calls it, so the purge of the page cache runs here.
	async purge(tags) {
		if (!this.ctx.cache) return { ok: false, error: NO_CACHE_API }; // purge-state.mjs drops only this (#699)
		const r = await this.ctx.cache.purge({ tags });
		return { ok: !!(r && r.success !== false), errors: (r && r.errors) || [] };
	}
}

// The gateway (not cached). A request that pageCacheRoute() accepts goes to
// Pages without its Cookie header; every other request runs here.
export default {
	async fetch(req, env, ctx) {
		probeTrace(req, 'gateway', { iso: ISOLATE_ID }); // #1328: link one request's events (probe-trace.mjs)
		const url = new URL(req.url);
		// #855: the cron tick is Worker to PhpRuntime only, never a public URL.
		if (url.pathname === CRON_TICK_PATH) return new Response('Not Found', { status: 404 });
		if (url.pathname === MAIL_RETRY_PATH) return new Response('Not Found', { status: 404 }); // #1057: internal only
		if (url.pathname === EMAIL_DUE_PATH) return new Response('Not Found', { status: 404 }); // #1215: internal only
		// #1310 self-tick kick: no Cron Trigger fires here (CRON_SELF_TICK=on, a WfP user Worker), so this isolate's first
		// site request sends the cron object the same tick scheduled() sends: the first arm, the origin, the build (#1152)
		// and the watchdog re-arm. Once per isolate; the flag is set first, so a failed send is not retried per request.
		// An engine path (/_ping, /_install) never kicks: a leg must not start against a half-installed database (#185).
		if (cronSelfTickOn(env) && !selfTickKicked && !url.pathname.startsWith('/_')) {
			selfTickKicked = true;
			approachACronScheduled({ cron: 'self-tick', scheduledTime: Date.now() }, env, ctx, siteOrigin, BUILD_ID).catch((e) => console.log(JSON.stringify({ m: 'cron', selfTickError: String((e && e.message) || e).slice(0, 160) })));
		}
		// #752: the PHP object's start-by tick lands here, FIRST: a cheap 204, before the page cache and any object call.
		if (url.pathname === TICK_PATH) return tickResponse();
		// #1700: the admin scripts, in any spelling of the path, and (gate on) only with a valid Access token. Before the page
		// cache, the object and PHP: access-gate.mjs.
		// @admin-gate-begin
		const adminRefused = await adminGate(req, env);
		if (adminRefused) return adminRefused;
		// @admin-gate-end
		kickPurge(ctx, ENV, purge); // #837
		// #912: //checkout-link is the home page. Merge the slash and redirect.
		// #1005: GET, HEAD and OPTIONS only. A 301 on any other method is followed as GET and the body is lost.
		const merged = collapsedSlashRedirect(req.url, req.method);
		if (merged) return Response.redirect(merged, 301);
		// #1277 probe (off unless PLACEMENT_PROBE_KEY; placement-probe.mjs): direct (the control) and render (Pages' loop arm)
		// skip the page cache (pageCacheRoute) and render below, in this placed fetch handler. Never stored.
		const probe = probeArm(req, env);
		const probeColo = probe === 'direct' || probe === 'render' ? await traceColo(fetch) : null;
		let pcvMissed = false;
		if (pageCacheRoute(req, url, env)) {
			const h = new Headers(req.headers);
			h.delete('cookie');
			h.delete('authorization');
			h.delete(SELF_CACHE_ONLY_HEADER); // #1170: only the engine's own self-hop sends it
			// #296 step 1: with PAGE_CACHE_VERSIONS=on the version is SET on the URL (the cache key); a
			// failed read gives null, and the request is served below, uncached.
			const pages = pageVersions.pageVersionsOn(env, dbHandler) ? await versionedPagesRequest(req, h, env, dbHandler) : new Request(req, { headers: h });
			if (pages) return ctx.exports.Pages.fetch(pages);
			pcvMissed = true;
		}
		// pq1210 (#2099, TM-PQ1210-4): requests in the PHP path of this isolate (queued for the lock included), for the clock-tick record. Down in a finally.
		let r;
		fetchesInFlight++;
		try { r = await site.fetch(req, env, ctx); } finally { fetchesInFlight--; }
		if (probeColo) {
			const pout = new Response(r.body, r);
			pout.headers.set('x-pf-probe-arm', probe);
			pout.headers.set('x-pf-probe-colo-render', probeColo);
			noStoreAnywhere(pout.headers);
			console.log(JSON.stringify({ m: 'placement-probe', at: 'gateway', arm: probe, colo: probeColo, id: req.headers.get('x-perf-id') || undefined }));
			return pout;
		}
		if (!pcvMissed) return r;
		// Served without a version: no cache in front (a zone cache on a custom domain) may keep it.
		const out = new Response(r.body, r);
		noStoreAnywhere(out.headers);
		return out;
	},
	async queue(batch, env, ctx) {
		ENV = env; // moved here from consumeEmailQueue (#1996): the consumer takes env as a parameter
		return consumeEmailQueue(batch, env, stats);
	},
	async scheduled(event, env, ctx) {
		return approachACronScheduled(event, env, ctx, siteOrigin, BUILD_ID);
	},
};

// These entry points use live bindings from the Worker, including across awaits.
const phpRequestContext = {
	ENGINE_RECYCLE_MIB, BUNDLE_BUFFERS, OPCACHE_BOOT, OPCACHE_REMOTE, SITE_REMOTE, dbState, oc,
	versionsGuard, stats, rt, reuseActive, dropRuntime, dropRuntimeIdle, memIdOf, sqlMeter,
	heapSnap, HEAP_PHP_PROBE, ledgerSnapshot, ledgerLog, ISOLATE_ID, siteOrigin, callTag,
	trimStats, lfs, packs, cronCtx, boot, r2State, purge, mailState, deleteFrameR2, opcacheMark,
	opcacheStats,
	get recycleRefusedLogged() { return recycleRefusedLogged; },
	set recycleRefusedLogged(value) { recycleRefusedLogged = value; },
	get ENV() { return ENV; },
	get dbHandler() { return dbHandler; },
	get lastMemTrace() { return lastMemTrace; },
	set lastMemTrace(value) { lastMemTrace = value; },
	get lastR2Trace() { return lastR2Trace; },
	set lastR2Trace(value) { lastR2Trace = value; },
	get ledgerActive() { return ledgerActive; },
	set ledgerActive(value) { ledgerActive = value; },
	get qtrace() { return qtrace; },
	set qtrace(value) { qtrace = value; },
	get dbClockCur() { return dbClockCur; },
	set dbClockCur(value) { dbClockCur = value; },
	get fetchesInFlight() { return fetchesInFlight; },
	get ledgerId() { return ledgerId; },
	set ledgerId(value) { ledgerId = value; },
	get ledgerFailLogged() { return ledgerFailLogged; },
	set ledgerFailLogged(value) { ledgerFailLogged = value; },
	get ledgerInfl0() { return ledgerInfl0; },
	set ledgerInfl0(value) { ledgerInfl0 = value; },
	get heapOk() { return heapOk; },
	set heapOk(value) { heapOk = value; },
	get isolateStart() { return isolateStart; },
	set isolateStart(value) { isolateStart = value; },
	get runtimeDrops() { return runtimeDrops; },
	set runtimeDrops(value) { runtimeDrops = value; },
	get runEpoch() { return runEpoch; },
	get runLockWaitMs() { return runLockWaitMs; },
	get resetFailTotal() { return resetFailTotal; },
	get failureSeq() { return failureSeq; },
};

const objectRequestContext = {
	sqlImport, PHP_ENGINE, ENGINE_RECYCLE_MIB, BUILD_ID, dbState, fault, WRITE_LOSS_EVENT, oc,
	stats, dropRuntime, memIdOf, ledgerSnapshot, headroomLedger, ISOLATE_ID, siteOrigin, phpLock,
	phpShedMs, runEndedResponse, withPhp, packs, turnstileSlot, wpCliRuntime, r2State, mailState,
	PURGE_STATE_KEY, ORIGIN_KEY, deleteFrameR2, undo, SENT_HEADER, ORIGIN_HEADER, OVERFLOW_HEADER,
	OVERFLOW_BUSY_OK_HEADER, handle,
	get ENV() { return ENV; },
	set ENV(value) { ENV = value; },
	get dbHandler() { return dbHandler; },
	get phpPending() { return phpPending; },
	set phpPending(value) { phpPending = value; },
	get lastSpikeEndAt() { return lastSpikeEndAt; },
	set lastSpikeEndAt(value) { lastSpikeEndAt = value; },
	get runEpoch() { return runEpoch; },
	get lastOrigin() { return lastOrigin; },
	set lastOrigin(value) { lastOrigin = value; },
};

const runtimeAlarmContext = {
	dbState, stats, rt, dropRuntime, sqlMeter, ledgerLog, SPIKE_CRON_GRACE_MS, lfs, cronCtx, boot,
	mailState, PURGE_STATE_KEY, ORIGIN_KEY, deleteFrameR2, undo,
	get ENV() { return ENV; },
	set ENV(value) { ENV = value; },
	get ledgerActive() { return ledgerActive; },
	set ledgerActive(value) { ledgerActive = value; },
	get dbClockCur() { return dbClockCur; },
	set dbClockCur(value) { dbClockCur = value; },
	get ledgerId() { return ledgerId; },
	set ledgerId(value) { ledgerId = value; },
	get ledgerFailLogged() { return ledgerFailLogged; },
	set ledgerFailLogged(value) { ledgerFailLogged = value; },
	get ledgerInfl0() { return ledgerInfl0; },
	set ledgerInfl0(value) { ledgerInfl0 = value; },
	get heapOk() { return heapOk; },
	set heapOk(value) { heapOk = value; },
	get phpPending() { return phpPending; },
	get lastSpikeEndAt() { return lastSpikeEndAt; },
	get resetFailTotal() { return resetFailTotal; },
	get lastOrigin() { return lastOrigin; },
};

const phpMessageContext = {
	dbState, fault, oc, versionsGuard, stats, rt, MEM_ID_RE, sqlMeter, dbClockOff, heapSnap,
	ledgerLog, ISOLATE_ID, phpLock, noteFailure, cron, turnstileSlot, r2State, purge, mailState,
	httpContext, undo,
	get ENV() { return ENV; },
	get dbHandler() { return dbHandler; },
	get lastMemTrace() { return lastMemTrace; },
	set lastMemTrace(value) { lastMemTrace = value; },
	get lastR2Trace() { return lastR2Trace; },
	set lastR2Trace(value) { lastR2Trace = value; },
	get ledgerActive() { return ledgerActive; },
	get qtrace() { return qtrace; },
	get dbClockCur() { return dbClockCur; },
	get ledgerFailLogged() { return ledgerFailLogged; },
	set ledgerFailLogged(value) { ledgerFailLogged = value; },
	get heapOk() { return heapOk; },
	get runEpoch() { return runEpoch; },
	get runCallId() { return runCallId; },
};

// #598 / #603: the ONE conversion of a refused boot into the known 503, for every route and both callers (the object
// and the Worker, variant a). A cron leg converts its own into a deferral (alarmRun).
async function handle(req, env, url, spikeOk, maxBody, ctx) {
	return withBootRefusal(() => handleInner(phpRequestContext, req, env, url, spikeOk, maxBody, ctx));
}
