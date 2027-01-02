// Boot the PHP runtime with the Worker state supplied by the caller.
import { readerCount } from '../replica.mjs';
import { normalizeSqlMode } from '../../deploy/provision/provider-caps.mjs';
import { installPhpBasicAuth } from '../php-auth.mjs';
import { installPhpSelf } from '../php-self.mjs';
import { cachePurgeEnabled } from '../purge-zone.mjs';
import { pdfInvoiceEnabled } from '../pdf-invoice.mjs';
import { turnstileEnabled, turnstileForms, sanitizeSiteKey } from '../turnstile.mjs';
import { analyticsEnabled } from '../analytics.mjs';
import { cfBridgeEnabled } from '../cf-bridge.mjs';
import { lockDefines } from '../site-lock.mjs';
import { strictIsFile } from '../php-source-guard.mjs';
import { tagStaticReads } from '../static-read.mjs';
import { opcacheMemoryMib } from '../opcache-size.mjs';
import { smtpPluginRelay } from '../plugin-smtp.mjs';
import { asyncEmailDefine } from '../async-email-wiring.mjs';
import { sqlBatchDefine } from '../sql-batch-wiring.mjs';
import { hposCacheDefine } from '../woo-hpos-cache.mjs';
import { LEDGER_MIB } from '../mem-ledger.mjs';
import { refuseSocketsDecorator } from '../runtime-guards.mjs';
import { loadPHPRuntime, PHP, PHPRequestHandler, setPhpIniEntries, __private__dont__use } from '@php-wasm/universal';
import { RUN_ENDED_REPLY, stopEndedRun, zipEntries, siteRefusal, ocDropInOn } from './pure.mjs';
import { lazyFile, mountLazyZip } from './lazy-fs.mjs';
import { remoteOpenHook, remoteCounters, remoteReadHook, fetchRemotePack, mountRemoteSite, mountRemoteOpcache, loadBootPacks } from './packs.mjs';
import { gateSettings, decide, BootRefused } from '../boot-gate.mjs';
import { bootTestDelayMs, bootTestDelayAt } from '../memory-reuse.mjs';
import { splitUnitIni, readAheadDefault, planAheadDefault, holdDefault, fetchCapDefault } from '../remote-segments.mjs';
import { createRemotePacks, createFetchBudget, createSiteHooks, selfCheckCode, checkSelfCheck, REMOTE_FETCH_CAP, REMOTE_FETCH_TIMEOUT_MS, REMOTE_HOLD_BYTES, REMOTE_AHEAD, SITE_FETCH_CAP, SITE_HOLD_BYTES } from '../remote-packs.mjs';
import { openPackStore } from '../pack-store.mjs';
import { wpSaltLines } from '../wp-salts.mjs';

export const OPCACHE_DIR = '/internal/shared/opcache';
// The scripts OPcache must never cache (#294): the eval file of php.run.
const OPCACHE_BLACKLIST = '/internal/shared/opcache-blacklist.txt';

const DOCROOT = '/wordpress';
// php-wasm's defaults keep OPcache on with a file cache in PHP's in-memory
// filesystem. That saves recompiling about 500 scripts per request (CPU), at
// the cost of JS memory. Override through PHP_INI.
// #1636 (TM-WC1202-T15): a stack trace carries no argument values. The php-fatal event line carries the start of PHP's
// trace, and a frame's arguments are the one place a request value could ride into the operator's logs.
const INI_DEFAULTS = { 'zend.exception_ignore_args': 'On' };

// #705: a pending spare offer waits for the loader's pfOnIdle after php.exit.
// A boot waits for it at most PENDING_OFFER_MS (memory-reuse.mjs waitPending).
const PENDING_OFFER_MS = 100;

// #598 part 2 (BOOT_GATE=on, default off; boot-gate.mjs): a boot never starts beside retired memory that, with what
// this boot is expected to reach, passes the budget. It decides ONCE and never waits: the retired memory is not
// collected on any useful timescale (#598, 2026-11-15). A spare the boot will reuse is not retired memory, it is the
// new runtime's: it is the floor of the expected size instead. The ledger's WeakRefs read what is still alive; no
// runtime is current while a boot starts, so every live memory counts. A refusal throws BootRefused: the request
// path answers the known 503, a cron leg is deferred.
function bootGate(ctx) {
	const { rt, ledger, heapOf } = ctx;
	const gate = gateSettings(ctx.env);
	if (!gate.on) return;
	const r = ledger.runtimes(-1, heapOf);
	const d = { ...decide(Math.max(0, r.retiredMemMiB - rt.spare.mib), gate, rt.spare.mib, rt.gateClock.refusingForMs()), decision: ++rt.gateDecisions };
	if (d.boot) rt.gateClock.booted();
	else rt.gateClock.refused();
	console.log(JSON.stringify({ m: d.boot ? 'boot-gate' : 'boot-refused', ...d, spareMiB: rt.spare.mib, ...(gate.refused.length ? { settingsRefused: gate.refused } : {}) }));
	if (!d.boot) throw new BootRefused(d);
}
// #724 review, finding 4: a superseded boot's callers get the current boot of THEIR origin: never a runtime booted for
// another origin (a request for another origin drops and boots, as handle() does).
// #4960: not for a run the lock ended (runAt: its number at the boot's start): the boot slot is the next run's by then.
function handOff(origin, ctx, runAt) {
	stopEndedRun(runAt, ctx.runEpoch);
	const { rt, dropRuntimeIdle } = ctx;
	if (rt.bootPromise && rt.bootOrigin !== origin) dropRuntimeIdle();
	return (rt.bootPromise ??= boot(origin, ctx));
}
// #5013: a boot that throws ends what it holds for the next boot (bootSteps sets failed.run).
export async function boot(origin, ctx) {
	const failed = {};
	try {
		return await bootSteps(origin, ctx, failed);
	} catch (e) {
		failed.run?.();
		throw e;
	}
}

async function bootSteps(origin, ctx, failed) {
	const { rt, lfs, packs, stats, ledger, reuseActive, dropRuntime, remoteOn, handleMessage } = ctx;
	const { wasmModule, loader, siteZip, opcacheZip, OPCACHE_BOOT, OPCACHE_REMOTE, SITE_REMOTE } = ctx.assets;
	// #603 (B): this boot's generation and origin are captured SYNCHRONOUSLY, before any await: a request that
	// arrives during the waits below sees this origin (no second runtime for a stale one), and a drop during them
	// is seen by the check after them.
	const tB0 = Date.now(); // #1022 E2: the boot's start, for bootPh (boot-phases.mjs)
	const rc0 = remoteCounters(stats); // #1022 E2: the remote pack counters at the start, for bootPh.packs
	const runAt = ctx.runEpoch;
	const gen = rt.bootGen; // #566: a drop during this boot makes it superseded (before instantiation) or an orphan (after)
	rt.bootOrigin = origin;
	const isolateGated = ctx.isolateGateOn?.() === true;
	const isolateLeaseToken = isolateGated ? ctx.isolatePhpGate?.leaseToken?.(rt) : null;
	let pendingOffer = 'none';
	// #724 review, finding 3: the waits below exist only for reuse and the gate; with both off, boot() runs as main
	// (no added await).
	if (reuseActive() || gateSettings(ctx.env).on) {
		// One turn, so the caller's bootPromise ??= boot() holds THIS promise when the gate decides (#705 finding 3).
		await null;
		// #724 review, finding 4: a boot still instantiating (it may hold the spare) finishes first; if a drop
		// superseded it, its memory comes back as the offer, which this boot then takes.
		while (rt.instantiating) await rt.instantiating;
		// A spare still being offered (its runtime's exit handlers settle in a microtask): wait for it, bounded. If
		// it is late, this boot goes without it, and the late offer is refused (a newer runtime then exists).
		pendingOffer = await rt.spare.waitPending(isolateGated ? 1000 : PENDING_OFFER_MS,
			{ keepOnTimeout: isolateGated });
		// #603 (B) test seam: BOOT_TEST_DELAY_MS lengthens the wait, so a drop can land in it (boot-race-e2e.sh)
		if (bootTestDelayMs(ctx.env) && bootTestDelayAt(ctx.env) === 'wait') await new Promise((ok) => setTimeout(ok, bootTestDelayMs(ctx.env)));
		// #603 (B): a drop during the waits superseded this boot. It instantiates nothing and hands off to the
		// current boot of ITS origin, so a superseded boot never runs beside a newer runtime.
		if (gen !== rt.bootGen) {
			console.log(JSON.stringify({ m: 'boot-superseded', at: 'wait' }));
			return handOff(origin, ctx, runAt);
		}
	}
	const tWaitDone = Date.now(); // #1022 E2: after the reuse and gate waits
	// From the check above to here nothing awaits, so bootPromise is still THIS boot's promise: a refusal drops it.
	try {
		bootGate(ctx);
	} catch (e) {
		if (isolateGated && rt.readerIndex >= 0 && e instanceof BootRefused)
			ctx.isolatePhpGate?.clearOwner(rt, 'boot-gate-refused');
		dropRuntime();
		throw e;
	}
	// A different Durable Object actor must not allocate PHP without the
	// isolate memory lease, even if its own actor lock is free.
	if (isolateGated && !ctx.isolatePhpGate?.assertOwner(rt)) {
		ctx.isolatePhpGate?.fail(rt, 'boot-without-lease', { token: isolateLeaseToken });
		dropRuntime();
		throw new Error('PHP boot without isolate memory grant');
	}
	if (isolateGated && !ctx.isolatePhpGate.failed) {
		const held = ledger.runtimes(-1, ctx.heapOf);
		const cannotCountOldMemory = typeof WeakRef !== 'function' && rt.memoryPool?.serial > 0 && !rt.spare.mib;
		if (pendingOffer === 'timeout' || cannotCountOldMemory ||
			(held.memLive > 0 && (!rt.spare.mib || held.memLive > 1))) {
			if (rt.readerIndex >= 0) {
				const refusal = { retiredMiB: held.retiredMemMiB, decision: ++rt.gateDecisions };
				ctx.isolatePhpGate.clearOwner(rt, 'reader-memory-refused');
				dropRuntime();
				throw new BootRefused(refusal);
			}
			// A primary must remain able to serve the shop. Fence readers and
			// continue with baseline recovery when its old memory was not offered.
			ctx.isolatePhpGate.fail(rt, 'unoffered-primary-memory', { token: isolateLeaseToken, fence: false });
		}
	}
	// #598 / #603: the retired runtime's memory, zeroed, when one was kept (PHP_MEMORY_REUSE=on); else null and the
	// loader imports a new memory of the module's own limits.
	const resetReuse = rt.resetReuse?.();
	const reuse = reuseActive() || resetReuse ? rt.spare.take() : null;
	if (reuse) console.log(JSON.stringify({ m: 'mem-reuse', taken: LEDGER_MIB(reuse.buffer.byteLength) }));
	// The origin is WP_HOME for this runtime: log it, so a wrong one is visible.
	console.log(JSON.stringify({ m: 'boot', origin }));
	rt.runtimeSerial = rt.memoryPool ? ++rt.memoryPool.serial : rt.runtimeSerial + 1;
	const serial = rt.runtimeSerial; // this runtime's serial (the drop serial if a drop supersedes it, finding 4)
	rt.runtimeServed = 0;
	rt.runtimeBootAt = Date.now();
	// #724 review, finding 4: from the take to the end of instantiation, a later boot waits for this one
	let instDone;
	const inst0 = reuseActive() ? new Promise((ok) => { instDone = ok; }) : null;
	if (inst0) rt.instantiating = inst0;
	const instEnd = () => { if (inst0) { if (rt.instantiating === inst0) rt.instantiating = null; instDone(); } };
	// #5013: every throw from here to instEnd() below comes here. The next boot must not wait for this one. The memory
	// taken from the spare is not offered as it is: with no runtime yet, nothing holds it and it is collected. A runtime
	// that exists goes the usual way of a dropped one, which drains its calls before the memory can be the spare.
	let built = null;
	failed.run = () => {
		instEnd();
		if (isolateGated) {
			ctx.isolatePhpGate?.fail(rt, 'boot-failed', { token: isolateLeaseToken });
			// A superseded boot may hold an old runtime, but must not drop
			// the successor's boot slot.
			if (gen === rt.bootGen && serial === rt.runtimeSerial) dropRuntime();
			else if (inst0 && built !== null) {
				rt.droppedAtSerial.set(built, serial);
				rt.retirer.retire(built, true);
			}
			if (reuse) console.log(JSON.stringify({ m: 'mem-reuse', bootFailed: LEDGER_MIB(reuse.buffer.byteLength) }));
			return;
		}
		const queued = inst0 && built !== null;
		if (queued) {
			rt.droppedAtSerial.set(built, serial);
			rt.retirer.retire(built, true);
		}
		if (reuse) console.log(JSON.stringify({ m: 'mem-reuse', bootFailed: LEDGER_MIB(reuse.buffer.byteLength), runtime: queued ? 'queued' : built ? 'held' : 'none' }));
	};
	// #724 review, finding 4, test seam: BOOT_TEST_DELAY_AT=instantiate waits here, after the spare was taken
	if (bootTestDelayMs(ctx.env) && bootTestDelayAt(ctx.env) === 'instantiate') await new Promise((ok) => setTimeout(ok, bootTestDelayMs(ctx.env)));
	const t0 = Date.now();
	let instMemory = null; // #724 review, finding 5: this boot's memory, a local (instantiateWasm sets it)
	const id = await loadPHPRuntime(loader, {
		// PHP_ENV (JSON) sets process environment for PHP, e.g. USE_ZEND_ALLOC.
		ENV: JSON.parse(ctx.env.PHP_ENV || '{"USE_ZEND_ALLOC":"0"}'),
		instantiateWasm(imports, done) {
			const inst = new WebAssembly.Instance(wasmModule, imports);
			instMemory = inst.exports.memory || null; // #394: the ledger tracks this runtime's real memory (a local, finding 5)
			done(inst, wasmModule);
			return inst.exports;
		},
		// #452: PHP's raw sockets (fsockopen, stream_socket_client) are refused: SOCKFS would turn them
		// into an outbound WebSocket that php-wasm cannot poll in workerd, and the documented contract
		// is that outbound traffic goes through the WordPress HTTP API and its host allowlist.
		websocket: { decorator: refuseSocketsDecorator((info) => console.log(JSON.stringify({ m: 'socket', refused: info }))) },
		// #563: only on an OPCACHE_REMOTE build. Without it the loader does not wrap open() at all.
		...(remoteOn() || SITE_REMOTE ? { pagefeatherOpen: (path) => remoteOpenHook(path, packs, OPCACHE_DIR) } : {}),
		// #569: only on a SITE_REMOTE build. Without it no read path is wrapped at all.
		...(SITE_REMOTE || remoteOn() ? { pagefeatherRead: (stream, kind, position, length) => remoteReadHook(stream, kind, position, length, packs) } : {}),
		// #598 / #603: prepare.sh makes the engine import its memory; the loader takes this one when set.
		...(reuse ? { pagefeatherMemory: reuse } : {}),
		// #603: the loader installs its reuse guards (the in-flight count, the retired refusals) only for a reuse
		// runtime; every other runtime runs the upstream wrappers.
		...(reuseActive() || resetReuse ? { pagefeatherReuse: true } : {}),
	});
	const php = new PHP(id);
	// #761: php-wasm copies Authorization onto HTTP_AUTHORIZATION only. Apache with
	// mod_php also sets PHP_AUTH_USER and PHP_AUTH_PW. One install covers the object
	// and approach A's Worker: both run this runtime.
	installPhpBasicAuth(php);
	// #1195: PHP_SELF as stock front controllers set it (SCRIPT_NAME . PATH_INFO), so an unknown path stays a 404.
	installPhpSelf(php);
	rt.lastBootedPhp = php;
	built = php;
	rt.runtimeBootBytes = php[__private__dont__use].HEAPU8.length; // #603 (A): what this runtime starts from
	if (instMemory) rt.memOf.set(php, instMemory); // #598: the memory the spare keeps at release
	ledger.register(php, serial, instMemory); // #394: retired runtimes stay countable while alive, with their real memory
	// php.ini overrides. PHP_INI (a JSON object) lets a deploy or a test change them.
	// A deploy (WP_SALT is set) never prints PHP errors, even for a script that
	// does not load wp-config.php (measured 2026-11-04: /wp-content/db.php did).
	const deployIni = ctx.env.WP_SALT ? { display_errors: '0', display_startup_errors: '0' } : {};
	// OPcache. Measured 2026-11-04: it cached nothing until these were set.
	// - file_update_protection=0: OPcache skips a file changed in the last 2 s.
	//   Files are written at boot and the Worker clock barely moves, so every
	//   file looked new.
	// - validate_timestamps=0: scripts never change within a deploy, and the
	//   shipped file cache is older than the files unzipped at boot.
	// - shared memory for warm requests, the file cache (shipped by opcache.sh)
	//   for a cold isolate. Warm page locally: 220 ms -> 100 ms.
	// - memory_consumption 48 (#394), was 32. At 32 the shared memory was FULL on
	//   a WooCommerce store (2,584 bytes free, 776 scripts), so every warm request
	//   reloaded about 700 scripts from the file cache (21.3 MiB inflated). On the
	//   2,609-product sample store (pf394a, 2026-11-13, one run each, same build):
	//   32: 69 of 75 front GETs booted a new isolate, WASM 99 MiB, p50 about 4.4 s;
	//   48: 11 of 75, WASM 92 MiB, home and product p50 0.85 to 1.5 s;
	//   52: 42 of 75, WASM 98 MiB. WASM grows in steps, so the size is not a dial:
	//   locally 44 and 56 both landed at 104 MiB, over the recycle line (then RECYCLE_WASM_BYTES, now RECYCLE_WASM_MIB). Change
	//   it only with measure394.py on the sample store; PHP_INI overrides it per site.
	// - blacklist /internal/eval.php (#294): php.run({ code }) writes its code to that ONE
	//   path on every call, so it is the one script that DOES change within a deploy. With
	//   validate_timestamps=0 OPcache kept the first compiled copy, and every later php.run
	//   ran it instead of its own code. opcache.sh then shipped it in opcache.zip, so on a
	//   deployed site every php.run (the install, the cron, an activation, /_mem) ran the
	//   priming run's last script: measured 2026-11-11, /_install answered an empty out and
	//   the shipped internal/eval.php.bin was runCron's code. This is also the cause of
	//   #185's "a reused runtime returns runCron's output in place of the activation".
	php.mkdir('/internal/shared');
	php.writeFile(OPCACHE_BLACKLIST, '/internal/eval.php\n');
	const opcacheIni = {
		'opcache.blacklist_filename': OPCACHE_BLACKLIST,
		'opcache.file_update_protection': '0',
		'opcache.validate_timestamps': '0',
		'opcache.file_cache_only': '0',
		// #610: 64 MB for a store (OPCACHE_MC = "64", rendered by the deploy paths), 48 for every other site
		// (opcache-size.mjs). PHP_INI is spread last, so an explicit opcache.memory_consumption still wins.
		'opcache.memory_consumption': opcacheMemoryMib(ctx.env, remoteOn() ? OPCACHE_REMOTE : null),
		'opcache.interned_strings_buffer': '4',
		'opcache.max_accelerated_files': '4000',
	};
	const userIni = JSON.parse(ctx.env.PHP_INI || '{}');
	// #582 E2: a pack index with split lazy-body files is built for opcache.pagefeather_lazy_unit=hot (the hot bodies are in the boot
	// packs and the cold ones in cold packs; the other units read whole tails or one body at a time). The loader sets it itself, BEFORE
	// the PHP_INI spread, because kind a renders no PHP_INI: an explicit PHP_INI still wins (the ini a deploy asked for is obeyed). Another
	// unit in PHP_INI on a split build is said loudly (it works, and costs the boot the split saves).
	const { ini: splitIni, warn: splitWarn } = splitUnitIni(remoteOn() ? OPCACHE_REMOTE : null, userIni);
	if (splitWarn) console.error(JSON.stringify({ m: 'split-unit', fail: splitWarn }));
	await setPhpIniEntries(php, { ...INI_DEFAULTS, ...opcacheIni, ...deployIni, ...splitIni, ...userIni });
	const tWasm = Date.now() - t0;
	const mem = () => php[__private__dont__use].HEAPU8.length;
	const memAt = { start: mem() };

	// Files, without copying at boot (measured 2026-11-04: unzip and write cost
	// about 300 ms of a cold start locally, more on Cloudflare).
	// - site.zip (deflated): each PHP file is inflated on its first read only.
	//   A page reads about a quarter of them.
	// - opcache.zip: the same, or a view of the bundled bytes if stored.
	const FS = php[__private__dont__use].FS;
	const made = new Set();
	const mkdirp = (dir) => {
		if (made.has(dir)) return;
		php.mkdir(dir);
		made.add(dir);
	};
	let count = 0;
	let fileBytes = 0;
	if (ctx.env.LAZY_CACHE_MB) {
		const mb = Number(ctx.env.LAZY_CACHE_MB);
		if (Number.isFinite(mb)) lfs.LAZY_CACHE_BYTES = Math.max(1, mb) * 1024 * 1024; // a non-numeric value keeps the default, not NaN.
	}
	// #569: the request budget, shared by the OPcache and the site packs.
	const intEnv = (v, lo, hi, dflt) => { const n = Number(v); return Number.isInteger(n) && n >= lo && n <= hi ? n : dflt; };
	const softCap = intEnv(ctx.env.REMOTE_FETCH_CAP, 0, 1000, fetchCapDefault(OPCACHE_REMOTE, REMOTE_FETCH_CAP));
	const hardCap = Math.max(softCap, intEnv(ctx.env.SITE_FETCH_CAP, 0, 1000, SITE_FETCH_CAP));
	packs.fetchBudget = createFetchBudget({ soft: softCap, hard: hardCap });
	// pagefeather#3176: the local pack store, off unless PACK_STORE=on. A copy of each pack the runtime fetched, in this object's own
	// key-value storage (see pack-store.mjs), so a later boot spends no subrequest on it. Any trouble leaves it off, loudly.
	packs.store = openPackStore(ctx.env, ctx.storage, OPCACHE_REMOTE || SITE_REMOTE, (o) => console.error(JSON.stringify(o)), ctx.storageOf);
	packs.sitePacks = null;
	packs.siteState = SITE_REMOTE ? 'none' : 'none:not-built';
	if (SITE_REMOTE) {
		// site.zip is EMPTY on this build: every site file is a remote node. Without the binding the
		// site cannot be served at all, so the boot fails, loudly (never a site with no files).
		if (!ctx.env.ASSETS) {
			packs.siteState = 'fail:no-assets-binding';
			console.error(JSON.stringify({ m: 'site-remote', fail: 'no ASSETS binding: a SITE_REMOTE build cannot serve its files' }));
			throw siteRefusal('no-assets', 'a SITE_REMOTE build without an ASSETS binding cannot serve its files');
		}
		// The lead's ruling on #570: OPcache OFF with remote sources cannot fit the fetch budget (every
		// script compiles, so every source is read: woo.py's checkout passed the hard cap of 96). Refused,
		// loudly, never a thrash.
		if (!OPCACHE_REMOTE || ctx.env.OPCACHE_REMOTE === 'off') {
			packs.siteState = 'fail:opcache-off';
			console.error(JSON.stringify({ m: 'site-remote', fail: 'OPCACHE_REMOTE is off: a SITE_REMOTE build needs the remote OPcache' }));
			throw siteRefusal('opcache-off', 'a SITE_REMOTE build with OPcache off cannot fit the fetch budget');
		}
		const siteHold = intEnv(ctx.env.SITE_HOLD_KIB, 0, 65536, SITE_HOLD_BYTES / 1024) * 1024;
		packs.siteHooks = null;
		packs.sitePacks = createRemotePacks({
			index: SITE_REMOTE, fetchPack: (name) => fetchRemotePack(name, ctx.env, OPCACHE_REMOTE, SITE_REMOTE), local: packs.store, parse: zipEntries, stats, prefix: 'rs', budget: packs.fetchBudget, limit: 'hard',
			holdBytes: siteHold, ahead: intEnv(ctx.env.REMOTE_AHEAD, 0, 4, readAheadDefault(OPCACHE_REMOTE, REMOTE_AHEAD)), retries: 1, retryDelayMs: intEnv(ctx.env.SITE_RETRY_MS, 0, 5000, 50), fetchTimeoutMs: intEnv(ctx.env.REMOTE_FETCH_TIMEOUT_MS, 0, 120000, REMOTE_FETCH_TIMEOUT_MS), log: (o) => console.error(JSON.stringify(o)),
		});
		packs.siteHooks = createSiteHooks(packs.sitePacks);
		// mr1214 (#2151): the site's nodes appear when PHP first looks a path up (lazy-fs.mjs mountLazyTree), not all at once here.
		const site = mountRemoteSite(FS, SITE_REMOTE, packs, lfs, stats);
		count += site.count;
		fileBytes += site.bytes;
		packs.siteState = `packs ${SITE_REMOTE.packs.length} hotKiB ${SITE_REMOTE.hot ? Math.round(SITE_REMOTE.hot.bytes / 1024) : 0} files ${count} cap ${hardCap} holdKiB ${Math.round(siteHold / 1024)}`;
	} else if (ctx.env.LAZY_NODES === 'on') {
		// Lazy MEMFS nodes (#218): mount the site tree by index; nodes are created
		// only when PHP first looks a path up, not ~6800 at boot. b-dosql default
		// off (the eager path below is unchanged) until this is proven for A.
		mountLazyZip(FS, '/', new Uint8Array(siteZip), lfs, stats);
	} else {
		for (const e of zipEntries(new Uint8Array(siteZip))) {
			const full = '/' + e.name;
			if (e.name.endsWith('/')) {
				mkdirp(full.slice(0, -1));
				continue;
			}
			mkdirp(full.slice(0, full.lastIndexOf('/')));
			lazyFile(FS, full, e, 'site', lfs, stats);
			count++;
			fileBytes += e.size;
		}
	}
	const tSite = Date.now() - t0 - tWasm;
	let opcacheFiles = 0;
	// #394 L1: the BOOT files of a split build, for this boot request only (dropped after it).
	packs.bootPackPaths = null;
	packs.l1State = OPCACHE_BOOT ? (ctx.env.OPCACHE_SPLIT === 'off' ? 'none:split-off' : 'none') : 'none:unsplit';
	if (OPCACHE_BOOT && ctx.env.OPCACHE_SPLIT !== 'off') {
		packs.bootPackPaths = [];
		for (const pack of await loadBootPacks(ctx.env, OPCACHE_BOOT, packs)) {
			for (const e of zipEntries(pack)) {
				if (e.name.endsWith('/')) continue;
				const full = OPCACHE_DIR + '/' + e.name;
				mkdirp(full.slice(0, full.lastIndexOf('/')));
				lazyFile(FS, full, e, 'opcache', lfs, stats);
				packs.bootPackPaths.push(full);
			}
		}
	}
	for (const e of zipEntries(new Uint8Array(opcacheZip))) {
		if (e.name.endsWith('/')) continue;
		const full = OPCACHE_DIR + '/' + e.name;
		mkdirp(full.slice(0, full.lastIndexOf('/')));
		if (e.method === 0) FS.writeFile(full, e.data(), { canOwn: true });
		else lazyFile(FS, full, e, 'opcache', lfs, stats);
		opcacheFiles++;
	}
	// #563: every OPcache file of an OPCACHE_REMOTE build, as remote nodes (opcache.zip is empty then).
	packs.remotePacks = null;
	packs.remoteState = OPCACHE_REMOTE ? 'none' : 'none:not-built';
	if (OPCACHE_REMOTE && ctx.env.OPCACHE_REMOTE === 'off') packs.remoteState = 'off';
	else if (OPCACHE_REMOTE && !ctx.env.ASSETS) {
		// No pack can be fetched: the warm scripts compile from source (OPcache's normal path). Said loudly.
		packs.remoteState = 'fallback:no-assets-binding';
		console.error(JSON.stringify({ m: 'remote', fallback: 'compile', why: 'no ASSETS binding' }));
	} else if (OPCACHE_REMOTE) {
		const cap = softCap;
		const holdBytes = intEnv(ctx.env.REMOTE_HOLD_KIB, 0, 65536, holdDefault(OPCACHE_REMOTE, REMOTE_HOLD_BYTES) / 1024) * 1024;
		// #569: the shared budget; OPcache opens stop at the soft cap (a compile), site opens go on.
		packs.segFiles.clear(); // #582 E2: this runtime's split files
		packs.remotePacks = createRemotePacks({ index: OPCACHE_REMOTE, fetchPack: (name) => fetchRemotePack(name, ctx.env, OPCACHE_REMOTE, SITE_REMOTE), local: packs.store, parse: zipEntries, stats, budget: packs.fetchBudget, limit: 'soft', fetchTimeoutMs: intEnv(ctx.env.REMOTE_FETCH_TIMEOUT_MS, 0, 120000, REMOTE_FETCH_TIMEOUT_MS), holdBytes, ahead: intEnv(ctx.env.REMOTE_AHEAD, 0, 4, planAheadDefault(OPCACHE_REMOTE, REMOTE_AHEAD)), log: (o) => console.error(JSON.stringify(o)) });
		mkdirp(OPCACHE_DIR);
		const n = mountRemoteOpcache(FS, OPCACHE_DIR, OPCACHE_REMOTE, packs, lfs, stats).count;
		packs.materialize = (path) => { try { FS.lookupPath(path); } catch { /* a missing file is the open's to report */ } };
		packs.remoteState = `packs ${OPCACHE_REMOTE.packs.length} files ${n} cap ${cap} holdKiB ${Math.round(holdBytes / 1024)}`;
		// ab1210 (#2151): start the head of the boot plan now, so its packs travel while the salts and the self-check run.
		const kicked = packs.remotePacks.kick();
		if (kicked) packs.remoteState += ` kick ${kicked}`;
	}
	const tFiles = Date.now() - t0 - tWasm;
	memAt.afterFiles = mem();

	// Keys from the WP_SALT secret, so a deployed site never uses the local ones.
	const lines = ['<?php'];
	if (ctx.env.WP_SALT) {
		lines.push(...await wpSaltLines(ctx.env.WP_SALT));
	}
	const tSalted = Date.now(); // #1022 E2: after the salts' digests (init's first I/O-like awaits)
	lines.push(`define('WP_HOME', ${JSON.stringify(origin)});`);
	// On the experimental reader path only, avoid WooCommerce's per-order
	// debug text accumulating in the persistent PHP memory file system.
	if (readerCount(ctx.env) > 0) lines.push("define('SKYPHUSION_DOSQL_WOO_STEPLOG_TEXT_OFF', true);");
	if (ctx.dbHandler && ctx.env.DB_IN_DO !== 'on') lines.push("define('PAGEFEATHER_HYPERDRIVE', true);");
	// The R2 Uploads mu-plugin turns on when the MEDIA binding exists.
	if (ctx.env.MEDIA) lines.push(`define('R2_UPLOADS', true);`);
	// Image sizes come from the Images binding (php/cf-images-editor.php).
	if (ctx.env.MEDIA && ctx.env.IMAGES) lines.push(`define('CF_IMAGES', true);`);
	// A deploy (WP_SALT is set) shows no PHP errors or database errors to visitors.
	if (ctx.env.WP_SALT) lines.push(`define('WP_DEBUG', false);`);
	// A demo site or a one-click site cannot install, update or edit plugin or theme code (site-lock.mjs).
	lines.push(...lockDefines(ctx.env));
	// Outbound HTTP through fetch() (php/http-bridge.php, #26). HTTP_BRIDGE=off: no
	// bridge, and WordPress blocks external requests, as before the bridge.
	if (ctx.env.HTTP_BRIDGE === 'off') lines.push(`define('SKYPHUSION_HTTP_BRIDGE_OFF', true);`, `define('WP_HTTP_BLOCK_EXTERNAL', true);`);
	// Variant a on a strict MySQL (PlanetScale): the sql_mode each statement
	// carries (php/hyperdrive-sql-mode.php). Use the shared allowlist.
	const sqlMode = normalizeSqlMode(ctx.env.HYPERDRIVE_SQL_MODE);
	if (sqlMode !== null)
		lines.push(`define('HYPERDRIVE_SQL_MODE', ${JSON.stringify(sqlMode)});`);
	// The object cache across requests (php/object-cache.php): only where one
	// object is the only writer. OBJECT_CACHE=off turns it off (to measure).
	if (ocDropInOn(ctx.env)) lines.push(`define('JS_OBJECT_CACHE', true);`);
	// Approach A (external MySQL through Hyperdrive; dbHandler is set): the object
	// cache across requests lives in the Worker ISOLATE Map, and there are many
	// isolates each writing the shared MySQL, so a write in one isolate never purges
	// another isolate Map. OFF by default (OBJECT_CACHE=on turns it on, to measure),
	// and only an allowlist of cross-isolate-safe groups persists; everything else,
	// above all the WooCommerce correctness groups, stays per request. See issue #218
	// and docs/research/approach-a-objectcache.md.
	if (ctx.dbHandler && ctx.env.DB_IN_DO !== 'on' && ctx.env.OBJECT_CACHE === 'on') {
		lines.push("define('JS_OBJECT_CACHE', true);");
		// #491: options never persist on A (php/object-cache-js.php drops them even when named here). #494: terms is out of the default (a stale cross-isolate term).
		const ocPersist = (typeof ctx.env.OBJECT_CACHE_GROUPS === 'string' && ctx.env.OBJECT_CACHE_GROUPS) ? ctx.env.OBJECT_CACHE_GROUPS.replace(/[^A-Za-z0-9_,-]/g, '') : 'theme_json';
		lines.push("define('JS_OBJECT_CACHE_PERSIST_GROUPS', " + JSON.stringify(ocPersist) + ");");
		const ocTtl = Math.max(0, Math.min(3600, parseInt(ctx.env.OBJECT_CACHE_TTL, 10) || 10));
		lines.push("define('JS_OBJECT_CACHE_TTL', " + ocTtl + ");");
		// #296 (2): with OBJECT_CACHE_VERSIONS=on, options persist across isolates under their exact version
		// from <prefix>skyph_cache_versions (one read per request; AFTER triggers on wp_options bump it, and
		// skip transients). Without the table (not installed, or no triggers) the #491 posture holds.
		if (ctx.env.OBJECT_CACHE_VERSIONS === 'on') lines.push("define('JS_OBJECT_CACHE_VERSIONED', 'options');");
		if (ctx.env.THEME_JSON_CACHE !== 'off') lines.push("define('JS_THEME_JSON_CACHE', true);");
	}
	// Real SQL transactions (php/real-transactions.php, #60): the database in the
	// object only. REAL_TRANSACTIONS=off turns them off (to measure).
	if (ctx.env.DOSQL_READER_TURN === true && ctx.env.DB_IN_DO === 'on') lines.push("define('PF_SQLITE_READER', true);");
	if (ctx.env.PHP_IN_DO === 'on' && ctx.env.DB_IN_DO === 'on' && ctx.env.REAL_TRANSACTIONS !== 'off') lines.push(`define('JS_REAL_TRANSACTIONS', true);`);
	// #4863: the object runs a table rebuild as one list (php/d1-pdo.php). Deno and a D1 or Bunny database do not.
	if (ctx.env.PHP_IN_DO === 'on' && ctx.env.DB_IN_DO === 'on') lines.push(`define('JS_SQL_LIST', true);`);
	// pagefeather#5264: D1 runs the writes of an ALTER TABLE as one batch.
	{ const l = sqlBatchDefine(ctx.env, Boolean(ctx.dbHandler)); if (l) lines.push(l); }
	// The editor's theme REST routes kept across requests (php/rest-route-cache.php, #53).
	// Needs the object cache. ROUTE_CACHE=off turns it off (to measure).
	if (ctx.env.PHP_IN_DO === 'on' && ctx.env.DB_IN_DO === 'on' && ctx.env.OBJECT_CACHE !== 'off' && ctx.env.ROUTE_CACHE !== 'off') lines.push(`define('JS_ROUTE_CACHE', true);`);
	// theme.json data kept across requests (php/theme-json-cache.php, #49). Needs the
	// object cache. THEME_JSON_CACHE=off turns it off (to measure).
	if (ctx.env.PHP_IN_DO === 'on' && ctx.env.DB_IN_DO === 'on' && ctx.env.OBJECT_CACHE !== 'off' && ctx.env.THEME_JSON_CACHE !== 'off') lines.push(`define('JS_THEME_JSON_CACHE', true);`);
	// Async email mu-plugin (issue #185, #856): wp_mail hands messages to the Worker.
	if (smtpPluginRelay(ctx.env)) lines.push(`define('PAGEFEATHER_PLUGIN_SMTP', true);`);
	{ const l = asyncEmailDefine(ctx.env, Boolean(ctx.dbHandler)); if (l) lines.push(l); }
	// Core application-password REST calls do not load WooCommerce (php/app-password-headroom.php).
	// A warmed isolate is already near the 128 MiB cap. WooCommerce's route table on that write
	// resets the isolate (cf759a, 2026-11-19, x-write-loss: 1). APP_PASSWORD_HEADROOM=off keeps WooCommerce.
	if (ctx.env.PHP_IN_DO === 'on' && ctx.env.DB_IN_DO === 'on' && ctx.env.APP_PASSWORD_HEADROOM !== 'off') lines.push(`define('SKYPHUSION_APP_PASSWORD_HEADROOM', true);`);
	// Product admin writes return allocator caches and cap the object cache
	// (php/product-save-headroom.php, #963). A suite-hot runtime is already
	// near 117 MiB. post.php and admin-ajax.php then reset the isolate.
	// PRODUCT_HEADROOM=off does not define the gate.
	if (ctx.env.PHP_IN_DO === 'on' && ctx.env.DB_IN_DO === 'on' && ctx.env.PRODUCT_HEADROOM !== 'off') lines.push(`define('SKYPHUSION_PRODUCT_HEADROOM', true);`);
	// Comment REST calls return allocator caches and cap the object cache
	// (php/comment-rest-headroom.php, #989). post-new.php ends near 112 MiB.
	// The recycle line keeps that runtime. The next note save then resets
	// the isolate (cf759a, 2026-11-19, x-write-loss: 1).
	// COMMENT_HEADROOM=off does not define the gate.
	if (ctx.env.PHP_IN_DO === 'on' && ctx.env.DB_IN_DO === 'on' && ctx.env.COMMENT_HEADROOM !== 'off') lines.push(`define('SKYPHUSION_COMMENT_HEADROOM', true);`);
	// Navigation REST writes free allocator caches and cap the object cache
	// (php/navigation-rest-headroom.php, #993).
	// A suite-hot runtime already sits near 101 to 114 MiB.
	// POST /wp/v2/navigation, a force delete, and /batch/v1 then fail.
	// NAV_HEADROOM=off does not define the gate.
	if (ctx.env.PHP_IN_DO === 'on' && ctx.env.DB_IN_DO === 'on' && ctx.env.NAV_HEADROOM !== 'off') lines.push(`define('SKYPHUSION_NAV_HEADROOM', true);`);
	// WOO_EXTRAS=off (#667): php/woo-extras.php forces order attribution, usage tracking,
	// marketplace suggestions and remote logging off. Unset defines nothing, so WooCommerce's
	// own defaults stay. Analytics is not one of the four options.
	if (ctx.env.WOO_EXTRAS === 'off') lines.push(`define('SKYPHUSION_WOO_EXTRAS', 'off');`);
	// WOO_HPOS_CACHE=on (#697): approach A only (the Hyperdrive dbHandler), php/woo-hpos-cache.php. Unset: nothing.
	{ const l = hposCacheDefine(ctx.env, Boolean(ctx.dbHandler)); if (l) lines.push(l); }
	// Media write trim mu-plugin (issue #189): free isolate memory on the rare admin
	// media-upload request so the attachment insert fits under the 128 MiB cap on a
	// WooCommerce-warmed b-dosql isolate. b-dosql + MEDIA only, and only the async-upload /
	// media-REST write path (php/media-write-trim.php). MEDIA_TRIM is the lever list;
	// MEDIA_TRIM=off turns it off. The value is sanitized to [a-z,] before it becomes a define.
	if (ctx.env.PHP_IN_DO === 'on' && ctx.env.DB_IN_DO === 'on' && ctx.env.MEDIA && ctx.env.MEDIA_TRIM !== 'off') {
		const mediaTrimModes = (typeof ctx.env.MEDIA_TRIM === 'string' && ctx.env.MEDIA_TRIM ? ctx.env.MEDIA_TRIM : 'wcskip,cacheflush,gc').replace(/[^a-z,]/g, '');
		if (mediaTrimModes) lines.push(`define('SKYPHUSION_MEDIA_WRITE_TRIM', ${JSON.stringify(mediaTrimModes)});`);
	}
	// AI alt text mu-plugin (php/ai-alt-text.php): caption an uploaded image that
	// has no alt text with the Workers AI binding. b-dosql + MEDIA + the AI binding
	// only; AI_ALT=off turns it off. The model is AI_ALT_MODEL (default llava-hf).
	if (ctx.env.PHP_IN_DO === 'on' && ctx.env.DB_IN_DO === 'on' && ctx.env.MEDIA && ctx.env.AI && ctx.env.AI_ALT !== 'off') lines.push(`define('SKYPHUSION_AI_ALT', true);`);
	// skyphusion-ai embeddings and Vectorize (issue #330). Both bindings, or
	// neither. The plugin reads SKYPHUSION_AI_CF_BRIDGE the way it reads
	// SKYPHUSION_AI_ALT. No gate var and no token: binding presence is the switch.
	if (cfBridgeEnabled(ctx.env)) lines.push(`define('SKYPHUSION_AI_CF_BRIDGE', true);`);
	// Zone cache purge-on-publish mu-plugin (php/zone-cache-purge.php, issue #205):
	// purge the Cloudflare ZONE edge cache (deploy/zone/) by URL when content
	// changes, through the scoped PURGE_TOKEN on the PURGE_ZONE zone. On only on the
	// DO profile with both bindings present; CACHE_PURGE=off turns it off. The token
	// stays in the Worker: PHP sends a purgeZone op and never sees it, as the AI
	// binding does for alt text.
	if (cachePurgeEnabled(ctx.env)) lines.push(`define('SKYPHUSION_CACHE_PURGE', true);`);
	// Browser Rendering PDF invoices mu-plugin (php/pdf-invoice.php, issue #227):
	// render a WooCommerce order to a PDF with the Browser Rendering binding, store it
	// in R2 and hand back a signed download URL. b-dosql + MEDIA + the BROWSER binding
	// only; PDF_INVOICE=off turns it off. The signing secret stays in the Worker, as the
	// AI binding does for alt text.
	if (pdfInvoiceEnabled(ctx.env)) lines.push(`define('SKYPHUSION_PDF_INVOICE', true);`);
	// Turnstile bot challenge on wp-login, My Account login, registration, lost
	// password, comments and WooCommerce checkout (php/turnstile-forms.php, issue
	// #250, account forms #857). Binding based, so it needs no zone and works on a
	// workers.dev host. The site key is public (it ships in the page); the secret
	// (TURNSTILE_SECRET) stays in the Worker and PHP never sees it, as the AI binding
	// does for alt text. On only when both the secret and a valid public site key are
	// set; TURNSTILE=off is the master off switch, and TURNSTILE_LOGIN /
	// TURNSTILE_REGISTER / TURNSTILE_WOO_REGISTER / TURNSTILE_LOSTPASSWORD /
	// TURNSTILE_COMMENTS / TURNSTILE_WOO=off turn a single form off. TURNSTILE_LOGIN
	// covers both logins. The site key is sanitized to a safe charset before it
	// becomes a define.
	if (turnstileEnabled(ctx.env)) {
		const tsForms = turnstileForms(ctx.env);
		lines.push(`define('SKYPHUSION_TURNSTILE', true);`);
		lines.push(`define('SKYPHUSION_TURNSTILE_SITEKEY', ${JSON.stringify(sanitizeSiteKey(ctx.env.TURNSTILE_SITEKEY))});`);
		lines.push(`define('SKYPHUSION_TURNSTILE_LOGIN', ${tsForms.login ? 'true' : 'false'});`);
		lines.push(`define('SKYPHUSION_TURNSTILE_REGISTER', ${tsForms.register ? 'true' : 'false'});`);
		lines.push(`define('SKYPHUSION_TURNSTILE_WOO_REGISTER', ${tsForms.wooRegister ? 'true' : 'false'});`);
		lines.push(`define('SKYPHUSION_TURNSTILE_LOSTPASSWORD', ${tsForms.lostpassword ? 'true' : 'false'});`);
		lines.push(`define('SKYPHUSION_TURNSTILE_COMMENTS', ${tsForms.comments ? 'true' : 'false'});`);
		lines.push(`define('SKYPHUSION_TURNSTILE_WOO', ${tsForms.woo ? 'true' : 'false'});`);
	}
	// Privacy-friendly pageview analytics mu-plugin (php/analytics-pageview.php,
	// issue #201 Phase 2): record one anonymized pageview per front-end request to
	// the Analytics Engine dataset binding. Binding based, so it needs no zone.
	// OPT-IN (a privacy implication): on only when PHP_IN_DO and DB_IN_DO are on,
	// the ANALYTICS binding is present, and WP_ANALYTICS is 'on' (the
	// analytics-engine descriptor sets it when the operator opts in). The dataset
	// binding stays in the Worker: PHP sends an analytics op and never sees it, as
	// the AI binding does for alt text.
	if (analyticsEnabled(ctx.env)) lines.push(`define('SKYPHUSION_ANALYTICS', true);`);
	php.writeFile(DOCROOT + '/wp-runtime.php', lines.join('\n') + '\n');

	const tCheck0 = Date.now(); // #1022 E2: before the self-check php.run (a boot's first pack fetches happen in it)
	// #569: the BOOT SELF-CHECK. Gate 0b's red control read files as EMPTY, with no error: a SITE_REMOTE
	// build whose read path is broken would serve empty PHP. A known remote .php is read through PHP
	// here and must match its recorded size and SHA-256, or the boot fails, loudly.
	if (SITE_REMOTE) {
		try {
			if (!SITE_REMOTE.selfcheck) throw new Error('site self-check failed: the site index has no selfcheck entry (an old site-remote.py?)');
			const r = await php.run({ code: selfCheckCode(SITE_REMOTE.selfcheck) });
			checkSelfCheck(r.text, SITE_REMOTE.selfcheck);
			packs.siteState += ' selfcheck ok';
		} catch (e) {
			packs.siteState = 'fail:selfcheck';
			console.error(JSON.stringify({ m: 'site-remote', fail: String((e && e.message) || e).slice(0, 300) }));
			throw siteRefusal('selfcheck', 'the boot self-check failed: SITE_REMOTE reads are not working');
		}
	}

	const tCheck1 = Date.now(); // #1022 E2: after the self-check
	// #5013: the run number from the start of the boot. The lock can end the run while the boot waits; a number read here
	// would be the next run's.
	php.onMessage((raw) => (runAt === ctx.runEpoch ? handleMessage(raw, runAt) : RUN_ENDED_REPLY)); // bd1201 (#1571): a run ended by the lock gets only refusals

	// The handler sends any existing file whose spelled path does not end in .php as a static file. A path is a file
	// for it only under the file's own name, so a spelling the file system forgives never yields PHP source
	// (php-source-guard.mjs; the second layer behind phpSourcePath in the request path).
	php.isFile = strictIsFile(php[__private__dont__use].FS, php.isFile.bind(php));
	php.readFileAsBuffer = tagStaticReads(php.readFileAsBuffer.bind(php), DOCROOT);
	const handler = new PHPRequestHandler({
		php,
		documentRoot: DOCROOT,
		absoluteUrl: origin,
		cookieStore: false,
		getFileNotFoundAction: () => ({ type: 'internal-redirect', uri: '/index.php' }),
	});
	instEnd();
	failed.run = null;
	if (gen !== rt.bootGen) {
		if (reuseActive()) {
			// #724 review, finding 4: superseded after instantiation (it may hold the spare). It retires through the
			// normal path NOW (no caller has run on it: the handoff below gives them the current runtime), with its
			// own serial as its drop serial, so its memory comes back as the offer, and the boot that waited for it
			// (instantiating) takes it. Never orphaned beside a second memory.
			console.log(JSON.stringify({ m: 'boot-superseded', at: 'instantiated' }));
			if (!rt.droppedAtSerial.has(php)) rt.droppedAtSerial.set(php, serial);
			rt.retirer.retire(php, true);
			rt.retirer.releaseNow(php);
			return handOff(origin, ctx, runAt);
		}
		// #566: dropped while booting: nothing will reuse this runtime, but whoever awaited this boot may still use
		// it now, so it is only queued, and the end of the next PHP run releases it.
		rt.retirer.retire(php, true);
	}
	return { php, handler, bootMs: { wasm: tWasm, site: tSite, files: tFiles, fileCount: count, fileBytes, opcacheFiles, memAt, marks: { b0: tB0, waitDone: tWaitDone, t0, wasm: tWasm, site: tSite, files: tFiles, end: Date.now(), reused: !!reuse, salted: tSalted, check0: tCheck0, check1: tCheck1, rc0, rc1: remoteCounters(stats) } } };
}
