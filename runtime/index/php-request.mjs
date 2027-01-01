// Runs the PHP request once the entry point has applied its boot refusal wrapper.
import { runSettle, phpRunFailed } from '../db-lifecycle.mjs';
import { OPCACHE_DIR } from './boot.mjs';
import { STAGE_MIN_BYTES, stageUpload, uploadSweepThrottled } from './r2-ops.mjs';
import { boundedWait, TIMED_OUT } from '../promise-bound.mjs';
import { installSiteTitle, hostFromOrigin } from '../install-title.mjs';
import { adminPasswordRoute, ADMIN_PASSWORD_PATH } from '../admin-password.mjs';
import { setAlarmRecorded, emailAlarmAt, EMAIL_DUE_KEY } from '../alarm-arm.mjs';
import { askPurgeAfterAnswer } from '../purge-after-php.mjs';
import { emailDueRoute } from '../a-cron.mjs';
import { isMediaUploadRequest, clearMarkers } from '../upload-intent.mjs';
import { phpSourcePath } from '../php-source-guard.mjs';
import { staticReadAnswer } from '../static-read.mjs';
import { adminPathRefusal, handoffUrl } from '../access-gate.mjs';
import { perfHeadersAllowed } from '../perf-headers.mjs';
import { createTrace as createQueryTrace } from '../qtrace.mjs';
import { resetFailures, platformFailures, writeLossResponse, rolledBackResponse, frameProvesRollback, statementFailureResponse, wantsJson, heldRequestMail, sqlShape as defaultShape, failedStatements as defaultFailures, readRefusal, writeRefusal, refusedReadResponse, writeOutcomeUnknown, phpCanSetLossHeader, wroteAcknowledged } from '../write-loss.mjs';
import { failedAnswerCount } from '../mail-gate.mjs';
import { ledgerOn } from '../mem-ledger.mjs';
import { recycleLine, recycleDecision } from '../recycle-line.mjs';
import { cronLostWrites, runCron } from './cron.mjs';
import { OBJECT_CACHE_BYTES, objectCacheBulkChange, ocReqBegin, ocReqForget } from './object-cache.mjs';
import { dbConnStats, shapeTableNames, undoOnceMore } from './db-bridge.mjs';
import { SEND_TIMEOUT_MS, tickMailFor, sendPending, emailDueToCron } from './email.mjs';
import { routeClass } from '../file-trace.mjs';
import { __private__dont__use } from '@php-wasm/universal';
import { readFailed, diffCounts, RunEnded, stopEndedRun, isMediaUpload } from './pure.mjs';
import { tracing, evictLazy } from './lazy-fs.mjs';
import { remoteCounters, storeDeltas, dropBootPack, endPackRequest } from './packs.mjs';
import { failuresSince } from '../activate-report.mjs';
import { aPerfLine, r2OpsSnapshot, r2OpsDelta } from '../perf-line.mjs';
import { createDbClock, dbClockOn } from '../db-clock.mjs';
import { stripOperatorHeaders } from '../operator-headers.mjs';
import { sealTokenHeaders } from '../token-headers.mjs';
import { tokensEqual } from '../token-equal.mjs';
import { probeTrace } from '../probe-trace.mjs';
import { phpRequestBody } from '../request-body.mjs';
import { INSTALL } from '../install-wordpress.mjs';
import { schedulePurge, pageCacheHeaders, notStored } from './page-cache.mjs';
import { bootPhases } from '../boot-phases.mjs';
import { memfsHeld, fsSampleWhy } from '../memfs-held.mjs';

// #4887: a failure before a frame opened. The files the request made go, or "nothing was saved" is not claimed.
async function unframedFilesGone(dbState, deleteFrameR2) {
	try {
		if (dbState.undoLog?.stranded()) return false; // #4887: rows and files are not known until a recovery
		const left = dbState.undoLog && dbState.sqlDb ? dbState.undoLog.r2Unframed(dbState.sqlDb) : null;
		if (!left) return true;
		if (left.marked) return false;
		return await deleteFrameR2(left.req, left.r2);
	} catch (e) {
		console.log(JSON.stringify({ m: 'frame-r2-delete-failed', error: String((e && e.message) || e).slice(0, 160) }));
		return false;
	}
}

export async function handleInner(workerState, req, env, url, spikeOk, maxBody, ctx) {
	const {
		sqlShape = defaultShape, failedStatements = defaultFailures,
		ENGINE_RECYCLE_MIB, BUNDLE_BUFFERS, OPCACHE_BOOT, OPCACHE_REMOTE, SITE_REMOTE, dbState, oc,
		versionsGuard, stats, rt, reuseActive, dropRuntime, dropRuntimeIdle, memIdOf, sqlMeter,
		heapSnap, HEAP_PHP_PROBE, ledgerSnapshot, ledgerLog, ISOLATE_ID, siteOrigin, callTag,
		trimStats, lfs, packs, cronCtx, boot, r2State, purge, mailState, deleteFrameR2, opcacheMark,
		opcacheStats,
	} = workerState;
	const runEpochAtStart = workerState.runEpoch; // bd1201 (#1571)
	// #5027: this run's commit handle, and how one of its PHP calls ended.
	const settle = runSettle(workerState.dbHandler, () => ocReqForget(oc, () => workerState.ENV));
	// pagefeather#5194: the frame rollback; a promise when the keys refused it and it ran again with them off.
	const undoFrame = (options) => undoOnceMore(dbState.sqlDb, dbState.sqlStorage, (retry) => dbState.undoLog.rollbackFrame(dbState.sqlDb, dbState.sqlStorage, { ...options, retry }));
	const runFailed = (run) => phpRunFailed(run, rt.lastBootedPhp?.[__private__dont__use]?.pfGrowRefused);
	probeTrace(req, 'php', { iso: ISOLATE_ID });
	oc.ocCtx = ctx; // for L2 (KV) object-cache write-through this request (#218)
	if (oc.ocL2W) oc.ocL2W.beginRequest(); // #500: the per-request PUT cap starts again
	{
		// A runtime serves only the origin it booted with (8i). The first request
		// after /_install used to boot the runtime for every later one, and that
		// request could be PHP's own socket connection back to the site: every
		// page then linked to (or answered 301 to) that request's origin. The
		// origin is now the configured site origin (siteOrigin, #33), so it does
		// not change; without SITE_ORIGIN a request for another origin boots a
		// new runtime, in the Worker as in the object.
		const origin = siteOrigin(env, url);
		if (rt.bootPromise && rt.bootOrigin !== origin) {
			workerState.runtimeDrops++;
			dropRuntimeIdle();
		}
		// #798: /_install and /_activate RUN ON THE CURRENT RUNTIME. They used to drop it first and boot a fresh one (#185:
		// "a reused runtime returns runCron's output in place of the activation"). That symptom was internal/eval.php kept
		// in OPcache (every php.run wrote that one path), fixed by its blacklist (#294). With PHP_MEMORY_REUSE off, the
		// live default, the dropped runtime's memory stayed resident beside the fresh one: 3 live memories (173 MiB
		// retired) after install, a page, /_runcron and /_activate (tests/deploy-flow-e2e.sh). That test also checks that
		// /_activate after /_runcron answers its own result.
		if (url.pathname === '/_last') return Response.json(globalThis.__lastRequest || {});
		if (url.pathname === '/_peak') {
			// ab1210 (#2151, F1): this route keeps the runtime; end the pack request on every exit (endPackRequest, packs.mjs).
			try {
				rt.bootPromise ??= boot(origin);
				const { php } = await rt.bootPromise;
				stopEndedRun(runEpochAtStart, workerState.runEpoch);
				const r = await php.run({ code: `<?php
					$a = memory_get_peak_usage(false); $b = memory_get_peak_usage(true);
					register_shutdown_function(function () use ($a, $b) { while (ob_get_level()) ob_end_clean(); echo 'PEAK' . json_encode(array('before' => array($a, $b), 'peak' => memory_get_peak_usage(false), 'peak_real' => memory_get_peak_usage(true), 'limit' => ini_get('memory_limit'), 'files' => count(get_included_files()))); });
					define('WP_USE_THEMES', true);
					ob_start(); require '/wordpress/wp-blog-header.php';` });
				return new Response(r.text.slice(r.text.indexOf('PEAK')));
			} finally {
				endPackRequest(packs, runEpochAtStart, workerState.runEpoch);
			}
		}
		if (url.pathname === '/_runcron') {
			// Run due background work off the request path (issue #185, Phase 2). WP-Cron is
			// disabled (DISABLE_WP_CRON), so nothing runs it otherwise; the DO alarm calls the
			// same runCron() on a cadence. Runs the Action Scheduler queue (the deferred WC
			// order emails) and due WP-Cron events. Spike/manual trigger and the test seam.
			// #720: already inside the request withPhp (object fetch and the Worker serve both call
			// handle inside it). Pass held so runCron does not take the lock again. The alarm calls
			// runCron without it, so that leg always takes the lock. #603 (B): the runtime is resolved in
			// runCron, under that lock.
			const mail = tickMailFor(env, dbState.sqlStorage, () => workerState.resetFailTotal, stats, mailState);
			const r = await runCron(() => (rt.bootPromise ??= boot(origin)), false, mail, { held: true }, cronCtx);
			stopEndedRun(runEpochAtStart, workerState.runEpoch); // #4966: the mail below is the next run's by then
			// Drain + SEND here too (a manual run), awaiting delivery so the response reports actual
			// sends, not enqueues (#185). The alarm uses waitUntil; a manual trigger awaits the signal.
			const drained = mailState.pendingEmails.length;
			const sp = sendPending(env, stats, mailState);
			// Bound the drain the same way the alarm does (#198): a manual /_runcron must
			// not hang on a send env.EMAIL.send will not promptly answer. sendBounded flags
			// a send still in flight at the bound; the next alarm tick (and #190's Queue)
			// re-drives it.
			let sent = 0;
			let sendBounded = false;
			if (sp) {
				const res = await boundedWait(sp, SEND_TIMEOUT_MS);
				if (res === TIMED_OUT) sendBounded = true;
				else sent = res;
			}
			return new Response(JSON.stringify({ ...r, drained, sent, mail: mail.counts, lostWrites: cronLostWrites(r, mail), ...(sendBounded ? { sendBounded: true } : {}) }), { headers: { 'content-type': 'application/json' } });
		}
		if (url.pathname === '/_activate') {
			// ab1210 (#2151, F1): this route keeps the runtime; end the pack request on every exit (endPackRequest, packs.mjs).
			try {
				// Activate a plugin, e.g. ?plugin=woocommerce/woocommerce.php. Spike only.
				rt.bootPromise ??= boot(origin);
				const { php } = await rt.bootPromise;
				stopEndedRun(runEpochAtStart, workerState.runEpoch);
				const plugin = url.searchParams.get('plugin') || '';
				// Underscores are allowed (#279: All in One SEO is all-in-one-seo-pack/all_in_one_seo_pack.php).
				// No dot, quote or second slash: the value is interpolated into the PHP below.
				if (!/^[a-z0-9_-]+\/[a-z0-9_-]+\.php$/.test(plugin)) return new Response('bad plugin', { status: 400 });
				const start = stats.calls;
				const failSeq0 = workerState.failureSeq; // #744: this run's database failures are the ones numbered after this
				let r;
				ocReqBegin(oc); // #5027: so that a rollback drops what this run cached, also in a new isolate
				try {
					r = await php.run({ code: `<?php
						define( 'WP_ADMIN', true );
						// A deploy-time activation never runs the store's queued work (#289). In an admin load,
						// Action Scheduler starts its async queue runner, and on a store with pending actions
						// that ran one inside this request; its failure (an uncaught InvalidArgumentException
						// from mark_failure) ended the request before the activation was saved. The filter is
						// pre-seeded in $wp_filter (WP_Hook::build_preinitialized_hooks), because Action
						// Scheduler reads it while wp-load runs, before any add_filter here could. The cron
						// alarm stays the one runner of that queue.
						$GLOBALS['wp_filter']['action_scheduler_allow_async_request_runner'][999]['skyphusion_activate_no_queue'] = array( 'function' => '__return_false', 'accepted_args' => 1 );
						require '/wordpress/wp-load.php';
						remove_all_actions( 'action_scheduler_run_queue' );
						require_once ABSPATH . 'wp-admin/includes/plugin.php';
						wp_set_current_user( 1 );
						// Deploy-time activation race (#35): seed WooCommerce's own attribute-taxonomies transient so
						// its admin init (wc_get_attribute_taxonomies) does not read wp_woocommerce_attribute_taxonomies
						// before the activation creates it. A cold just-deployed isolate hits this read-before-create
						// window and logs "no such table"; a warm activate does not, because the table already exists.
						// wc_get_attribute_taxonomies() checks this transient before the DB, and there are no attributes
						// at activation, so an empty seed is correct; WC_Install then creates the table and normal cache
						// invalidation takes over.
						if ( '${plugin}' === 'woocommerce/woocommerce.php' ) { set_transient( 'wc_attribute_taxonomies', array() ); }
						// The result is printed from a shutdown function, so it is printed also when a plugin
						// ends the request itself (#289): Slim SEO's activated_plugin hook redirects to its
						// settings page and calls die AFTER the activation is saved, and /_activate answered an
						// empty out for an activation that had worked (sample store, 2026-11-12). exited is true
						// when the run did not reach the end of this script.
						$GLOBALS['skyphusion_act'] = array( 'r' => null, 'done' => false, 'lock_cleared' => 0 );
						// #661: did WooCommerce really INSTALL? Activation alone is not proof. WC_Install::install() takes the
						// wc_installing lock first and, while a lock under 10 minutes old exists, returns WITHOUT installing; and
						// WordPress saves the plugin as active AFTER the activation hook. So a first attempt that died mid-install
						// (#198's cold-isolate reset) left the lock, the retry skipped the install, and deploy.sh passed on
						// "active": every request then failed the lock INSERT, and with create_roles never run, every WooCommerce
						// REST write answered 403 (#661, #791's control, 2026-11-17). Read from the table, not the cache.
						function skyphusion_wc_installed() {
							global $wpdb;
							$ver = $wpdb->get_var( "SELECT option_value FROM {$wpdb->options} WHERE option_name = 'woocommerce_version'" );
							$lock = (int) $wpdb->get_var( "SELECT COUNT(*) FROM {$wpdb->options} WHERE option_name = 'wc_installing'" );
							$roles = maybe_unserialize( $wpdb->get_var( $wpdb->prepare( "SELECT option_value FROM {$wpdb->options} WHERE option_name = %s", $wpdb->prefix . 'user_roles' ) ) );
							$caps = ( is_array( $roles ) && isset( $roles['administrator']['capabilities'] ) ) ? $roles['administrator']['capabilities'] : array();
							$code = defined( 'WC_VERSION' ) ? WC_VERSION : null;
							$ok = null !== $code && $ver === $code && 0 === $lock && ! empty( $caps['edit_products'] ) && ! empty( $caps['manage_woocommerce'] );
							return array( 'ok' => $ok, 'detail' => array( 'version' => $ver, 'code' => $code, 'lock' => $lock, 'edit_products' => ! empty( $caps['edit_products'] ), 'manage_woocommerce' => ! empty( $caps['manage_woocommerce'] ), 'lock_cleared' => $GLOBALS['skyphusion_act']['lock_cleared'] ) );
						}
						register_shutdown_function( function () {
							global $wpdb;
							$a = $GLOBALS['skyphusion_act']; $r = $a['r'];
							echo json_encode( array( 'active' => is_plugin_active( '${plugin}' ), 'error' => is_wp_error( $r ) ? $r->get_error_message() : null, 'exited' => ! $a['done'], 'db_error' => $wpdb->last_error ? $wpdb->last_error : null, 'queue_runs' => did_action( 'action_scheduler_run_queue' ), 'installed' => '${plugin}' === 'woocommerce/woocommerce.php' ? ( $w = skyphusion_wc_installed() ) && $w['ok'] : null, 'install' => '${plugin}' === 'woocommerce/woocommerce.php' ? $w['detail'] : null ) );
						} );
						// #661: a retry clears the lock its own dead attempt left. Safe because WooCommerce is NOT active yet: no
						// request loads WooCommerce, so none runs check_version or holds this lock; only an earlier /_activate can
						// have written it. With WooCommerce already active the lock is left alone (a live takeover may own it).
						if ( '${plugin}' === 'woocommerce/woocommerce.php' && ! is_plugin_active( '${plugin}' ) ) {
							$GLOBALS['skyphusion_act']['lock_cleared'] = (int) $wpdb->query( "DELETE FROM {$wpdb->options} WHERE option_name = 'wc_installing'" );
							delete_transient( 'wc_installing' );
						}
						$r = activate_plugin( '${plugin}' );
						$GLOBALS['skyphusion_act']['r'] = $r;
						// WooCommerce sends the first admin visit to its setup wizard (a 302 on /wp-admin/). A deploy has no use for it.
						delete_transient( '_wc_activation_redirect' );
						// WooCommerce makes its order tables (HPOS) on the first admin page view. dbDelta
						// first runs DESCRIBE on each missing table, which is an error by design. Make them
						// here, so that one-time step is part of the activation and not of a visitor's page.
						if ( function_exists( 'wc_get_container' ) && class_exists( 'Automattic\\\\WooCommerce\\\\Internal\\\\DataStores\\\\Orders\\\\DataSynchronizer' ) ) {
							$sync = wc_get_container()->get( 'Automattic\\\\WooCommerce\\\\Internal\\\\DataStores\\\\Orders\\\\DataSynchronizer' );
							if ( ! $sync->check_orders_table_exists() ) $sync->create_database_tables();
						}
						// db_error (the last database error of this run) and queue_runs (did Action Scheduler run
						// its queue in this request) are printed by the shutdown function above (#289).
						$GLOBALS['skyphusion_act']['done'] = true;` });
					const settled = await settle(runFailed(r));
					if (settled && settled.failed) throw new Error('the last database COMMIT failed: ' + settled.error.slice(0, 200));
				} catch (e) {
					// #4966: an ended run drops nothing, the runtime is the next run's by then. Its error goes to the log, not the answer.
					if (runEpochAtStart !== workerState.runEpoch) console.log(JSON.stringify({ m: 'activate-ended-run', error: String((e && e.message) || e).slice(0, 200) }));
					stopEndedRun(runEpochAtStart, workerState.runEpoch);
					await settle(runFailed(e)); // #5027
					stopEndedRun(runEpochAtStart, workerState.runEpoch); // the run can end during that wait
					dropRuntime();
					return new Response('activate failed: ' + String((e && e.message) || e), { status: 500 });
				}
				// #798: the runtime is KEPT after an activation. WordPress reads the active plugins from the database on every
				// request, so the next request loads the new plugin on this runtime; a drop here made that request boot beside
				// this runtime's uncollected memory. A FAILED activation (the catch above) still drops: its runtime is not trusted.
				// #744: dbFailures names each failed statement of this run (its error and SQL, bounded), which the 2,000-character
				// errors cut hid: WooCommerce's cart-page probe failed mid-query and showed only the query head.
				return new Response(JSON.stringify({ out: r.text.slice(-2000), errors: String(r.errors).slice(0, 2000), d1: stats.calls - start, dbFailures: failuresSince(stats.failures, failSeq0) }), { headers: { 'content-type': 'application/json' } });
			} finally {
				endPackRequest(packs, runEpochAtStart, workerState.runEpoch);
			}
		}
		if (url.pathname === '/_opcache-dump') {
			// ab1210 (#2151, F1): this route keeps the runtime; end the pack request on every exit (endPackRequest, packs.mjs).
			try {
				// Zip of the OPcache file cache, for opcache.sh. Run it after the e2e
				// requests, so it holds the scripts real pages use.
				// x-isolate and x-runtime-drops: opcache.sh needs the isolate it started with
				// and 0 drops, so one runtime compiled everything the pages used.
				const dumpHeaders = { 'x-isolate': ISOLATE_ID, 'x-runtime-drops': String(workerState.runtimeDrops), 'x-runtimes': String(rt.runtimeSerial) };
				if (!rt.bootPromise) return new Response('not booted', { status: 409, headers: dumpHeaders });
				if (OPCACHE_REMOTE) return new Response('OPcache dump is unavailable with remote packs', { status: 409, headers: dumpHeaders });
				const { php } = await rt.bootPromise;
				const files = {};
				const walk = (dir) => {
					for (const name of php.listFiles(dir)) {
						const p = dir + '/' + name;
						if (php.isDir(p)) walk(p);
						else if (!p.endsWith('/wordpress/wp-runtime.php.bin')) files[p.slice(OPCACHE_DIR.length + 1)] = php.readFileAsBuffer(p);
					}
				};
				walk(OPCACHE_DIR);
				const { zipSync } = await import('fflate');
				// Deflated: with WooCommerce, a stored zip passes the 64 MiB Worker size
				// limit. The Worker inflates each file on its first read only.
				return new Response(zipSync(files, { level: 6 }), { headers: { 'content-type': 'application/zip', 'x-files': String(Object.keys(files).length), ...dumpHeaders } });
			} finally {
				endPackRequest(packs, runEpochAtStart, workerState.runEpoch);
			}
		}
		if (url.pathname === '/_trace') {
			// The file reads recorded since the last call (FILE_TRACE=on, #394 M0), then cleared.
			return Response.json({ on: tracing(workerState.ENV), ...lfs.fileTrace.drain() });
		}
		if (url.pathname === '/_mem') {
			// ab1210 (#2151, F1): this route keeps the runtime; end the pack request on every exit (endPackRequest, packs.mjs).
			try {
				if (!rt.bootPromise) return Response.json({ booted: false });
				const { php, bootMs } = await rt.bootPromise;
				stopEndedRun(runEpochAtStart, workerState.runEpoch);
				const r = await php.run({ code: '<?php echo json_encode(array("opcache" => ini_get("opcache.enable"), "mc" => ini_get("opcache.memory_consumption"), "fco" => ini_get("opcache.file_cache_only"), "cached" => function_exists("opcache_get_status") && ($st = opcache_get_status(false)) ? $st["opcache_statistics"]["num_cached_scripts"] : null, "mem" => isset($st["memory_usage"]) ? $st["memory_usage"] : null, "pf" => function_exists("pagefeather_opcache_stats") ? pagefeather_opcache_stats() : null, "lb" => (isset($st) && is_array($st) && isset($st["pagefeather_lazy_bodies"])) ? $st["pagefeather_lazy_bodies"] : null));' });
				return Response.json({ bootMs, wasmMemoryBytes: php[__private__dont__use].HEAPU8.length, fileBytes: bootMs.fileBytes, fileCount: bootMs.fileCount, memAt: bootMs.memAt, ini: JSON.parse(r.text || '{}'), remote: packs.remotePacks ? packs.remotePacks.tuning() : null, split: [...packs.segFiles.keys()].length });
			} finally {
				endPackRequest(packs, runEpochAtStart, workerState.runEpoch);
			}
		}
		if (url.pathname === '/_heap') {
			// ab1210 (#2151, F1): this route keeps the runtime; end the pack request on every exit (endPackRequest, packs.mjs).
			try {
				// hb1202 (#1591): the heap instrument at rest. The spike token is already checked (every /_ path). ?boot=1 boots a
				// runtime first, so the reading is of a booted runtime that has served no request. The JS side (heap-reading.mjs, the
				// memory ledger) and the PHP-visible side (OPcache, extensions). It runs one small PHP request, like /_mem.
				if (env.HEAP_PROBE !== 'on') return new Response('Not Found', { status: 404 }); // off by default, like /_headroom
				if (url.searchParams.get('boot') === '1') rt.bootPromise ??= boot(origin);
				if (!rt.bootPromise) return Response.json({ booted: false });
				const { php } = await rt.bootPromise;
				stopEndedRun(runEpochAtStart, workerState.runEpoch);
				const r = await php.run({ code: HEAP_PHP_PROBE });
				let phpSide;
				try { phpSide = JSON.parse(r.text || '{}'); } catch { phpSide = { parse_error: true }; }
				return Response.json({ iso: ISOLATE_ID, rt: rt.runtimeSerial, served: rt.runtimeServed, heap: heapSnap(), ledger: ledgerSnapshot('heap-route'), php: phpSide });
			} finally {
				endPackRequest(packs, runEpochAtStart, workerState.runEpoch);
			}
		}
		if (url.pathname === '/_memprobe') {
			// ab1210 (#2151, F1): this route keeps the runtime; end the pack request on every exit (endPackRequest, packs.mjs).
			try {
				// Decompose the Woo-warmed admin-upload working set (issue #189), so the biggest
				// FREEABLE chunk is visible. Bootstraps WordPress in the admin-upload context
				// (WooCommerce active, the wp-admin media includes) and reports memory at each
				// phase, the OPcache breakdown, and WooCommerce's share of loaded files, classes
				// and functions; the Worker adds the WASM heap size and the cross-request object
				// cache. Spike-token gated (every /_ path is). A measurement run: it loads
				// WooCommerce into the runtime, so run it on an isolate you are done measuring.
				rt.bootPromise ??= boot(origin);
				const { php } = await rt.bootPromise;
				stopEndedRun(runEpochAtStart, workerState.runEpoch);
				const r = await php.run({ code: `<?php
					$P = array('limit' => ini_get('memory_limit'), 'use_zend_alloc' => (memory_get_usage(true) > 0 ? '1' : '0')); // #547: not getenv, which php-wasm sets to "0" itself
					$heap = function () {
						if (!function_exists('post_message_to_js')) { return null; }
						$r = json_decode(post_message_to_js(json_encode(array('probeMem' => 1))), true);
						return (is_array($r) && isset($r['wasm'])) ? $r['wasm'] : null;
					};
					register_shutdown_function(function () use (&$P, $heap) {
						while (ob_get_level()) { ob_end_clean(); }
						$P['wasm_end'] = $heap();
						// memory_get_usage reports 0 under USE_ZEND_ALLOC=0 (the Zend allocator is
						// bypassed), so the wasm_* heap samples above are the memory of record.
						$P['php_mem_end'] = memory_get_usage(true);
						$P['php_mem_peak'] = memory_get_peak_usage(true);
						if (function_exists('opcache_get_status')) {
							$st = @opcache_get_status(false);
							if (is_array($st)) {
								$P['opcache'] = array(
									'used' => isset($st['memory_usage']['used_memory']) ? $st['memory_usage']['used_memory'] : null,
									'free' => isset($st['memory_usage']['free_memory']) ? $st['memory_usage']['free_memory'] : null,
									'wasted' => isset($st['memory_usage']['wasted_memory']) ? $st['memory_usage']['wasted_memory'] : null,
									'scripts' => isset($st['opcache_statistics']['num_cached_scripts']) ? $st['opcache_statistics']['num_cached_scripts'] : null,
									'interned_used' => isset($st['interned_strings_usage']['used_memory']) ? $st['interned_strings_usage']['used_memory'] : null,
								);
							}
						}
						$inc = get_included_files();
						$tot = 0; $wc_files = 0; $wc_bytes = 0;
						foreach ($inc as $f) {
							$sz = @filesize($f);
							if ($sz !== false) { $tot += $sz; }
							if (strpos($f, '/plugins/woocommerce/') !== false) { $wc_files++; if ($sz !== false) { $wc_bytes += $sz; } }
						}
						$wc_classes = 0;
						foreach (get_declared_classes() as $c) { if (stripos($c, 'woocommerce') !== false) { $wc_classes++; } }
						$fns = get_defined_functions();
						$user_fns = isset($fns['user']) ? $fns['user'] : array();
						$wc_fns = 0;
						foreach ($user_fns as $fn) { if (stripos($fn, 'woocommerce') !== false || strpos($fn, 'wc_') === 0) { $wc_fns++; } }
						$P['included'] = array('count' => count($inc), 'bytes' => $tot);
						$P['woocommerce'] = array('files' => $wc_files, 'file_bytes' => $wc_bytes, 'classes' => $wc_classes, 'functions' => $wc_fns);
						$P['classes_total'] = count(get_declared_classes());
						$P['user_functions'] = count($user_fns);
						echo 'PROBE' . json_encode($P);
					});
					$P['wasm_start'] = $heap();
					if (!defined('WP_ADMIN')) { define('WP_ADMIN', true); }
					$_SERVER['REQUEST_URI'] = '/wp-admin/';
					require '/wordpress/wp-load.php';
					$P['wasm_after_wp_load'] = $heap();
					if (function_exists('wp_set_current_user')) { wp_set_current_user(1); }
					require_once ABSPATH . 'wp-admin/includes/image.php';
					require_once ABSPATH . 'wp-admin/includes/media.php';
					require_once ABSPATH . 'wp-admin/includes/admin.php';
					$P['wasm_after_media_includes'] = $heap();` });
				let phpSide;
				const marker = r.text.indexOf('PROBE');
				try { phpSide = JSON.parse(r.text.slice(marker + 5)); } catch { phpSide = { parse_error: true, raw: r.text.slice(Math.max(0, marker), marker + 500) }; }
				return Response.json({
					wasmMemoryBytes: php[__private__dont__use].HEAPU8.length,
					recycleThresholdBytes: recycleLine(env, ENGINE_RECYCLE_MIB).bytes,
					objectCache: { entries: oc.objectCache.size, bytes: oc.objectCacheBytes, capBytes: OBJECT_CACHE_BYTES },
					php: phpSide,
				});
			} finally {
				endPackRequest(packs, runEpochAtStart, workerState.runEpoch);
			}
		}
		try {
			if (!workerState.isolateStart) workerState.isolateStart = Date.now(); // #474: the isolate's first request
			shapeTableNames(dbState); // #1619: read the table names once, before any failure needs them
			workerState.ledgerActive = ledgerOn(env, req.headers.get('x-mem-ledger'), await perfHeadersAllowed(req, env));
			workerState.heapOk = spikeOk && env.HEAP_PROBE === 'on' && /(^|,)\s*heap\s*(,|$)/i.test(req.headers.get('x-mem-trace') || ''); // hb1202 (#1591): the spike token itself, never PERF_HEADERS=on
			workerState.qtrace = (await tokensEqual(req.headers.get('x-spike-token'), env.SPIKE_TOKEN)) && req.headers.get('x-pf-qtrace') === '1' ? createQueryTrace() : null;
			// pq1210 (#2099, TM-PQ1210-1): DB_CLOCK_TICK=on (exactly) or a valid spike token AND x-pf-db-clock: 1. The var form makes no qtrace.
			workerState.dbClockCur = (await dbClockOn(env, req.headers)) ? createDbClock({ on: true, inflight: () => workerState.fetchesInFlight }) : null;
			workerState.ledgerId = workerState.ledgerActive ? (await memIdOf(req, env)).id || null : null;
			workerState.ledgerFailLogged = false;
			sqlMeter.reset();
			workerState.ledgerInfl0 = { n: stats.inflates, b: stats.inflateBytes, r: stats.reinflates, ae: lfs.inflateArena ? lfs.inflateArena.counts.evicts : 0 };
			if (workerState.ledgerActive) ledgerLog('start');
			const tBoot = Date.now();
			const booted = !rt.bootPromise;
			// #2201: a cold boot starts the boot statements now, on a connection of their own (a warm runtime has nothing to overlap; off: nothing happens).
			if (booted && workerState.dbHandler && typeof workerState.dbHandler.prefetchStart === 'function') workerState.dbHandler.prefetchStart(env);
			const pf0 = workerState.dbHandler && typeof workerState.dbHandler.prefetchStats === 'function' ? workerState.dbHandler.prefetchStats() : null; // #2201 (P11)
			if (tracing(workerState.ENV)) lfs.fileTrace.begin({ cls: routeClass(req.method, url.pathname, url.search), method: req.method, path: url.pathname, boot: booted ? 1 : 0 });
			const remote0 = remoteCounters(stats);
			const conn0 = dbConnStats(workerState.dbHandler); // #1169
			const frame0 = dbState.undoLog ? dbState.undoLog.counts() : null; // #352: the frame counts, before this request
			rt.bootPromise ??= boot(origin);
			const { php, handler, bootMs } = await rt.bootPromise;
			stopEndedRun(runEpochAtStart, workerState.runEpoch); // #4960: /_frame-probe, /_admin-password and /_install start PHP below
			const bootWaitMs = Date.now() - tBoot;
			const wasm0 = php[__private__dont__use].HEAPU8.length;
			ocReqBegin(oc); // #766
			// #1039: at the start of a media upload, sweep stale markers (once per 10 minutes per site) so a dead
			// upload's name is free before this upload picks one. Marking itself is armed later, around handler.request.
			// Null here so a request that died before its clear cannot collect this request's keys.
			r2State.uploadRun = null;
			// #4447: never on a pool object. PHP's request to its own host can bring an upload there; the next upload in the
			// Worker, or a cron tick, sweeps.
			if (workerState.dbHandler && !(ctx && ctx.overflowed) && isMediaUploadRequest(req.method, url.pathname, url.search)) await uploadSweepThrottled(env, r2State);
			const start = { dbTables: { ...stats.dbTables }, ocGroups: { ...stats.ocGroups }, r2: r2OpsSnapshot(stats.r2), calls: stats.calls, ms: stats.ms, fail: stats.failures.length, log: stats.log.length, rowsRead: stats.rowsRead, rowsWritten: stats.rowsWritten, inflates: stats.inflates, inflateBytes: stats.inflateBytes, reinflates: stats.reinflates, lazyWrites: stats.lazyWrites, rfN: stats.rfN, rfBytes: stats.rfBytes, rfMs: stats.rfMs, rfFail: stats.rfFail, rfCapped: stats.rfCapped, rsN: stats.rsN, rsBytes: stats.rsBytes, rsMs: stats.rsMs, rsFail: stats.rsFail, rsCapped: stats.rsCapped, rsRetry: stats.rsRetry, ocCalls: stats.ocCalls, ocHits: stats.ocHits, l2N: stats.l2N, l2Ms: stats.l2Ms, l2Hits: stats.l2Hits, httpCalls: stats.httpCalls, httpMs: stats.httpMs, txnOps: stats.txnOps, undoRows: stats.undoRows };
			const delta = () => ({ calls: stats.calls - start.calls, ms: stats.ms - start.ms, failures: stats.failures.slice(start.fail), log: stats.log.slice(start.log) });
			const t0 = Date.now();
			// #352 the forced-reset proof (a MEASUREMENT that KILLS the isolate; spike token and HEADROOM_PROBE=on,
			// the /_headroom kill probe's gate). plain: option A, then grow the PHP heap until the isolate resets,
			// then option B: with REQUEST_FRAMES=on both must be gone after recovery. point: the same with a DDL
			// (a commit point) after A: A must be KEPT. check: read A and B back (a later request, after recovery).
			if (url.pathname === '/_frame-probe' && spikeOk && env.HEADROOM_PROBE === 'on') {
				const mode = url.searchParams.get('mode') || 'plain';
				const tag = String(url.searchParams.get('tag') || 'p').replace(/[^a-z0-9]/gi, '').slice(0, 16) || 'p';
				if (mode === 'check') {
					const r = await php.run({ code: `<?php require '/wordpress/wp-load.php'; echo json_encode(array('a' => get_option('pf352_${tag}_a', null), 'b' => get_option('pf352_${tag}_b', null)));` });
					return new Response(r.text, { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
				}
				const point = mode === 'point' ? "$wpdb->query('CREATE TABLE IF NOT EXISTS pf352_probe_ddl (a INTEGER)');" : '';
				const r = await php.run({ code: `<?php require '/wordpress/wp-load.php'; global $wpdb; update_option('pf352_${tag}_a', 'A', false); ${point} $keep = array(); for ($i = 0; $i < 64; $i++) { $keep[] = str_repeat('x', 8 << 20); } update_option('pf352_${tag}_b', 'B', false); echo 'survived';` });
				return new Response(String(r.text).slice(0, 200), { headers: { 'cache-control': 'no-store' } });
			}
			if (url.pathname === ADMIN_PASSWORD_PATH) {
				// #1375: one user's password on an installed site. The password is a header
				// the PHP reads from a file. It is not in this script, a log line, or the
				// answer. The runtime stays, as /_install does (#756).
				return adminPasswordRoute({ req, spikeOk, php, settle, failed: runFailed });
			}
			if (url.pathname === '/_install') {
				php.writeFile('/tmp/admin-password', req.headers.get('x-admin-password') || (env.SPIKE_TOKEN ? '' : 'local-spike-password'));
				php.writeFile('/tmp/admin-email', req.headers.get('x-admin-email') || env.ADMIN_EMAIL || 'admin@example.com');
				php.writeFile('/tmp/site-timezone', req.headers.get('x-site-timezone') || env.SITE_TIMEZONE || 'America/Detroit');
				// #1098: header, then the recorded SITE_TITLE, then the site name, then the
				// site origin's host, then this request's host. "internal" is not a title.
				php.writeFile('/tmp/site-title', installSiteTitle({
					title: req.headers.get('x-site-title') || env.SITE_TITLE || '',
					siteName: req.headers.get('x-site-name') || env.SITE_NAME || '',
					host: hostFromOrigin(env.SITE_ORIGIN) || hostFromOrigin(url.origin),
				}));
				let out, errors, commitLost = false;
				// #3851: the installer must not read an older database's values. #4016: it does not run when the token stays.
				if (!(await objectCacheBulkChange(oc))) return Response.json({ errors: 'The object cache token could not be changed, so the install did not run.', out: '', bootMs, ms: Date.now() - t0, d1: delta() }, { status: 503 });
				stopEndedRun(runEpochAtStart, workerState.runEpoch); // #4960
				try {
					const r = await php.run({ code: INSTALL });
					out = r.text;
					errors = r.errors;
					const settled = await settle(runFailed(r));
					if (settled && settled.failed) { commitLost = true; errors = 'the last database COMMIT failed: ' + settled.error.slice(0, 200); }
				} catch (e) {
					if (e && e.runEnded) throw e;
					stopEndedRun(runEpochAtStart, workerState.runEpoch);
					const settled = await settle(runFailed(e)); // #5027: a fatal error commits nothing, a plugin's exit(1) does
					commitLost = Boolean(settled && settled.failed);
					out = String((e && e.message) || e);
					errors = 'PHP exited non-zero';
				}
				if (commitLost) out = ''; // #5027: not "installed": the caller asks again
				// #756: the runtime is KEPT, so the first page reuses it. Dropping it here (a claim from the first D1
				// spike, never measured) made the first page boot a second runtime beside this one's WebAssembly
				// memory, which V8 had not yet collected, and the isolate died of exceededMemory: 6 of 6
				// install-then-page deploys; with it kept, 0 of 3 (#756, lean, wfp). #185's reuse hazard (a reused
				// runtime ran the previous php.run's code) was
				// internal/eval.php in OPcache, fixed by its blacklist (#294). A runtime over the recycle line
				// is still recycled by the next request's run, as any other one is.
				const moved = await objectCacheBulkChange(oc); // the database changed outside WordPress's cache
				const tail = out.length > 6000 ? out.slice(-6000) : out;
				// #4016: a 503 makes the caller ask again, and that request changes the token before it answers "already".
				const notMoved = moved ? '' : 'The install ran, but the object cache token could not be changed afterwards. Run it again.\n';
				return Response.json({ bootMs, ms: Date.now() - t0, out: tail, errors: (notMoved + String(errors)).slice(0, 4000), d1: delta() }, commitLost ? { status: 503 } : { status: moved ? 200 : 503 });
			}
			// A path that names a PHP file but does not end in .php (a slash, %2F, a backslash or a NUL after the name) is
			// refused here: the request handler below would send the file's SOURCE as a static file (php-source-guard.mjs).
			if (phpSourcePath(url.pathname)) return new Response('Not Found', { status: 404, headers: { 'cache-control': 'no-store' } });
			// @php-gate-begin
			{ const adminRefused = adminPathRefusal(req.url); if (adminRefused) return adminRefused; } // #1700: the second layer, at the one call that hands a request to PHP
			// @php-gate-end
			const headers = {};
			req.headers.forEach((v, k) => (headers[k] = v));
			// The operator switches PHP reads (the AST-cache bypass #173, the object cache off, the memory trace and its
			// switches #434, the WooCommerce deferral A/B #768, the throwaway's global-styles reset #1401) reach PHP only
			// with a valid spike token (operator-headers.mjs).
			stripOperatorHeaders(headers, spikeOk);
			sealTokenHeaders(headers, spikeOk); // #1650: the token headers never reach PHP; a Worker-set marker says the token was valid (token-headers.mjs)
			let body;
			if (env.MEDIA && isMediaUpload(req, url) && Number(req.headers.get('content-length') || 0) > STAGE_MIN_BYTES) {
				const staged = await stageUpload(req, env);
				body = staged.body;
				headers['content-type'] = staged.contentType;
				headers['content-length'] = String(body.length);
			} else {
				body = await phpRequestBody(req); // #1344: a GET's JSON body reaches PHP, as on stock (request-body.mjs)
			}
			if (runEpochAtStart !== workerState.runEpoch) throw new RunEnded();
			if (body && body.length > maxBody) return new Response('request body too large', { status: 413 });
			purge.purgeRequested = false;
			mailState.pendingEmails = [];
			mailState.emailDueRequest = false;
			const r2before = JSON.stringify(stats.r2);
			const r2start = JSON.parse(r2before);
			// OPcache counters before and after (two extra php.run calls): on a boot request, where a cold boot's CPU is
			// (#1253, #1169 issuecomment-7065037907), and when a spike-token holder asks (#1078). opCompiled from the file
			// cache: the .bin files written during the request (opcachePlain, stats.opRewrites).
			const wantOpcache = booted || (spikeOk && req.headers.get('x-perf-opcache') === '1');
			const op0 = wantOpcache ? opcacheMark(await opcacheStats(php), php) : null;
			// #4957: the lock can end this run during that await. PHP must not start then, and the upload marks below are the next run's.
			stopEndedRun(runEpochAtStart, workerState.runEpoch);
			workerState.lastR2Trace = null; // #1424: this request's R2 trace only
			const tPhp = Date.now();
			// #1039: approach A marks each R2 key this request creates. Armed here, after the early returns, so a
			// probe or /_install does not leave markers it never clears.
			r2State.uploadRun = workerState.dbHandler ? [] : null;
			workerState.lastMemTrace = null;
			const r = await handler.request({ url: handoffUrl(url.origin, url.pathname, url.search), method: req.method, headers, body }).catch(staticReadAnswer); // #4489: a failed static read has its own answer
			if (runEpochAtStart !== workerState.runEpoch) throw new RunEnded(); // bd1201 (#1571): this run was ended by the lock while it waited; nothing below may touch the new run
			// #5027: autocommit off. handler.request resolves after PHP's request shutdown (shutdown functions, the `shutdown`
			// hook, session handlers, destructors, output), so no statement of this request can follow: the COMMIT goes here.
			// Exit code 255 is a fatal error; exit, die and wp_die are a normal end.
			const settled = await settle(runFailed(r));
			if (runEpochAtStart !== workerState.runEpoch) throw new RunEnded();
			const commitFailed = Boolean(settled && settled.failed);
			// #716: NOT CPU. Date.now() moves only at I/O on Cloudflare, so this is PHP's wall time at I/O points; a CPU-bound
			// render reads near 0. Cite the invocation's $workers.cpuTimeMs for CPU (docs/research/perf-dosql.md, "Citing CPU").
			const phpOnlyMs = Date.now() - tPhp;
			// #1039: PHP answered, any status. This request's files stay; its markers go in waitUntil.
			// A kill before this line leaves the markers, and the sweep decides. #5027: so does a rollback or a failed COMMIT,
			// which can leave a file that no row names.
			if (!(settled && (settled.rolledBack || settled.failed)) && r2State.uploadRun && r2State.uploadRun.length) {
				const keys = r2State.uploadRun.slice();
				const p = clearMarkers(workerState.ENV.MEDIA, keys);
				if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(p);
				else await p;
			}
			r2State.uploadRun = null;
			const op1 = wantOpcache ? opcacheMark(await opcacheStats(php), php) : null;
			// Approach A: close this request's MySQL connection after the response.
			if (workerState.dbHandler) (ctx ? ctx.waitUntil(workerState.dbHandler.end()) : workerState.dbHandler.end());
			if (ctx && ctx.exports && purge.purgeRequested) schedulePurge(ctx, workerState.ENV, purge);
			const out = new Headers();
			// In the PHP object, the object itself coalesces the purges of the whole site (issue #78).
			// x-cache-purge (scheduled or coalesced) is for tests.
			// #935: PHP has already answered. The page-cache purge is a storage call after that.
			// A platform reset there threw into the bare internal error catch. A finished
			// force-delete then came back as text, and a REST client could not parse it.
			// The lost-write return below still replaces this answer. A purge miss does not.
			// #1007: a failed purge is never swallowed. purge-after-php.mjs logs it and hands back one retry, which is
			// called below once the runtime is dropped (a reset) or once the answer is built (any other failure).
			let purgeReset = null;
			let purgeRetry = null;
			if (ctx && ctx.requestPurge && purge.purgeRequested) {
				const pa = await askPurgeAfterAnswer(ctx, url.pathname);
				if (pa.header != null) out.set('x-cache-purge', pa.header);
				purgeReset = pa.resetKind;
				purgeRetry = pa.retry;
			}
			const d = delta();
			// A write lost to an isolate memory reset (#350, write-loss.mjs): PHP's answer is replaced,
			// whatever its status, before any of its headers (a Set-Cookie for a session that was not
			// stored) is copied. The statements before the reset may be saved, so no "try again".
			const lost = resetFailures(d.failures);
			// Async email (issue #185): hand the collected messages to the send_email binding off the
			// request path, so checkout never waits on delivery. No binding, no MAIL_FROM, or no ctx:
			// sendPending drops them and says so. Decided only AFTER the lost writes are counted (#368,
			// HOLD): a request with a loss sends no mail, and each held mail is an email-held event.
			if (runEpochAtStart !== workerState.runEpoch) throw new RunEnded();
			if (mailState.pendingEmails.length) {
				// #1633: a request that answers a failure from its own statements (a platform failure that is not the memory text, a
				// refused read or write) holds its mail too; the numeric loss is the only one counted above.
				const failedAnswer = lost ? 0 : failedAnswerCount(d.failures, { platformFailures, readRefusal, writeRefusal });
				const plan = heldRequestMail(mailState.pendingEmails, lost || failedAnswer || (commitFailed ? 1 : 0), { method: req.method, path: url.pathname, ...(lost ? {} : { why: 'statement-failure' }) });
				for (const e of plan.events) console.log(JSON.stringify(e));
				if (plan.events.length) mailState.pendingEmails = [];
				else if (ctx && ctx.mailGate) ctx.mailGate.defer(); // #1633: in an object, sent only after the frame closed (the fetch releases it)
				else if (ctx && ctx.waitUntil) {
					const sp = sendPending(env, stats, mailState);
					if (sp) ctx.waitUntil(sp);
				}
			}
			if (lost) {
				if (workerState.ledgerActive) ledgerLog('write-loss', { lost });
				const ocForgot = ocReqForget(oc, () => workerState.ENV); // #766: what this request cached after its failed statements is not kept
				// #794: and what it WROTE is not kept either. A value it derived from a failed read (an add_option of a
				// default over a real value whose read failed) would outlive every cache and deploy. The storage failure
				// is the platform's, so the frame is rolled back now, as the next isolate's recover() would (undo-log.mjs).
				let rb = null;
				try { rb = dbState.undoLog && dbState.sqlDb ? undoFrame() : null; if (rb?.then) rb = await rb; } catch (e) { console.log(JSON.stringify({ m: 'frame-rollback-failed', error: String((e && e.message) || e).slice(0, 160) })); }
				// #5194: a retry with the keys off waits. A run that the lock ended in that wait goes no further.
				if (runEpochAtStart !== workerState.runEpoch) throw new RunEnded();
				// #4902: the cleanup takes the run's epoch when it is called, so call it with no wait after the rollback.
				const deleting = rb ? deleteFrameR2(rb.req, rb.r2) : null;
				deleting?.catch(() => {}); // awaited below
				if (rb) console.log(JSON.stringify({ m: 'frame-rolled-back', at: 'reset-failure', req: rb.req, undone: rb.undone, points: rb.points, path: url.pathname, ...(await memIdOf(req, env)) }));
				const json = wantsJson(url.pathname, url.search, req.headers.get('accept'));
				// #1039: and the files it created are gone too, or "nothing was saved" is not claimed.
				const filesGone = deleting ? await deleting : true;
				// "Nothing was saved" only on the proof, the frame's own row as /_frame reads it (#352). Read after the deletes,
				// which name the row rolled back (#4887).
				const fr = rb && dbState.undoLog ? dbState.undoLog.status(dbState.sqlDb, rb.req) : null;
				const rolled = filesGone && frameProvesRollback(fr) ? rolledBackResponse(json, 'memory', fr.undone) : null;
				const wl = writeLossResponse(lost, json);
				const answer = rolled || wl;
				// phpStatus is PHP's status before this replacement. answered is the status returned below (#596).
				console.log(JSON.stringify({ '@event': 'write-loss', m: 'write-loss', method: req.method, path: url.pathname, failed: lost, rolledBack: !!rolled, ocDropped: ocForgot.n, ocDroppedGroups: ocForgot.groups, phpStatus: r.httpStatusCode, firstSql: sqlShape(d.failures[0].sql), failedStmts: failedStatements(d.failures), failedTotal: d.failures.length, ...(await memIdOf(req, env)), ...callTag(ctx), answered: wl.status }));
				if (runEpochAtStart === workerState.runEpoch) dropRuntime(); // the runtime saw the reset; the next request boots a new one. #4966: the lock may have ended this run during the file deletes
				if (purgeRetry) purgeRetry(); // #1007: the statements before the reset may be saved, so their pages too
				return new Response(answer.body, { status: answer.status, headers: answer.headers });
			}
			// #5027: the last COMMIT failed or had no answer: never PHP's own answer.
			if (commitFailed) {
				const wrote = wroteAcknowledged(d.log);
				const saved = settled.unknown || wrote || writeOutcomeUnknown(d.failures);
				const sf = statementFailureResponse(d.failures.length + 1, wantsJson(url.pathname, url.search, req.headers.get('accept')), saved, req);
				console.log(JSON.stringify({ '@event': 'statement-failure', m: 'statement-failure', class: 'commit', method: req.method, path: url.pathname, errno: settled.errno, wrote, answered: sf.status, phpStatus: r.httpStatusCode, ocDropped: settled.dropped?.n ?? 0, ...(await memIdOf(req, env)), ...callTag(ctx) }));
				if (purgeRetry && saved) purgeRetry();
				return new Response(sf.body, { status: sf.status, headers: sf.headers });
			}
			// #969: the order request queued a deferred email. Wake the alarm soon. A lost write
			// rolled the queue row back, so that path returns above and does not arm this.
			if (mailState.emailDueRequest) {
				mailState.emailDueRequest = false;
				// #1186: only the object that owns the cron arms its own alarm; #1215: approach A hands it to the cron object.
				const route = emailDueRoute({ storage: ctx && ctx.storage, overflowed: Boolean(ctx && ctx.overflowed), env: workerState.ENV });
				if (route === 'local') {
				try {
					const nowDue = Date.now();
					await ctx.storage.put(EMAIL_DUE_KEY, nowDue);
					const dueAt = emailAlarmAt(await ctx.storage.getAlarm(), nowDue);
					if (dueAt !== null) await setAlarmRecorded(ctx.storage, dueAt, nowDue, 'email-due');
				} catch (e) {
					console.log(JSON.stringify({ m: 'email-due', error: String((e && e.message) || e).slice(0, 160) }));
				}
				} else if (route === 'a-cron') {
					if (ctx && !ctx.inObject && typeof ctx.waitUntil === 'function') ctx.waitUntil(emailDueToCron(workerState.ENV));
					else await emailDueToCron(workerState.ENV);
				}
			}
			// #795, by FAILURE CLASS (write-loss.mjs PLATFORM_FAILURE). A PLATFORM failure other than the reset (busy, out of
			// memory, disk full, a timeout...) is never answered as a success: PHP saw an empty or unapplied result that was
			// not the truth. What the request cached is not kept (#766); the frame is rolled back (#794's
			// boundary, #4543: a failed write too, unless something already left the request). Only read methods get retry
			// advice when no database write survived (#3969). A DETERMINISTIC error (the
			// statement itself is wrong: no such table, syntax, the LIKE cap) goes back to WordPress through wpdb's error
			// path, as MySQL's does: no 5xx (a retry would fail forever), its cache writes from a failed read dropped, and
			// the answer never edge-cached (pageCacheHeaders below). Every failed statement is logged, its shape only.
			if (d.failures.length) {
				const platform = platformFailures(d.failures) > 0;
				const shapes = [...new Set(d.failures.map((x) => sqlShape(x.sql)))].slice(0, 8);
				const errShape = String(d.failures[0].error || '').replace(/'[^']*'|"[^"]*"|[0-9]+/g, '?').slice(0, 100);
				if (platform) {
					const f = ocReqForget(oc, () => workerState.ENV);
					const wrote = wroteAcknowledged(d.log);
					let rb = null;
					let tried = false; // #4887: a rollback was asked for
					let undoFailed = false; // #4543, #4887: a rollback that threw did not finish, so the answer is unknown
					// #4543: a failed write rolls the frame back too, so the request is not kept in half. The exception: something
					// already left this request (a sent POST, an R2 copy or delete). The writes after it can be the only record of
					// it (an order marked paid), so a failed write alone keeps them, as before. A failed read rolls back as before.
					if (readFailed(d.failures) || !(dbState.undoLog && dbState.undoLog.sentOutside())) {
						tried = true;
						try { rb = dbState.undoLog && dbState.sqlDb ? undoFrame({ keepOnFailure: !readFailed(d.failures) }) : null; if (rb?.then) rb = await rb; } catch (e) { undoFailed = true; console.log(JSON.stringify({ m: 'frame-rollback-failed', error: String((e && e.message) || e).slice(0, 160) })); }
						if (runEpochAtStart !== workerState.runEpoch) throw new RunEnded();
					}
					const filesGone = rb ? await deleteFrameR2(rb.req, rb.r2) : true; // #1039
					const fr = rb && dbState.undoLog ? dbState.undoLog.status(dbState.sqlDb, rb.req) : null; // #4887: after the deletes
					// #4997: the undo log says what is kept: a point that kept a frame, or an open frame that no rollback was asked for.
					const kept = Boolean(dbState.undoLog && (dbState.undoLog.keptByPoint() || (!tried && dbState.undoLog.frameOpen())));
					let saved = (rb ? !(filesGone && frameProvesRollback(fr)) : wrote || undoFailed || kept || Boolean(dbState.undoLog && dbState.undoLog.ddlStayed())) || writeOutcomeUnknown(d.failures); // #1178
					if (!rb && !saved) saved = !(await unframedFilesGone(dbState, deleteFrameR2)); // #4887, #4997: no frame was rolled back
					const sf = statementFailureResponse(d.failures.length, wantsJson(url.pathname, url.search, req.headers.get('accept')), saved, req);
					console.log(JSON.stringify({ '@event': 'statement-failure', m: 'statement-failure', class: 'platform', method: req.method, path: url.pathname, failed: d.failures.length, shapes, error: errShape, wrote, rolledBack: !!(rb && !saved), answered: sf.status, phpStatus: r.httpStatusCode, ocDropped: f.n, ...(await memIdOf(req, env)), ...callTag(ctx) }));
					if (purgeRetry && saved) purgeRetry(); // #1007: a saved write changed pages, so their purge is asked again
					return new Response(sf.body, { status: sf.status, headers: sf.headers });
				}
				// #836 (the lead's ruling, option 2): a deterministic REFUSAL on a read (a platform SQLite limit MySQL does not
				// have) answers a non-retryable 500 naming it, never PHP's plausible empty answer. Other deterministic errors
				// (MySQL raises them too) keep wpdb's path below.
				const refusal = readRefusal(d.failures);
				if (refusal) {
					const f = ocReqForget(oc, () => workerState.ENV);
					const wrote = wroteAcknowledged(d.log);
					// #4997: a write the SQL text does not show, a file or a kept DDL is a change too. No file is deleted here.
					const u = dbState.undoLog;
					const changed = wrote || Boolean(u && (u.stranded() || u.keptByPoint() || u.frameOpen() || u.ddlStayed() || (dbState.sqlDb && u.r2Touched(dbState.sqlDb))));
					const sr = refusedReadResponse(refusal, wantsJson(url.pathname, url.search, req.headers.get('accept')), changed);
					console.log(JSON.stringify({ '@event': 'sql-refused', m: 'sql-refused', refused: refusal, method: req.method, path: url.pathname, failed: d.failures.length, shapes, error: errShape, wrote, answered: sr.status, phpStatus: r.httpStatusCode, ocDropped: f.n, ...(await memIdOf(req, env)) }));
					return new Response(sr.body, { status: sr.status, headers: sr.headers });
				}
				// bd1201 (#1579, the lead's ruling): a deterministically REFUSED WRITE (too big, too many variables, expression depth)
				// fails the request too, as a refused read does: WordPress callers (update_option) ignore a false, so PHP's 2xx would
				// follow a write that did not happen. The frame is rolled back first; the answer is the non-retryable 500 naming the
				// refusal, and says "nothing was changed" only when the rollback is proven (refusedReadResponse's wrote flag).
				const wrefusal = writeRefusal(d.failures);
				if (wrefusal) {
					const f = ocReqForget(oc, () => workerState.ENV);
					const wrote = wroteAcknowledged(d.log);
					let rb = null;
					let undoFailed = false; // #4887: a rollback that threw did not finish
					try { rb = dbState.undoLog && dbState.sqlDb ? undoFrame() : null; if (rb?.then) rb = await rb; } catch (e) { undoFailed = true; console.log(JSON.stringify({ m: 'frame-rollback-failed', error: String((e && e.message) || e).slice(0, 160) })); }
					if (runEpochAtStart !== workerState.runEpoch) throw new RunEnded();
					const filesGone = rb ? await deleteFrameR2(rb.req, rb.r2) : true;
					const fr = rb && dbState.undoLog ? dbState.undoLog.status(dbState.sqlDb, rb.req) : null; // #4887: after the deletes
					let saved = rb ? !(filesGone && frameProvesRollback(fr)) : wrote || undoFailed || Boolean(dbState.undoLog && (dbState.undoLog.keptByPoint() || dbState.undoLog.ddlStayed())); // #4569, #4997
					if (!rb && !saved) saved = !(await unframedFilesGone(dbState, deleteFrameR2)); // #4887: no frame opened
					const sr = refusedReadResponse(wrefusal, wantsJson(url.pathname, url.search, req.headers.get('accept')), saved);
					console.log(JSON.stringify({ '@event': 'sql-refused', m: 'sql-refused', refused: wrefusal, write: true, method: req.method, path: url.pathname, failed: d.failures.length, shapes, error: errShape, wrote, rolledBack: !!(rb && !saved), answered: sr.status, phpStatus: r.httpStatusCode, ocDropped: f.n, ...(await memIdOf(req, env)), ...callTag(ctx) }));
					return new Response(sr.body, { status: sr.status, headers: sr.headers });
				}
				const f = readFailed(d.failures) ? ocReqForget(oc, () => workerState.ENV) : { n: 0 };
				console.log(JSON.stringify({ '@event': 'statement-failure', m: 'statement-failure', class: 'deterministic', method: req.method, path: url.pathname, failed: d.failures.length, shapes, error: errShape, answered: r.httpStatusCode, ocDropped: f.n, ...(await memIdOf(req, env)), ...callTag(ctx) }));
			}
			if (purgeReset) {
				if (runEpochAtStart === workerState.runEpoch) { // #4966: an ended run's runtime is already dropped
					if (rt.bootPromise) workerState.runtimeDrops++;
					dropRuntime();
				}
				if (purgeRetry) purgeRetry();
				for (const [k, v] of Object.entries(r.headers || {})) {
					if (!phpCanSetLossHeader(k)) continue;
					for (const one of [].concat(v)) {
						try { out.append(String(k), String(one)); } catch { /* a header value the Headers API refuses stays off the answer */ }
					}
				}
				notStored(out); // #5069: PHP's own cache headers must not let any cache store it
				return new Response(r.bytes, { status: r.httpStatusCode, headers: out });
			}
			// #1007: a purge that failed without a reset is asked once more, off the response path.
			if (purgeRetry) purgeRetry();
			for (const [k, v] of Object.entries(r.headers)) {
				if (!phpCanSetLossHeader(k)) continue;
				for (const one of [].concat(v)) out.append(k, one);
			}
			const ocTables = diffCounts(stats.dbTables, start.dbTables);
			const ocGroupStats = diffCounts(stats.ocGroups, start.ocGroups);
			pageCacheHeaders(req, url, r, out, env, d.failures.length);
			trimStats();
			const r2now = JSON.stringify(stats.r2);
			if (r2now !== r2before) out.set('x-r2-ops', Object.entries(stats.r2).map(([k, v]) => `${k}:${v.n - (r2start[k]?.n || 0)}/${v.ms - (r2start[k]?.ms || 0)}ms`).filter((s) => !s.includes(':0/')).join(' '));
			if (dbState.sqlDb) {
				out.set('x-db', 'object-sqlite');
				out.set('x-db-rows', `read=${stats.rowsRead - start.rowsRead} written=${stats.rowsWritten - start.rowsWritten}`);
			}
			if (Object.keys(ocTables).length || Object.keys(ocGroupStats).length) out.set('x-oc-stats', JSON.stringify({ dbN: d.calls, dbMs: d.ms, tables: ocTables, groups: ocGroupStats, ocKeys: oc.objectCache.size, ocKiB: Math.round(oc.objectCacheBytes / 1024), ...(oc.ocL2W ? { l2w: { ...oc.ocL2W.counts } } : {}) })); // l2w: this isolate's KV write outcomes so far (#500)
			out.set('x-d1-calls', String(d.calls));
			out.set('x-d1-ms', String(d.ms));
			out.set('x-d1-failures', String(d.failures.length));
			if (versionsGuard.absent()) out.set('x-oc-versions', 'no-table'); // #1720: the operator still sees it; it is not a failure
			if (d.failures.length && spikeOk && env.SPIKE_TOKEN) out.set('x-d1-first-failure', (d.failures[0].error + ' | ' + d.failures[0].sql).replace(/[^\x20-\x7e]/g, ' ').slice(0, 600));
			out.set('x-php-ms', String(Date.now() - t0)); // #716: wall time at I/O points, not CPU (as phpMs)
			out.set('x-boot', booted ? '1' : '0');
			if (spikeOk && workerState.lastMemTrace) out.set('x-mem-trace', JSON.stringify(workerState.lastMemTrace).slice(0, 7900));
			workerState.lastMemTrace = null;
			if (spikeOk && workerState.lastR2Trace) out.set('x-r2-trace', JSON.stringify(workerState.lastR2Trace).slice(0, 7900));
			workerState.lastR2Trace = null;
			if (ctx && ctx.inObject) out.set('x-boot-origin', rt.bootOrigin);
			// The path only, never the query string: a store's URLs carry order keys and logins there.
			console.log(JSON.stringify({ m: 'req', path: url.pathname, boot: booted, d1: d.calls, ...callTag(ctx) }));
			if (workerState.qtrace) { console.log(JSON.stringify({ m: 'qtrace', ...(await memIdOf(req, env)), iso: ISOLATE_ID, method: req.method, status: r.httpStatusCode, ...workerState.qtrace.summary() })); workerState.qtrace = null; }
			globalThis.__lastRequest = { url: url.pathname, status: r.httpStatusCode, ...d };
			if (tracing(workerState.ENV)) lfs.fileTrace.end({ status: r.httpStatusCode });
			evictLazy(lfs, packs);
			endPackRequest(packs, runEpochAtStart, workerState.runEpoch); // #563, #569: held packs live for one request; the subrequest budget starts again
			dropBootPack(php[__private__dont__use].FS, packs, OPCACHE_BOOT); // #394 L1: the boot files are no longer needed
			const wasmBytes = php[__private__dont__use].HEAPU8.length;
			out.set('x-wasm-mib', String(Math.round(wasmBytes / 1048576)));
			// php-wasm answers a crashed runtime with a bare 500. Never reuse it.
			const crashed = r.httpStatusCode === 500 && r.text === 'Internal Server Error';
			// PHP_RECYCLE=off (opcache.sh only): no recycle for memory while OPcache is
			// primed. A recycle drops the runtime and its file cache, so the dump held
			// only what compiled after it, or answered 409 when the last request
			// recycled (measured 2026-11-06: 3 recycles at 119 MiB with WooCommerce and
			// All-in-One WP Migration). A crashed runtime is still dropped.
			let recycled = null;
			// #566 verification: x-runtime-recycle: force (spike-gated) recycles this runtime as a memory recycle would.
			const forceRecycle = spikeOk && req.headers.get('x-runtime-recycle') === 'force';
			// #598: the line is RECYCLE_WASM_MIB (default 100 MiB, today's). A bad value keeps the default and is
			// logged once per isolate (recycle-line.mjs).
			const line = recycleLine(env, ENGINE_RECYCLE_MIB);
			if (line.refused && !workerState.recycleRefusedLogged) {
				workerState.recycleRefusedLogged = true;
				console.log(JSON.stringify({ m: 'recycle-line-refused', refused: line.refused }));
			}
			const recycleWhy = recycleDecision({ crashed, forced: forceRecycle, wasmBytes, ocBytes: oc.objectCacheBytes, lineBytes: line.bytes, bootBytes: reuseActive() ? rt.runtimeBootBytes : 0, recycleOff: env.PHP_RECYCLE === 'off' });
			if (recycleWhy && runEpochAtStart === workerState.runEpoch) { // #4966: an ended run's runtime is already dropped
				workerState.runtimeDrops++;
				dropRuntime(); // #566: queued (this run is executing); released when the run ends, after the response below is built
				recycled = php;
				out.set('x-runtime-recycled', recycleWhy);
			}
			if (ctx && ctx.inObject) {
				rt.runtimeServed++;
				const now = Date.now();
				// #1022: the MEMFS bytes the runtime holds on the JS side (the bundle zips left out). A reading only:
				// a failed walk drops the fields, never the request. Sampled (memfs-held.mjs fsSampleWhy): the walk
				// costs about 1 ms at a WooCommerce site's node count.
				let fsHeld = null;
				const fsWhy = fsSampleWhy({ boot: booted, served: rt.runtimeServed, wasmBytes, lineBytes: line.bytes });
				if (fsWhy) {
					try {
						const FS = php[__private__dont__use].FS;
						fsHeld = memfsHeld(FS.root, BUNDLE_BUFFERS);
					} catch {
						fsHeld = null;
					}
				}
				const perf = {
					iso: ISOLATE_ID,
					...(ctx && ctx.callId ? { call: ctx.callId } : {}), // #708: per request (review 2)
					isoAgeS: Math.round((now - workerState.isolateStart) / 1000),
					rt: rt.runtimeSerial,
					rtServed: rt.runtimeServed,
					rtAgeS: Math.round((now - rt.runtimeBootAt) / 1000),
					boot: booted ? 1 : 0,
					bootWaitMs,
					phpMs: phpOnlyMs,
					dbN: d.calls,
					dbMs: d.ms,
					inflates: stats.inflates - start.inflates,
					inflateKiB: Math.round((stats.inflateBytes - start.inflateBytes) / 1024),
					reinflates: stats.reinflates - start.reinflates, // #394 step 2: the CPU side of the arena
					lazyWrites: stats.lazyWrites - start.lazyWrites, // #530: bundle files PHP wrote this request (kept, not dropped)
					wasm0MiB: Math.round(wasm0 / 1048576),
					wasm1MiB: Math.round(wasmBytes / 1048576),
					...(fsHeld ? { fsWhy, fsKiB: Math.round(fsHeld.bytes / 1024), fsFiles: fsHeld.files } : {}), // #1022: sampled requests only
					...(booted ? { l1: packs.l1State } : {}), // #394 L1: where this boot's OPcache boot pack came from
					...(booted && bootMs ? { bootPh: bootPhases(bootMs.marks) } : {}), // #1022 E2: the boot's phases (wall between I/O points)
					...(booted && OPCACHE_REMOTE ? { remote: packs.remoteState } : {}), // #563: the remote OPcache packs at this boot
					...(booted && SITE_REMOTE ? { siteRemote: packs.siteState } : {}), // #569: the remote site packs at this boot
					// #352: this request's frame: opened (the first write armed it), commit points, misses, and the
					// rows its PHP transactions undid. Only with REQUEST_FRAMES=on.
					...(env.REQUEST_FRAMES === 'on' && dbState.undoLog && frame0 ? (() => { const c = dbState.undoLog.counts(); return { frame: { opened: c.opened - frame0.opened, kept: c.kept - frame0.kept, points: c.points - frame0.points, miss: c.miss - frame0.miss, noop: c.noop - frame0.noop, own: c.own - frame0.own, ownTotal: c.own, ...(c.opened > frame0.opened ? { by: dbState.undoLog.openedBy(), req: req.headers.get('x-pf-req') || null } : {}) } }; })() : {}),
					// #569: site pack fetches this request (subrequests, the one retry included), KiB, ms,
					// the failed ones (an honest 500 if PHP required the file), the retries, the opens past
					// the hard cap, the distinct packs, and the held high-water (the hot pack not included).
					...(SITE_REMOTE ? { rsN: stats.rsN - remote0.rsN, rsKiB: Math.round((stats.rsBytes - remote0.rsBytes) / 1024), rsMs: stats.rsMs - remote0.rsMs, rsFail: stats.rsFail - remote0.rsFail, rsRetry: stats.rsRetry - remote0.rsRetry, rsCapped: stats.rsCapped - remote0.rsCapped, rsPacks: packs.sitePacks ? packs.sitePacks.lastDistinct() : 0, rsHeldKiB: packs.sitePacks ? Math.round(packs.sitePacks.lastHeldMax() / 1024) : 0 } : {}),
					// #563: remote OPcache pack fetches this request (each one is a subrequest), their KiB and ms,
					// the failed ones (a clean miss: OPcache compiled from source), the opens past the cap, and
					// the high-water of held packs (after LRU eviction; a dropped pack is garbage until V8
					// collects it, which /_headroom measures, not this field), and the DISTINCT packs fetched:
					// rfN minus rfPacks is the refetch count, the held budget thrashing.
					...(OPCACHE_REMOTE ? { rfN: stats.rfN - remote0.rfN, rfKiB: Math.round((stats.rfBytes - remote0.rfBytes) / 1024), rfMs: stats.rfMs - remote0.rfMs, rfFail: stats.rfFail - remote0.rfFail, rfCapped: stats.rfCapped - remote0.rfCapped, rfHeldKiB: packs.remotePacks ? Math.round(packs.remotePacks.lastHeldMax() / 1024) : 0, rfPacks: packs.remotePacks ? packs.remotePacks.lastDistinct() : 0 } : {}),
					// pagefeather#3176: the pack store, only when it is on (PACK_STORE=on): packs read from it, copied into it, and refused by a check.
					...(packs.store ? storeDeltas(stats, remote0) : {}),
					...(workerState.ledgerActive ? { mem: ledgerSnapshot('end') } : {}), // #394: the isolate memory ledger
					bytes: r.bytes.length,
					httpCalls: stats.httpCalls - start.httpCalls,
					r2: r2OpsDelta(stats.r2, start.r2), // #1402: the R2 and Images bridge ops this request ran
					txnOps: stats.txnOps - start.txnOps,
					undoRows: stats.undoRows - start.undoRows,
					ocCalls: stats.ocCalls - start.ocCalls,
					ocHits: stats.ocHits - start.ocHits,
					ocKeys: oc.objectCache.size,
					ocKiB: Math.round(oc.objectCacheBytes / 1024),
					dbTables: ocTables,
					ocGroups: ocGroupStats,
					...(op0 && op1 ? { opHits: op1.hits - op0.hits - 1, opMisses: op1.misses - op0.misses, opCached: op1.cached, opFull: op1.full } : {}),
				};
				out.set('x-perf', JSON.stringify(perf));
				console.log(JSON.stringify({ m: 'perf', id: req.headers.get('x-perf-id'), path: url.pathname, ...perf }));
			} else {
				// #1078: approach A (PHP in the Worker, index-a.js) logs the same timing line, so a tail can time a real suite
				// request: wall, boot, PHP time, and the query count and round-trip total (one bridge call per MySQL query).
				console.log(JSON.stringify(aPerfLine({ id: (await memIdOf(req, env)).id, method: req.method, path: url.pathname, status: r.httpStatusCode, iso: ISOLATE_ID, lockWaitMs: workerState.runLockWaitMs, isoAgeS: Math.round((Date.now() - workerState.isolateStart) / 1000), rt: rt.runtimeSerial, rtAgeS: Math.round((Date.now() - rt.runtimeBootAt) / 1000), boot: booted, bootWaitMs, bootPh: booted && bootMs ? bootPhases(bootMs.marks) : undefined, phpMs: phpOnlyMs, dbN: d.calls, dbMs: d.ms, dbClock: workerState.dbClockCur ? workerState.dbClockCur.summary() : undefined, ...(() => { const pf1 = workerState.dbHandler && typeof workerState.dbHandler.prefetchStats === 'function' ? workerState.dbHandler.prefetchStats() : null; return pf0 && pf1 ? { dbPfServed: pf1.served - pf0.served } : {}; })(), ...(() => { const conn1 = dbConnStats(workerState.dbHandler); return { dbConnN: conn1 ? conn1.n - conn0.n : undefined, dbConnMs: conn1 ? conn1.ms - conn0.ms : undefined }; })(), wallMs: Date.now() - tBoot, wasm1MiB: Math.round(wasmBytes / 1048576), recycled: recycleWhy || null, rfN: stats.rfN - remote0.rfN, rfKiB: Math.round((stats.rfBytes - remote0.rfBytes) / 1024), rfMs: stats.rfMs - remote0.rfMs, rfFail: stats.rfFail - remote0.rfFail, rsN: stats.rsN - remote0.rsN, rsKiB: Math.round((stats.rsBytes - remote0.rsBytes) / 1024), rsMs: stats.rsMs - remote0.rsMs, rsFail: stats.rsFail - remote0.rsFail, httpN: stats.httpCalls - start.httpCalls, httpMs: stats.httpMs - (start.httpMs || 0), r2: r2OpsDelta(stats.r2, start.r2), inflates: stats.inflates - start.inflates, inflateKiB: Math.round((stats.inflateBytes - start.inflateBytes) / 1024), ocCalls: stats.ocCalls - start.ocCalls, ocHits: stats.ocHits - start.ocHits, l2N: stats.l2N - start.l2N, l2Hits: stats.l2Hits - start.l2Hits, l2Misses: (stats.l2N - start.l2N) - (stats.l2Hits - start.l2Hits), l2Ms: stats.l2Ms - start.l2Ms, ...(op0 && op1 ? { opHits: op1.hits - op0.hits - 1, opMisses: op1.misses - op0.misses, opCached: op1.cached, opFull: op1.full, opCompiled: op0.plain === null || op1.plain === null ? undefined : op1.plain - op0.plain + (op1.rewrites - op0.rewrites) } : {}) })));
				out.set('x-perf-worker', JSON.stringify({ colo: (req.cf && req.cf.colo) || null, iso: ISOLATE_ID })); // skyphusion-labs/pagefeather#2153 (R22): approach A runs PHP here, so this isolate holds the L1; operator-only (PERF_HEADERS)
			}
			const response = new Response(r.bytes, { status: r.httpStatusCode, headers: out });
			// #394 (b): a recycled runtime is RELEASED, not only forgotten. bootPromise = null alone left
			// lastBootedPhp holding the old runtime, WASM memory and all, until the next boot had built a
			// new one: after a post-new.php recycle (115 to 121 MiB) the next request booted with both.
			// The response above is built first, so its bytes are not touched.
			return response;
		} catch (e) {
			// #598: a refused boot ran nothing: not a runtime drop. It is converted once, at handle() (boot() has
			// already dropped the refused promise).
			if (e && e.bootRefused) throw e;
			if (e && e.runEnded) throw e; // bd1201 (#1571): converted once, in the object's fetch
			if (runEpochAtStart !== workerState.runEpoch) throw new RunEnded(); // an ended run's throw of any kind must not roll back or drop the NEW run's frame and runtime
			// #954: a thrown activate is not a finished request. Roll the plugin hold back before end() keeps the frame.
			try { const undone = dbState.undoLog && dbState.sqlDb ? undoFrame() : null; if (undone?.then) await undone; } catch (err) { console.log(JSON.stringify({ m: 'frame-rollback-failed', error: String((err && err.message) || err).slice(0, 160) })); }
			if (runEpochAtStart !== workerState.runEpoch) throw new RunEnded();
			// #3819: say with fixed values that a PHP run threw, and whether its memory had been refused a growth.
			const failed = rt.lastBootedPhp ? rt.lastBootedPhp[__private__dont__use] : null;
			// #5027: caught here, so withDbRun would commit it. A crash and a fatal error roll back; a plugin's exit(1) commits.
			try { await settle(runFailed(e)); } catch (err) { console.log(JSON.stringify({ m: 'db-settle-failed', error: String((err && err.message) || err).slice(0, 160) })); }
			if (runEpochAtStart !== workerState.runEpoch) throw new RunEnded(); // #5027: the run can end during that wait
			console.error(JSON.stringify({ m: 'php-run-threw', wasmMiB: failed ? Math.round(failed.HEAPU8.length / 1048576) : null, refusedMiB: Math.round(((failed && failed.pfGrowRefused) || 0) / 1048576), rtServed: rt.runtimeServed, ...callTag(ctx) }));
			if (rt.bootPromise) workerState.runtimeDrops++;
			dropRuntime(); // a failed runtime is not reused
			// The stack names internal paths. It goes to the tail log for every caller, never to the body,
			// so a leaked spike token cannot also leak stacks.
			console.error(String((e && e.stack) || e));
			// #569: a SITE_REMOTE boot refusal says why (a fixed code and text; no internal path).
			if (e && e.siteRemoteRefused) return new Response('site unavailable: ' + e.siteRemoteRefused + '\n', { status: 503, headers: { 'x-site-remote-refused': e.siteRemoteRefused, 'cache-control': 'no-store' } });
			return new Response('internal error', { status: 500 });
		} finally {
			workerState.heapOk = false; // hb1202 (#1591): the heap instrument is on for one operator request only
			workerState.dbClockCur = null; // pq1210 (#2099, TM-PQ1210-4): the clock-tick mode is on for one request only
			endPackRequest(packs, runEpochAtStart, workerState.runEpoch); // ab1210 (#2151): backstop for a page-path return or throw before the end above; a second end is harmless
		}
	}
}
