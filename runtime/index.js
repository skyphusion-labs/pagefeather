// Spike B2: WordPress in a Worker, database on D1.
import { readerFallbackReason } from './object-error.mjs';
import { refreshImage, ReaderBudgetError, UnsupportedReaderSchemaError, discardReplicaJournalIfPresent, previousRetirement, takeReader, readerCount, readerIndex, eligible, capture, observe, serveReader } from './replica.mjs';
import { toPhpObject as forwardPhpRequest, secondSendAnswer, SENT_HEADER, ORIGIN_HEADER, OVERFLOW_HEADER, OVERFLOW_BUSY_OK_HEADER } from './index/object-transport.mjs';
import { requestPurge as requestObjectPurge, sendDuePurge as sendObjectPurge, PURGE_STATE_KEY, PURGE_ONLY_KEY } from './index/object-purge.mjs';
import { createMemoryDiagnostics, HEAP_PHP_PROBE, MEM_ID_RE, heapOf, memIdOf, opcacheStats } from './index/memory-diagnostics.mjs';
import { handleInner } from './index/php-request.mjs';
import { fetchRuntimeObject } from './index/object-request.mjs';
import { runRuntimeAlarm } from './index/alarm-driver.mjs';
import { connect as connectSmtpSocket } from 'cloudflare:sockets';
import { createWorkerSmtpDial } from './smtp-workers.mjs';
import { routePhpMessage } from './index/php-message.mjs';
import { boot as bootRuntime } from './index/boot.mjs';
import { createRuntimeLife, runSiteWpCli } from './index/runtime-life.mjs';
import { sqlImport } from './sql-import.js';
import { serveSqlImport } from './sqlimport-route.mjs';
import { MAX_BODY_BYTES, MAX_UPLOAD_BYTES, deleteFrameR2 as deleteFrameR2WithState, serveInvoice } from './index/r2-ops.mjs';
import { collapsedSlashRedirect } from './slash-path.mjs';
import { boundedWait, TIMED_OUT } from './promise-bound.mjs';
import { wpCronState, idleDecision, parseGmt, IDLE_KEY } from './cron-idle.mjs';
import { armBeforeRun, recordAlarmFatal } from './alarm-arm.mjs';
import { tagCallId, tickResponse, TICK_PATH, START_BY_HEADER, CALL_HEADER } from './start-by.mjs';
import { SNAPSHOT_PATH, snapshotGate, gateResponse } from './db-snapshot.mjs';
import { EMAIL_DUE_PATH, aCronObjectOff, approachACronEnabled, approachACronScheduled, cronSelfTickOn, CRON_TICK_PATH, CRON_OBJECT_NAME, CRON_BUILD_PATH, cronVersionAbort, resetForNewBuild, cronBuildState, CRON_WAKE_PATH, CRON_WAKE_HEADER, cronWakeRoute, moveHoldRoute } from './a-cron.mjs';
import { MOVE_HOLD_PATH } from './move-hold.mjs';
import { turnstileEnabled, turnstileRoute, readRouteFields, TurnstileSlot } from './turnstile.mjs';
import { adminGate, xmlrpcOff } from './access-gate.mjs';
import { perfHeadersAllowed, scrubPerfHeaders, isOperatorRequest, noStoreAnywhere, operatorNoStore } from './perf-headers.mjs';
import * as pageVersions from './page-versions.mjs';
import { resetFailures, writeLossResponse, wantsJson, sqlShape, failedStatements } from './write-loss.mjs';
import { holdPending } from './mail-gate.mjs'; // #1633: a request's mail is decided after its last failure point
import { createLedger, createSqlMeter } from './mem-ledger.mjs';
import { createCronState, CRON_VERSION_PENDING_KEY, CRON_VERSION_ABORT_KEY, CRON_ALARM_BUILD_KEY } from './index/cron.mjs';
import { OBJECT_CACHE_BYTES, attachOcToken, ocReqForget } from './index/object-cache.mjs';
import { createDbState, createFaultState, shapeTableNames, d1ping, undoFor, txnRecover, resettable, resetIfForeignKeysOff } from './index/db-bridge.mjs'; // #1999: the database bridge
import { PHP_ENGINE, ENGINE_RECYCLE_MIB } from './vendor/engine.mjs'; // #771: written by prepare.sh
import { MAIL_RETRY_PATH, SEND_TIMEOUT_MS, mailRetryDrain, consumeEmailQueue } from './index/email.mjs';
import wasmModule from './vendor/php_8_3.wasm';
import * as loader from './vendor/php_8_3.js';
import { __private__dont__use } from '@php-wasm/universal';
import { tablePrefix, phpShedResponse, isMediaUpload, newStats } from './index/pure.mjs'; // #1995: the pure helpers
import { createLfs } from './index/lazy-fs.mjs'; // #2012: the lazy file system
import { createPacks } from './index/packs.mjs'; // #2012: the remote and site packs
import { createVersionsGuard } from './versions-guard.mjs';
import { createRetirer } from './runtime-drop.mjs';
import { createGateClock, withBootRefusal } from './boot-gate.mjs'; // #598
import { createSpare, moduleImportsMemory } from './memory-reuse.mjs'; // #598 / #603
import { createPhpLock, PHP_SHED, shedMsFor } from './php-lock.mjs';
import { createIsolatePhpGate, ISOLATE_PHP_SHED } from './isolate-php-gate.mjs';
import { createEvictDrain } from './evict.mjs'; // #3294
import { withDbRun } from './db-lifecycle.mjs';
import { endDbRun, runBound, runSettle } from './db-lifecycle.mjs'; // #1359: the end of an ended run's database handle
import { createDbClock } from './db-clock.mjs'; // pq1210 (#2099): the DB wait timing mode, off by default
import { serveUpload } from './upload-scope.mjs';
import { isMediaUploadRequest } from './upload-intent.mjs';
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
import { NO_CACHE_API } from './purge-state.mjs';
import { schedulePurge, kickPurge, versionedPagesRequest } from './index/page-cache.mjs'; // #1998
import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';
import siteZip from './build/site.zip';
import { probeArm, traceColo, renderRequest, probeObjectName } from './placement-probe.mjs';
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

// Approach A (index-a.js) registers a MySQL handler here. B leaves it null and
// every database message goes to D1.
let dbHandler = null;
export function setDbHandler(h) {
	// BOOT_SQL_PREFETCH=on (skyphusion-labs/pagefeather#2201, runtime/boot-prefetch.mjs): the fixed boot statements are sent from here while the PHP
	// runtime starts and answer PHP's matching statements.
	dbHandler = h ? withBootPrefetch(h, { tablePrefix }) : h;
}

const ISOLATE_ID = Math.random().toString(36).slice(2, 8);
let selfTickKicked = false; // #1310: this isolate sent its one self-tick kick (CRON_SELF_TICK=on)
// #3903: the isolate pays for every Wasm memory, including retired
// ones. Share weak accounting, gate history and one drained spare.
// Never share a PHP instance, pending drain, boot promise or run lock.
const ledger = createLedger();
const memoryPool = { slot: { memory: null }, memOf: new WeakMap(), gateClock: createGateClock(), serial: 0 };
// Durable Object actors have separate PHP locks but share the isolate heap.
let isolatePhpGate = null;
function ensureIsolatePhpGate() {
	return isolatePhpGate ??= createIsolatePhpGate({ log: e => console.log(JSON.stringify({ m: 'isolate-php-gate', iso: ISOLATE_ID, ...e })) });
}

// A Worker shares one engine across requests. A SQLite actor gets its own
// closure, including all PHP callbacks that can resume after an await.
// Never look up the current actor through a mutable module binding.
function createEngine() {
// WebAssembly memory never shrinks. Past the recycle line, boot a fresh runtime for the next request.
// OPcache shared memory (48 MB since #394) is part of it. Measured 2026-11-04 on Paid:
// 81 MiB after the first page with OPcache on. The line is recycle-line.mjs's: RECYCLE_WASM_MIB, default
// 100 MiB (#598). A bad value is logged once per isolate.
let recycleRefusedLogged = false;
let ENV;
const dbState = createDbState(); // #1999: the state of index/db-bridge.mjs, passed in (a local `db` is the SQL connection in many places here)
const tableNames = () => shapeTableNames(dbState);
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
	spare: createSpare({ slot: memoryPool.slot }), // retired runtime memory offered to the next boot (#598, #603)
	memOf: memoryPool.memOf, // PHP runtime to its WebAssembly.Memory
	lastSpareOffer: null,
	droppedAtSerial: new WeakMap(), // runtime serial at each drop (#705)
	reuseMismatchLogged: false,
	instantiating: null, // boot between taking the spare and completing instantiation (#724)
	gateDecisions: 0, // decision serial reported on a boot refusal (#705)
	gateClock: memoryPool.gateClock, // duration of the current refusal streak
	memoryPool,
	runtimeSerial: 0, // this engine's latest boot, unique in the isolate
	runtimeServed: 0, // requests served by the current runtime
	runtimeBootAt: 0,
	runtimeBootBytes: 0, // includes inherited memory when reuse is on (#603)
	bootOrigin: null, // the current runtime's WP_HOME origin
};
// #603 (C): a build that defines its memory cannot reuse an imported spare.
// A deliberate reset hands over drained memory even when ordinary
// recycle reuse is off. Install the loader guards from the first boot.
const importsMemory = moduleImportsMemory(wasmModule);
rt.resetReuse = () => ENV?.DB_IN_DO === 'on' && importsMemory;
async function retireAfterAbort() {
	if (rt.instantiating || rt.runtimeSerial !== memoryPool.serial) return;
	replicaState.image = null;
	await retireForReset();
}
async function retireForReset() {
	if (!rt.resetReuse() || liveRuns || phpPending || !rt.lastBootedPhp) return;
	rt.resetting = true;
	try {
		dropRuntime();
		await rt.spare.waitPending(100);
	} finally {
		rt.resetting = false;
	}
}
// A different actor may take this isolate's PHP memory only after the old
// runtime and its loader have retired it into the guarded spare slot.
async function retireForTransfer() {
	if (rt.instantiating || rt.retirer.running || rt.retirer.pending || liveRuns || phpPending || phpLock.waiting ||
		(rt.bootPromise && !rt.lastBootedPhp)) return 'busy';
	if (!rt.lastBootedPhp) {
		if (rt.spare.pending && await rt.spare.waitPending(1000, { keepOnTimeout: true }) === 'timeout') return 'busy';
		const memories = ledger.runtimes(-1, heapOf).memLive;
		return memories === 0 || (memories === 1 && !!memoryPool.slot.memory);
	}
	if (!rt.resetReuse() || rt.runtimeSerial !== memoryPool.serial) return false;
	const memory = rt.memOf.get(rt.lastBootedPhp);
	if (!memory) return false;
	rt.resetting = true;
	try {
		dropRuntime();
		const settled = await rt.spare.waitPending(1000, { keepOnTimeout: true });
		if (settled === 'timeout') return 'busy';
		return settled === 'settled' && memoryPool.slot.memory === memory;
	} finally {
		rt.resetting = false;
	}
}
rt.retireForTransfer = retireForTransfer;
const { runtimeLive, releaseRuntime, reuseActive, dropRuntime, dropSpent, dropRuntimeIdle } = createRuntimeLife(rt, {
	get env() { return ENV; },
	importsMemory,
	isolateGateOn: () => rt.isolateGateOn === true,
});
// The admin memory trace of the request now running (#434, php/mem-trace.php): set by the
// memTrace message at PHP shutdown, read once into the operator-only x-mem-trace header.
let lastMemTrace = null;
// #1424: the per-call R2 bridge trace of the request now running (php/r2-uploads.php), same life as lastMemTrace.
let lastR2Trace = null;
// The isolate memory ledger (#394, mem-ledger.mjs): off unless MEM_LEDGER=on or an operator request
// sends x-mem-ledger: 1. ledgerActive is set per request (and per cron leg), ledgerId is its x-perf-id.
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
// hb1202 (#1591): the heap instrument (heap-reading.mjs). memory_get_usage() reads 0 here, so the live malloc heap is read from
// the wasm memory. OFF unless heapOk: set per request, only for HEAP_PROBE=on (a throwaway, deploy/heap-probe.sh) AND a valid spike token AND x-mem-trace naming "heap"; a cron leg
// clears it. Nothing here runs, and the heapRead bridge message answers {off:true}, when it is false.
const heapReaders = new WeakMap();
let heapOk = false;
// Performance instrument (docs/research/perf-dosql.md), PHP object only. Counts do not
// need the clock: in a Worker or a Durable Object, Date.now() moves only at
// I/O, so a time measured across synchronous PHP and SQLite work can read 0.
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
// #3294 (REVIEW-3312-ERNST F4): the PHP runs executing in THIS epoch (0 or 1: the lock serializes them). An ended run (abandonRun)
// no longer counts: the epoch moves on and the count is reset, so a run whose finally never comes cannot hold /_evict's drain or
// the counts for the life of the isolate. The retirer's own count (rt.retirer.running) is unchanged: the stale run still counts
// there, so its runtime is released when it ends. runRelease ends the head page request's phpPending hold (object-request.mjs).
let liveRuns = 0;
let gateWaiting = 0; // actor lock granted, another actor still owns the isolate lease
let runRelease = null;
// #3294: the actor drain ends before abort. A new SQLite engine takes only guarded, retired memory.
const evictDrain = createEvictDrain({ counts: () => ({ pending: phpPending, running: liveRuns + gateWaiting }), log: (e) => console.log(JSON.stringify({ ...e, iso: ISOLATE_ID })) });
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
// #4913: the longest the end of a run waits for its R2 delete. Below the 5 s that a cancelled request has left (php-lock.mjs).
const ENDED_R2_DELETE_MS = 4000;
async function abandonRun(info = {}) {
	// #4913: one end for each run, and it frees only that run's lock. Another waiter's call does nothing.
	const freeHead = phpLock.claimHead();
	if (!freeHead) return;
	runEpoch++;
	holdEndedRunMail();
	liveRuns = 0; // #3294 F4: the ended run no longer counts as running
	if (runRelease) { const release = runRelease; runRelease = null; release(); } // #3294 F4: nor its request as pending
	endDbRun(dbHandler); // #1359: its connection is destroyed; before any await
	let rb = null;
	// #5194: no retry with the keys off: it waits, and this run holds the PHP lock. A refused undo strands, and the recovery does it.
	try { rb = dbState.undoLog && dbState.sqlDb ? dbState.undoLog.rollbackFrame(dbState.sqlDb, dbState.sqlStorage, { ended: true }) : null; } catch (e) { console.log(JSON.stringify({ m: 'frame-rollback-failed', error: String((e && e.message) || e).slice(0, 160) })); }
	// #4863: the ended run waits in a table rebuild with foreign keys off. The next run would skip its cascades: reset the
	// object, and keep the lock so that no run starts before the reset.
	if (dbState.sqlStorage && resetIfForeignKeysOff(dbState.sqlStorage)) {
		isolatePhpGate?.forceRelease(rt, 'abandon-run-foreign-keys');
		return;
	}
	ocReqForget(oc, () => ENV);
	mailState.tickMail = null;
	cron.cronMoreGate = null;
	if (rt.bootPromise) runtimeDrops++;
	dropRuntime();
	console.log(JSON.stringify({ m: 'php-lock', iso: ISOLATE_ID, event: 'run-ended', epoch: runEpoch, undone: rb ? rb.undone : null, ...info }));
	// The other rollback sites delete the frame's R2 files too (deleteFrameR2, #1039); the ended run's files go with its rows.
	// #4913: last, after all shared state, and bounded. At the bound no further delete is sent, and r2-ops makes a
	// later write wait for the one that is out. A file not deleted stays in the bucket with its reservation: the
	// upload sweep does not remove it on every site.
	const progress = { stop: false, deleted: 0 };
	let timer;
	try {
		if (rb && rb.r2 && rb.r2.length) await Promise.race([deleteFrameR2(rb.req, rb.r2, progress), new Promise((r) => { timer = setTimeout(() => {
			progress.stop = true;
			console.log(JSON.stringify({ m: 'frame-r2-deleted', req: rb.req, n: progress.deleted, left: rb.r2.length - progress.deleted }));
			r();
		}, ENDED_R2_DELETE_MS); })]);
	} catch { /* the files stay in the bucket */ } finally { clearTimeout(timer); }
	// A stuck run may never reach its own finally. Fence its isolate lease
	// before the actor lock admits another request.
	isolatePhpGate?.forceRelease(rt, 'abandon-run');
	freeHead({ epoch: runEpoch });
}
const replicaSnapshotTag = Object.freeze({ replica: true });
function withPhp(fn, { shedMs = 0, tag = null, shedWhy = null, recheck = null, held = false, signal = null, priority = 0, ctx = null, endOnCancel = false, staleAction = 'wait', gate = true } = {}) {
	if (held) return fn();
	const queuedAt = Date.now();
	return phpLock.run(
		async () => {
			// An image capture holds the primary's actor lock for SQLite, but
			// allocates no PHP memory and does not need the isolate lease.
			const gateEpoch = runEpoch;
			const gateOn = gate && rt.isolateGateOn === true && tag !== replicaSnapshotTag;
			let releaseIsolate = null;
			if (gateOn) gateWaiting++;
			try {
				releaseIsolate = gateOn ? await isolatePhpGate.enter(rt, rt.retireForTransfer, {
					identity: rt.objectIdentity,
					reader: rt.readerIndex >= 0,
					waitMs: rt.readerIndex >= 0 ? 0 : 15000,
					priority: rt.readerIndex < 0,
					signal,
				}) : null;
			} finally {
				if (gateOn) gateWaiting--;
			}
			if (gateOn && !releaseIsolate) {
				const reason = rt.readerIndex >= 0 ? isolatePhpGate.readerRefusalReason(rt) : null;
				console.log(JSON.stringify({ m: 'isolate-php-gate', event: 'refused', iso: ISOLATE_ID,
					reader: rt.readerIndex ?? null, failed: isolatePhpGate.failed, reason: reason ?? 'other' }));
				return ISOLATE_PHP_SHED;
			}
			try {
				if (gateOn && (gateEpoch !== runEpoch || signal?.aborted ||
					(shedMs > 0 && Date.now() - queuedAt >= shedMs) ||
					(recheck && (await recheck())?.late))) return PHP_SHED;
			// #1277 (the main measurement): with PF_TRACE_PHP_RUNS=1 only, one m: php-run line per run (php-run-trace.mjs).
			const runTrace = phpRunTraceOn(ENV);
			const runStart = runTrace ? Date.now() : 0;
			const runEp = runEpoch; // #3294 F4: counted in this epoch only
			liveRuns++;
			rt.retirer.runStart();
			try {
				return await withDbRun(dbHandler, fn); // #1087: approach A's MySQL connection lives exactly this run
			} finally {
				// #3819: queued here, released by runEnd. #4242: a run the lock already ended must not drop the next run's runtime.
				if (runEp === runEpoch && dropSpent(tag)) runtimeDrops++;
				rt.retirer.runEnd();
				if (runEp === runEpoch) liveRuns--;
				if (runTrace) console.log(JSON.stringify(phpRunLine(ISOLATE_ID, runStart, Date.now(), tag)));
			}
			} finally {
				releaseIsolate?.();
			}
		},
		{
			shedMs,
			tag, // #708: the forwarded request's correlation id, on its lock lines
			shedWhy,
			recheck,
			signal, // #721: the caller's request.signal (a disconnect sheds a waiter)
			ctx, // #1359: a Worker request's context; its run is held with waitUntil
			endOnCancel, // #1359: the platform cancels this caller when its client leaves (php-lock.mjs)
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
// #1359: a waiter whose caller left answers PHP_SHED on every route; nobody reads it, but the platform needs a Response.
const shedAsResponse = (r) => (r === PHP_SHED ? phpShedResponse() : r);

// #1359: withPhp for one Worker request. Every run and waiter it starts is held with that request's ctx.waitUntil.
function withRequestPhp(ctx, signal, fn, o = {}) {
	return withPhp(fn, { ...o, ctx, signal, endOnCancel: true });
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
const { heapSnap, ledgerSnapshot, headroomLedger, ledgerLog, opcacheMark } = createMemoryDiagnostics({
	rt, heapReaders, ISOLATE_ID, ledger, reuseActive, lfs, oc, sqlMeter, stats,
}, {
	get heapOk() { return heapOk; },
	get ledgerId() { return ledgerId; },
	get ledgerInfl0() { return ledgerInfl0; },
});

// #5027: cron and WP-CLI: a rolled-back run drops what it cached.
const takeSettle = () => runSettle(dbHandler, () => ocReqForget(oc, () => ENV));
const cronCtx = {
	cron, oc, fault, stats, lfs, packs, WRITE_LOSS_EVENT, ENGINE_RECYCLE_MIB, OPCACHE_BOOT, PRIVATE: __private__dont__use,
	getEnv: () => ENV, runEpoch: () => runEpoch, failureSeq: () => failureSeq,
	withPhp: (fn, o) => withPhp(fn, o), dropRuntime: () => dropRuntime(), undo: (env) => undo(env), deleteFrameR2: (req, keys) => deleteFrameR2(req, keys),
	noteFailure: (f) => noteFailure(f), setTickMail: (m) => { mailState.tickMail = m; }, pendingMail: () => mailState.pendingEmails,
	takeSettle, // #5027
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
	isolateId: ISOLATE_ID, get isolatePhpGate() { return isolatePhpGate; }, isolateGateOn: () => rt.isolateGateOn === true,
	assets: { wasmModule, loader, siteZip, opcacheZip, OPCACHE_BOOT, OPCACHE_REMOTE, SITE_REMOTE },
	get env() { return ENV; },
	// The pack store's storage (pagefeather#3176): a getter the store reads on EVERY call, so it is always the storage of the object
	// whose PHP turn runs now (packs.storage, set only inside the PHP lock by bindPackStorage). Taken once at boot it went dead when
	// the object was made again under a runtime that stayed (pagefeather#3221).
	storage: () => packs.storage,
	storageOf: () => packs.storageOf,
	get dbHandler() { return dbHandler; },
	get runEpoch() { return runEpoch; },
};
// A reader image is rebuildable. Drop it before a fresh PHP heap is allocated.
const replicaState = { image: null };
const boot = (origin) => {
	replicaState.image = null;
	return bootRuntime(origin, bootContext);
};
const wpCliRuntime = { withPhp, boot, dropRuntime, dropRuntimeIdle, oc, runEpoch: () => runEpoch, takeSettle };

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
const ORIGIN_KEY = 'skyphusion-origin';

// Keep the two-argument rollback callback used by txnRecover.
function deleteFrameR2(req, keys, progress) {
	const epoch = runEpoch; // #4902: the loop stops when the lock ends the run that called it
	return deleteFrameR2WithState(req, keys, r2State, progress, () => epoch === runEpoch);
}

// Read the live Worker state when each HTTP hop uses it.
const httpContext = {
	oc, dbState, stats, purge, toPhpObject, isolateId: ISOLATE_ID,
	get env() { return ENV; },
	get dbHandler() { return dbHandler; },
	get bootOrigin() { return rt.bootOrigin; },
	get runCallId() { return runCallId; },
	get runEpoch() { return runEpoch; },
	get ovHeld() { return ovHeld; },
	set ovHeld(value) { ovHeld = value; },
};

// #1999: undo() stays here for its callers; the log is made by undoFor in index/db-bridge.mjs. The default env = ENV is read at the call, as before.
function undo(env = ENV) {
	return undoFor(dbState, stats, oc, () => ENV, env);
}




// A request whose declared body is over this stays in the Worker, which stages large bodies in R2 (#296 (3)).
const OVERFLOW_MAX_BODY = 1024 * 1024;
// One picker per isolate, per pool size (the in-flight counts are what this isolate sent).
let ovPicker = null;
function ovPickerFor(pool) {
	if (!ovPicker || ovPicker.pool !== pool) ovPicker = { pool, p: createPicker(pool) };
	return ovPicker.p;
}
const objectTransport = { ISOLATE_ID, memIdOf, siteOrigin };
function toPhpObject(req, env, url, ctx, target = null) {
	return forwardPhpRequest(objectTransport, req, env, url, ctx, target);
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
		// #1359: on this request path every withPhp holds its run with this request's ctx (it shadows the module's withPhp).
		const clientSignal = req.signal; // taken before req is rebuilt below
		const withPhp = (fn, o) => withRequestPhp(ctx, clientSignal, fn, o);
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
				runCli: (argv, ctl) => runSiteWpCli(argv, ctl, siteOrigin(env, url), { ...wpCliRuntime, withPhp }).then((r) => (r === PHP_SHED ? { exit: 1, stdout: '', stderr: 'busy' } : r)), // #1359: the caller left while this waited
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
		// #2594: the move hold on approach A (a-cron.mjs moveHoldRoute). The cron object's alarm honours it, so a client load
		// (deploy/import/mysql.sh) stops the site's cron while it replaces the database. Spike token: the /_ gate above, and
		// the object checks it again. Cron off: answer that and do not call the object. Other tiers fall through, as before.
		if (url.pathname === MOVE_HOLD_PATH) {
			const route = moveHoldRoute(env);
			if (route === 'off') return Response.json({ ok: true, held: false, until: null, cron: 'off' }, { headers: { 'cache-control': 'private, no-store' } });
			if (route === 'forward') {
				const stub = env.PHP_RUNTIME.get(env.PHP_RUNTIME.idFromName(CRON_OBJECT_NAME));
				const r = await stub.fetch(new Request(`https://do.internal${MOVE_HOLD_PATH}${url.search}`, {
					method: req.method,
					headers: { 'x-spike-token': env.SPIKE_TOKEN, 'x-wp-public-origin': siteOrigin(env, url) },
				}));
				const out = new Response(r.body, r);
				out.headers.set('cache-control', 'private, no-store');
				return out;
			}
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
			const db = runBound(dbHandler); // #1359
			const q = (sql) => db.query(env, { mysql: sql });
			const out = await withPhp(() => cacheVersions[op](q, tablePrefix(env))); // #1087: under the lock, its own connection
			if (out === PHP_SHED) return phpShedResponse(); // #1359: the caller left while this waited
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
			const db = runBound(dbHandler); // #1359
			const q = (sql) => db.query(env, { mysql: sql });
			const out = await withPhp(() => pageVersions[op](q, tablePrefix(env))); // #1087: under the lock, its own connection
			if (out === PHP_SHED) return phpShedResponse(); // #1359: the caller left while this waited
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
			const readers = readerCount(env);
			if (readers && eligible(req, pageCacheRoute(req, url, env))) {
				let reason = 'refused';
				let attemptedReader = null, fallbackGateReason = null;
				const picked = takeReader(readers, siteOrigin(env, url));
				if (picked) {
					const { index, release } = picked;
					attemptedReader = index;
					const attempt = (async () => {
						try {
							const id = env.PHP_RUNTIME.idFromName('pf-reader-' + index);
							const reader = env.PHP_RUNTIME.get(id, env.PHP_LOCATION ? { locationHint: env.PHP_LOCATION } : undefined);
							const copy = new Request(req.url, { headers: req.headers });
							copy.headers.set(ORIGIN_HEADER, siteOrigin(env, url));
							for (const key of [SENT_HEADER, OVERFLOW_HEADER, OVERFLOW_BUSY_OK_HEADER, CALL_HEADER,
								START_BY_HEADER, 'x-pf-req', 'x-pf-turnstile-result']) copy.headers.delete(key);
							const read = await reader.replicaPage(copy);
							if (read?.fallback) {
								reason = read.fallback;
								fallbackGateReason = read.gateReason || null;
								console.log(JSON.stringify({ m: 'replica', event: 'primary-fallback', reader: index,
									reason, ...(fallbackGateReason ? { gateReason: fallbackGateReason } : {}) }));
							} else if (read) {
								reason = 'success';
								if (env.DOSQL_READER_METRICS === 'on') {
									const out = new Response(read.response.body, read.response);
									out.headers.set('x-pf-reader', String(index));
									out.headers.set('x-pf-reader-tables', String(read.tables));
									out.headers.set('x-pf-reader-queries', String(read.queries));
									return out;
								}
								return read.response;
							}
						} catch (e) {
							reason = readerFallbackReason(e);
							console.log(JSON.stringify({ m: 'replica', event: 'primary-fallback', reader: index, reason }));
						} finally { release(reason); }
					})();
					// A disconnect does not leave the reader lease held.
					ctx.waitUntil(attempt.then(() => {}, () => {}));
					const served = await attempt;
					if (served) return served;
				} else reason = 'memory-cooldown';
				if (env.DOSQL_READER_METRICS === 'on') {
					const primary = await toPhpObject(req, env, url, ctx);
					const out = new Response(primary.body, primary);
					out.headers.set('x-pf-fallback', reason);
					if (attemptedReader !== null) out.headers.set('x-pf-fallback-reader', String(attemptedReader));
					if (fallbackGateReason) out.headers.set('x-pf-fallback-gate', fallbackGateReason);
					return out;
				}
			}
			return toPhpObject(req, env, url, ctx);
		}
		// Spike: time N sequential D1 statements from where this Worker runs.
		if (url.pathname === '/_d1ping') return shedAsResponse(await d1ping(req, env, url, ctx, dbHandler, withPhp));
		// #296 (3): a request that would WAIT here (this isolate busy, the queue at the depth) runs on a pool
		// object instead, before it has run. Wherever PHP runs in this Worker with the database outside the
		// object (approach A; also a D1 Worker, which is how it is tested locally), with the binding.
		const ovs = overflowSettings(env);
		// #1277 probe (off unless PLACEMENT_PROBE_KEY): the object arms render on a pool object, with the pool's hint.
		const objProbe = probeArm(req, env);
		if ((objProbe === 'object' || objProbe === 'object-new') && env.PHP_RUNTIME && env.PHP_IN_DO !== 'on' && env.DB_IN_DO !== 'on') {
			return toPhpObject(req, env, url, ctx, { name: objProbe === 'object' ? overflowName(0) : probeObjectName(env), hint: ovs.hint, overflow: true, callId: crypto.randomUUID() });
		}
		const carry = {}; // #5086: a second send to the pool that proved nothing, for the next choice and the local run
		let ovCall = null; // #1101: the overflow call id, when this request was offered to the pool first
		// Uploads never move: media uploads, and any request whose declared body is over 1 MiB (the Font Library, #591).
		// #4437: also every request that starts the upload sweep, so a pool object never runs one.
		const ovUpload = isMediaUpload(req, url) || isMediaUploadRequest(req.method, url.pathname, url.search) || Number(req.headers.get('content-length') || 0) > OVERFLOW_MAX_BODY;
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
					r = await toPhpObject(busyOk ? req.clone() : req, env, url, ctx, { name: overflowName(i), hint: ovs.hint, overflow: true, busyOk, callId, carry });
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
				return secondSendAnswer(overflowHeldBlockResponse(), { count: 0, carry }, req, url, callId, memIdOf, env);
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
		if (carry.unproven) return tagCallId(await secondSendAnswer(workerRun === PHP_SHED ? phpShedResponse() : workerRun, { count: 0, carry }, req, url, callId, memIdOf, env), callId);
		return tagCallId(workerRun === PHP_SHED ? phpShedResponse() : workerRun, callId);
	},
};

// These entry points use live bindings from the Worker, including across awaits.
const phpRequestContext = {
	sqlShape: (sql) => sqlShape(sql, tableNames),
	failedStatements: (failures) => failedStatements(failures, 8, tableNames),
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
	retireForReset,
	sqlImport, PHP_ENGINE, ENGINE_RECYCLE_MIB, BUILD_ID, dbState, replicaState, fault, WRITE_LOSS_EVENT, oc,
	stats, dropRuntime, memIdOf, ledgerSnapshot, headroomLedger, ISOLATE_ID, siteOrigin, phpLock,
	phpShedMs, runEndedResponse, withPhp, packs, turnstileSlot, wpCliRuntime, r2State, mailState,
	PURGE_STATE_KEY, ORIGIN_KEY, deleteFrameR2, undo, SENT_HEADER, ORIGIN_HEADER, OVERFLOW_HEADER,
	OVERFLOW_BUSY_OK_HEADER, handle,
	get ENV() { return ENV; },
	set ENV(value) { ENV = value; },
	get dbHandler() { return dbHandler; },
	get phpPending() { return phpPending; },
	set phpPending(value) { phpPending = value; },
	get phpRunning() { return liveRuns + gateWaiting; }, // include a granted actor waiting for the isolate lease
	get evictDrain() { return evictDrain; }, // #3294: the drain of this isolate
	get runRelease() { return runRelease; },
	set runRelease(value) { runRelease = value; },
	get lastSpikeEndAt() { return lastSpikeEndAt; },
	set lastSpikeEndAt(value) { lastSpikeEndAt = value; },
	get runEpoch() { return runEpoch; },
	get lastOrigin() { return lastOrigin; },
	set lastOrigin(value) { lastOrigin = value; },
};

const runtimeAlarmContext = {
	dbState, stats, rt, dropRuntime, sqlMeter, ledgerLog, SPIKE_CRON_GRACE_MS, lfs, cronCtx, boot, oc,
	evictDrain, // #3294 (REVIEW-3312-ERNST F7): no cron leg starts while the object drains for /_evict
	mailState, PURGE_STATE_KEY, ORIGIN_KEY, deleteFrameR2, undo, withPhp: (fn, o) => withPhp(fn, o),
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
	tableNames,
	smtpDial: createWorkerSmtpDial(connectSmtpSocket),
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

return {
	site, siteOrigin, purge, stats, mailState, evictDrain, retireForReset, undo, deleteFrameR2, rt,
	objectRequestContext, runtimeAlarmContext,
	replicaState, retireAfterAbort, runtimeLive,
	scheduleSnapshot: async fn => {
		const result = await withPhp(fn, { tag: replicaSnapshotTag, staleAction: 'shed' });
		return result === PHP_SHED ? { fallback: 'primary-busy' } : result;
	},
	attachStorage: (storage, env) => attachOcToken(oc, storage, env),
	get phpPending() { return phpPending; },
	get ENV() { return ENV; },
	set ENV(value) { ENV = value; },
	get fetchesInFlight() { return fetchesInFlight; },
	set fetchesInFlight(value) { fetchesInFlight = value; },
};
}

const worker = createEngine();
const { site, siteOrigin } = worker;

export class PhpRuntime extends DurableObject {
	#engine;
	// #352: an isolate that died with a frame or a transaction open is rolled back FIRST, before any request,
	// alarm, /_dbexport or snapshot reads the database (blockConcurrencyWhile holds them all).
	constructor(ctx, env) {
		super(ctx, env);
		this.#engine = env.DB_IN_DO === 'on' ? createEngine() : worker;
		this.#engine.ENV = env;
		const readers = readerCount(env);
		const primaryObject = env.DB_IN_DO === 'on' && typeof ctx.id?.equals === 'function' &&
			ctx.id.equals(env.PHP_RUNTIME.idFromName('php-0'));
		if (env.DB_IN_DO === 'on') {
			const engine = this.#engine;
			engine.rt.isolateGateOn = readers > 0;
			if (readers) {
				engine.rt.readerIndex = readerIndex(env, ctx.id);
				engine.rt.objectIdentity = ctx.id.toString();
				ensureIsolatePhpGate().register(engine.rt, engine.rt.objectIdentity);
			}
		}
		if (env.DB_IN_DO === 'on') this.#engine.attachStorage(ctx.storage, env); // #3851: the object-cache site token
		if (env.DB_IN_DO === 'on') resettable(ctx.storage, (why) => ctx.abort(why)); // #4863: foreign keys that stayed off
		const retirePrevious = readers ? previousRetirement(memoryPool, ctx.id.toString(), this.#engine.retireAfterAbort) : null;
		const { undo, deleteFrameR2 } = this.#engine;
		// A new object can reuse the module after ctx.abort(). Its predecessor's
		// recovered flag and in-memory frame belong to the previous instance.
		if (env.DB_IN_DO === 'on' && (env.REAL_TRANSACTIONS !== 'off' || primaryObject && !readers))
			ctx.blockConcurrencyWhile(async () => {
				if (retirePrevious) await retirePrevious();
				if (env.REAL_TRANSACTIONS !== 'off') await txnRecover(ctx.storage.sql, ctx.storage, undo, deleteFrameR2);
				// Turning readers off also removes their write watchers. No request
				// frame is open after recovery, and the drop is one transaction.
				if (primaryObject && !readers) {
					try {
						discardReplicaJournalIfPresent(ctx.storage);
					} catch {
						console.log(JSON.stringify({ m: 'replica', event: 'journal-discard-failed', reason: 'readers-off' }));
					}
				}
			});
	}
	requestPurge(opts) {
		return requestObjectPurge(this.ctx, opts);
	}

	sendDuePurge() {
		return sendObjectPurge(this.ctx, this.env);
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
		const { mailState, stats, evictDrain } = this.#engine;
		const vp = await this.ctx.storage.get(CRON_VERSION_PENDING_KEY);
		// #3908: a run queued or live in this isolate means no reset now. The leg below runs, and the record stays.
		const busy = () => Boolean(this.#engine.phpPending || this.#engine.objectRequestContext.phpRunning);
		if (vp && !busy()) {
			const lastAbortAt = await this.ctx.storage.get(CRON_VERSION_ABORT_KEY);
			if (cronVersionAbort({ own: BUILD_ID, tick: vp.build, lastAbortAt, now: Date.now() }) && await resetForNewBuild({
				storage: this.ctx.storage, keys: { abort: CRON_VERSION_ABORT_KEY, pending: CRON_VERSION_PENDING_KEY }, pending: vp, lastAbortAt, busy,
				retire: () => this.#engine.retireForReset(),
				commit: () => {
					console.log(JSON.stringify({ '@event': 'cron-version-abort', m: 'cron-version-abort', own: BUILD_ID, tick: vp.build }));
					evictDrain.cancel(); // #3294 (REVIEW-3312-ERNST F6): this reset ends a drain too; its own abort must not follow
					this.ctx.abort('cron-version');
				},
			})) return;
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
		return runRuntimeAlarm.call(this, this.#engine.runtimeAlarmContext);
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

	committedImage(version) {
		if (!readerCount(this.env) || !this.ctx.id.equals(this.env.PHP_RUNTIME.idFromName('php-0'))) return null;
		const state = this.#engine.replicaState;
		return observe(this, version, this.#engine.scheduleSnapshot, () => {
			try {
				const storage = this.ctx.storage;
				return refreshImage(state, (previous, progress) => storage.transactionSync(() =>
					capture(storage.sql, previous, this.env.DOSQL_READER_BLOCKS === 'on', true, progress)));
			} catch (error) {
				if (error instanceof UnsupportedReaderSchemaError) {
					// Unsupported schema cannot safely keep the write watchers.
					// refreshImage backs off later calls without rescanning.
					try { discardReplicaJournalIfPresent(this.ctx.storage); }
					catch { console.log(JSON.stringify({ m: 'replica', event: 'journal-discard-failed', reason: 'unsupported-schema' })); }
					return { fallback: 'unsupported-schema' };
				}
				const reason = error instanceof ReaderBudgetError ? error.reason : 'other';
				console.log(JSON.stringify({ m: 'replica', event: 'image-unavailable', reason }));
				return null;
			}
		}, this.#engine.runtimeLive);
	}

	replicaPage(request) {
		return serveReader(this, request,
			target => fetchRuntimeObject.call(target, this.#engine.objectRequestContext, request),
			ISOLATE_ID, () => isolatePhpGate.readerRefusalReason(this.#engine.rt));
	}

	fetch(raw) {
		return fetchRuntimeObject.call(this, this.#engine.objectRequestContext, raw);
	}
}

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
		kickPurge(ctx, worker.ENV, worker.purge); // #837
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
		worker.fetchesInFlight++;
		try { r = await site.fetch(req, env, ctx); } finally { worker.fetchesInFlight--; }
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
		worker.ENV = env; // moved here from consumeEmailQueue (#1996): the consumer takes env as a parameter
		return consumeEmailQueue(batch, env, worker.stats);
	},
	async scheduled(event, env, ctx) {
		return approachACronScheduled(event, env, ctx, siteOrigin, BUILD_ID);
	},
};
