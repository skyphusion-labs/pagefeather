// Handles a request after the front Worker forwards it to the Durable Object.
import { rendering } from '../replica.mjs';
import { ISOLATE_PHP_SHED } from '../isolate-php-gate.mjs';
import { runSiteWpCli } from './runtime-life.mjs';
import { sqlImportRefusal } from '../sqlimport-route.mjs';
import { MAX_BODY_BYTES, MAX_UPLOAD_BYTES, runMediaSweep } from './r2-ops.mjs';
import { onePlace } from '../upload-intent.mjs';
import { CONNECT_MS, END_MS, queryTimeoutMs } from '../connector.mjs';
import { IDLE_KEY } from '../cron-idle.mjs';
import { tickAlarmPlan, rearm, pullIn, ALARM_FATAL_KEY, snapshotRearm, setAlarmRecorded, ALARM_SET_KEY, emailAlarmAt, EMAIL_DUE_KEY } from '../alarm-arm.mjs';
import { objectShedPlan, startByResponse, recheckStartBy, disconnectSignal, tickFetch, START_BY_HEADER, CALL_HEADER } from '../start-by.mjs';
import { IMPORT_HOLD_KEY, IMPORT_HOLD_MS, cronHeld, importOpen, forgetImportOpen, importRefusal, importGate } from '../import-hold.mjs';
import { moveHoldRequest } from '../move-hold.mjs';
import { SNAPSHOT_PATH, snapshotGate, gateResponse, takeSnapshot } from '../db-snapshot.mjs';
import { CRON_RUN_KEY } from '../cron-health.mjs';
import { EMAIL_DUE_PATH, EMAIL_DUE_HEADER, aCronObjectOff, approachACronEnabled, CRON_TICK_PATH, CRON_TICK_HEADER, CRON_BUILD_HEADER, CRON_WAKE_PATH, CRON_WAKE_HEADER, cronObjectWake } from '../a-cron.mjs';
import { takeResultHeader } from '../turnstile.mjs';
import { handoffUrl } from '../access-gate.mjs';
import { exportRequest } from '../mysql-export.mjs';
import { noStoreAnywhere } from '../perf-headers.mjs';
import { writeLossResponse, statementFailureResponse, wantsJson, frameProvesRollback } from '../write-loss.mjs';
import { createMailGate } from '../mail-gate.mjs';
import { recycleLine } from '../recycle-line.mjs';
import { CRON_SKIP_KEY, CRON_VERSION_PENDING_KEY, CRON_ALARM_BUILD_KEY } from './cron.mjs';
import { objectCacheBulkChange } from './object-cache.mjs';
import { d1ping, txnRecover, txnEndStrict, txnEnd, dbping, dumpTo, importInto, importKeysOff, IMPORT_RUN_ENDED, tableCounts } from './db-bridge.mjs';
import { MAIL_RETRY_PATH, MAIL_RETRY_HEADER, sendPending, mailDeadCount, mailRetryStore } from './email.mjs';
import { DEAD_PREFIX, RETRY_PREFIX } from '../email-retry.mjs';
import { lockBoundsFromEnv, phpShedResponse, isMediaUpload } from './pure.mjs';
import { bindPackStorage, endPackRequest } from './packs.mjs';
import { headroomStream } from '../headroom.mjs';
import { evictPlan, drainRefusal } from '../evict.mjs';
import { faultArmed, sqlFailNeedle, sqlFailMessage, undoFailSet, endFailNow, killNow, sqlFailSticky, stallNeedle, stallReleaseNow, releaseStalledStatements } from '../fault-inject.mjs';
import { bootTestDelayMs } from '../memory-reuse.mjs';
import { PHP_SHED } from '../php-lock.mjs';
import { tokensEqual } from '../token-equal.mjs';
import { templateQueuePriority, templateLookupYield } from '../template-boot.mjs';
import { objectBusy } from '../overflow.mjs';
import { selfFetchSameIsolate, SELF_SAME_ISOLATE_HEADER } from '../self-fetch.mjs';
import { probeArm, traceColo, PROBE_TRACED_HEADER } from '../placement-probe.mjs';

// #4321: one idle check of the tick at a time. The place is held for that check only: two reads, each with its connects
// (the connector tries twice), its query limit and its end. A check that was lost frees it after that long.
const checkPlace = onePlace(0);
const checkHoldMs = (env) => 2 * (2 * CONNECT_MS + queryTimeoutMs(env) + END_MS);

// #4951: how long a /_frame probe waits for the PHP lock before it answers without a recovery.
const FRAME_PROBE_WAIT_MS = 5000;
function isolateShedResponse() {
	const response = phpShedResponse();
	response.headers.set('x-runtime-wait', 'isolate-busy');
	return response;
}

// #4984: an export of a half imported database is not a backup.
const importOpenExport = () => Response.json({ ok: false, error: 'import-open' }, { status: 409, headers: { 'cache-control': 'private, no-store' } });

export async function fetchRuntimeObject(workerState, raw) {
	const {
		sqlImport, PHP_ENGINE, ENGINE_RECYCLE_MIB, BUILD_ID, dbState, fault, WRITE_LOSS_EVENT, oc,
		stats, dropRuntime, memIdOf, ledgerSnapshot, headroomLedger, ISOLATE_ID, siteOrigin, phpLock,
		phpShedMs, runEndedResponse, withPhp, packs, turnstileSlot, wpCliRuntime, r2State, mailState,
		PURGE_STATE_KEY, ORIGIN_KEY, deleteFrameR2, undo, SENT_HEADER, ORIGIN_HEADER, OVERFLOW_HEADER,
		OVERFLOW_BUSY_OK_HEADER, handle,
	} = workerState;
	mailState.objStorage = this.ctx.storage; // #1057: this object's durable mail store (mailStoreFor decides whether it is the one)
	const env = this.env;
	workerState.ENV = env;
	{ const b = lockBoundsFromEnv(env); phpLock.configure({ staleMs: b.staleMs, stallMs: b.stallMs }); } // bd1201 (#1571)
	// #1277 probe (off unless PLACEMENT_PROBE_KEY): an object arm traces where THIS object runs, once, then serves the
	// request as usual through its own fetch. The answer is never stored.
	const objProbe = probeArm(raw, env);
	if ((objProbe === 'object' || objProbe === 'object-new') && !raw.headers.has(PROBE_TRACED_HEADER)) {
		const colo = await traceColo(fetch);
		const ih = new Headers(raw.headers);
		ih.set(PROBE_TRACED_HEADER, colo);
		const or = await this.fetch(new Request(raw, { headers: ih }));
		const oout = new Response(or.body, or);
		oout.headers.set('x-pf-probe-arm', objProbe);
		oout.headers.set('x-pf-probe-colo-object', colo);
		noStoreAnywhere(oout.headers);
		console.log(JSON.stringify({ m: 'placement-probe', at: 'object', arm: objProbe, colo, iso: ISOLATE_ID, id: raw.headers.get('x-perf-id') || undefined }));
		return oout;
	}
	const objectUrl = new URL(raw.url);
	// A pool object takes no cron work. The overflow mark is set only on a request the Worker sends to the pool (PHP's
	// request to its own site included), never on the Worker's own calls to the cron object.
	if (raw.headers.get(OVERFLOW_HEADER) === '1' && [EMAIL_DUE_PATH, MAIL_RETRY_PATH, CRON_TICK_PATH].includes(objectUrl.pathname)) return new Response('forbidden', { status: 403 });
	// #352: the outcome of a request's frame, for the front Worker's write-loss answer (never a client: the
	// Worker answers a client's /_frame itself). It needs no public origin, so it is answered before the
	// origin guard below (pf352f at ebb62f5: every probe got 500 "missing x-wp-public-origin").
	if (objectUrl.pathname === '/_frame') {
		const db = env.DB_IN_DO === 'on' ? this.ctx.storage.sql : null;
		if (!db || env.REAL_TRANSACTIONS === 'off') return Response.json({ frame: null, reason: 'no undo log' });
		// #4951: the recovery deletes files, so it takes the PHP lock as a request does: no other request saves a file between two
		// deletes, and the end of an unrelated run does not stop them. A probe that waits past the bound answers the frame as it
		// is (an open frame proves nothing), and the next request recovers it.
		await withPhp(async () => {
			dbState.sqlDb = db;
			dbState.sqlStorage = this.ctx.storage;
			await txnRecover(db, this.ctx.storage, undo, deleteFrameR2);
		}, { shedMs: FRAME_PROBE_WAIT_MS, gate: false });
		return Response.json({ frame: undo(env).status(db, objectUrl.searchParams.get('id') || '') });
	}
	// #1215: the #969 email-due wake from an approach A request that does not own the cron (emailDueToCron): what #969
	// does in place. emailAlarmAt only ever moves the alarm sooner, so #1176's idle backoff resumes after the rush.
	if (objectUrl.pathname === EMAIL_DUE_PATH) {
		if (raw.headers.get(EMAIL_DUE_HEADER) !== '1' || raw.method !== 'POST' || !approachACronEnabled(env)) return new Response('forbidden', { status: 403 });
		const nowDue = Date.now();
		await this.ctx.storage.put(EMAIL_DUE_KEY, nowDue);
		const dueAt = emailAlarmAt(await this.ctx.storage.getAlarm(), nowDue);
		if (dueAt !== null) await setAlarmRecorded(this.ctx.storage, dueAt, nowDue, 'email-due');
		return Response.json({ ok: true, armed: dueAt !== null, inMs: dueAt !== null ? dueAt - nowDue : null });
	}
	// #1057: a rejected send handed over by the approach A Worker (mailRetryPut). Stored here; this object's alarm
	// drains it. GET ?count=1 is the dead-letter count for Site Health. Internal only (the Worker 404s the path).
	if (objectUrl.pathname === MAIL_RETRY_PATH) {
		if (raw.headers.get(MAIL_RETRY_HEADER) !== '1' || !approachACronEnabled(env)) return new Response('forbidden', { status: 403 });
		if (raw.method === 'GET') return Response.json({ dead: await mailDeadCount(this.ctx.storage) });
		if (raw.method !== 'POST') return new Response('method', { status: 405 });
		let records = [];
		try { records = await raw.json(); } catch { return new Response('bad json', { status: 400 }); }
		if (!Array.isArray(records)) return new Response('bad records', { status: 400 });
		const retry = [];
		const dead = [];
		for (const r of records) {
			if (!Array.isArray(r) || typeof r[0] !== 'string' || !r[1] || typeof r[1] !== 'object') continue;
			if (r[0].startsWith(RETRY_PREFIX)) retry.push(r);
			// A dead letter is metadata only. A record that still carries the message is not stored.
			else if (r[0].startsWith(DEAD_PREFIX) && !r[1].email && !r[1].message) dead.push(r);
		}
		await mailRetryStore(this.ctx.storage, retry);
		for (const [k, meta] of dead) {
			if (await this.ctx.storage.get(k)) continue;
			await this.ctx.storage.put(k, meta);
			console.log(JSON.stringify({ '@event': 'email-dead', m: 'email-dead', reason: 'permanent', attempts: meta.attempts, subjectHash: meta.subjectHash, error: meta.lastError }));
		}
		return Response.json({ ok: true, stored: retry.length + dead.length });
	}
	// #1360: the gateway's wake. Pull the alarm in to now (alarm-arm.mjs pullIn). No cron leg: the object's own alarm runs the tick.
	if (objectUrl.pathname === CRON_WAKE_PATH) {
		const woke = await cronObjectWake({
			env,
			storage: this.ctx.storage,
			now: Date.now(),
			method: raw.method,
			wakeHeader: raw.headers.get(CRON_WAKE_HEADER),
			spikeOk: await tokensEqual(raw.headers.get('x-spike-token'), env.SPIKE_TOKEN),
		});
		if (woke.status !== 200) return new Response('forbidden', { status: woke.status });
		if (woke.body && woke.body.pulled) console.log(JSON.stringify({ m: 'alarm', pulledBy: 'cron-wake', was: woke.body.was }));
		// #1381: a fresh site (no alarm) or a stale one: the wake armed it at now.
		if (woke.body && woke.body.armed) console.log(JSON.stringify({ m: 'alarm', armedBy: 'cron-wake', stale: woke.body.stale, was: woke.body.was }));
		return Response.json(woke.body, { headers: { 'cache-control': 'no-store' } });
	}
	// #855: the Workers Cron tick from the site Worker (POST + x-pf-cron-tick). A WATCHDOG for this object's cron alarm:
	// the alarm runs the leg (alarm(), armBeforeRun keeps the chain, the b-dosql hardened path); the tick only re-arms
	// an alarm that is missing or stale (snapshotRearm, as #841's daily re-arm). Running alarm() here too ran the cron
	// leg about twice a minute (each tick, plus the alarm it had just re-armed).
	if (objectUrl.pathname === CRON_TICK_PATH) {
		if (raw.method !== 'POST' || raw.headers.get(CRON_TICK_HEADER) !== '1' || !approachACronEnabled(env)) {
			return new Response('forbidden', { status: 403 });
		}
		const tickOrigin = raw.headers.get(ORIGIN_HEADER);
		if (!tickOrigin) return new Response('missing ' + ORIGIN_HEADER, { status: 500 });
		workerState.lastOrigin = tickOrigin;
		await this.ctx.storage.put(ORIGIN_KEY, tickOrigin);
		// #1152: the Worker's build. A differing one is recorded; the reset happens at the start of the next alarm leg.
		const tickBuild = raw.headers.get(CRON_BUILD_HEADER);
		if (tickBuild && tickBuild !== BUILD_ID) await this.ctx.storage.put(CRON_VERSION_PENDING_KEY, { build: tickBuild, at: Date.now() });
		else if (tickBuild) await this.ctx.storage.delete(CRON_VERSION_PENDING_KEY);
		const watch = await snapshotRearm(this.ctx.storage, Date.now(), Number(env.CRON_INTERVAL_MS || 60000));
		if (watch.state !== 'ok') console.log(JSON.stringify({ m: 'alarm', rearmedBy: 'a-cron-tick', was: watch.state }));
		// #1059: on A a page request runs in the Worker, so this tick is what pulls a backed-off (#390) alarm back in.
		// #1164 lever: only when work is due (tickAlarmPlan, the alarm's own idle gate: two SQL reads, no PHP). Before, every
		// tick pulled it, so an idle store's alarm ran every minute and the backoff never grew.
		const tickNow = Date.now();
		const tickIv = Number(env.CRON_INTERVAL_MS || 60000);
		const tickAlarm = await this.ctx.storage.getAlarm();
		const idleStreak = Number(((await this.ctx.storage.get(IDLE_KEY)) || {}).n) || 0;
		const wanted = idleStreak > 0 && tickAlarm !== null && tickAlarm !== undefined && Number(tickAlarm) > tickNow + tickIv;
		const mine = wanted ? checkPlace.claim(checkHoldMs(env)) : null;
		let due = null;
		if (mine !== null) {
			try {
				due = await this.cronIdle(tickNow).catch(() => null);
			} finally {
				checkPlace.release(mine);
			}
		}
		// Another tick is making the same check now. That is not the unreadable state, so the alarm stays.
		const busy = wanted && mine === null;
		const plan = busy ? { action: 'keep' } : tickAlarmPlan({ alarmAt: tickAlarm, now: tickNow, intervalMs: tickIv, idleStreak, due });
		let pulled = { pulled: false };
		if (plan.action === 'pull') pulled = await pullIn(this.ctx.storage, tickNow, tickIv, 'a-cron-tick');
		else if (plan.action === 'earlier') {
			await setAlarmRecorded(this.ctx.storage, plan.at, tickNow, 'a-cron-tick-due');
			pulled = { pulled: true, was: Number(tickAlarm) };
		}
		if (pulled.pulled) console.log(JSON.stringify({ m: 'alarm', pulledBy: 'a-cron-tick', plan: plan.action, wasInMs: pulled.was - tickNow }));
		else if (due) console.log(JSON.stringify({ m: 'alarm', heldBy: 'a-cron-tick', idle: true, streak: idleStreak, inMs: Number(tickAlarm) - tickNow }));
		// #1039: the A_CRON tick sweeps stale media markers. Bounded. A failure does not fail the tick.
		await runMediaSweep(env, r2State);
		return Response.json({ ok: true, tick: 'cron', alarm: watch.state, at: watch.at, ...(pulled.pulled ? { pulled: true } : {}), ...(busy ? { busy: true } : {}) }, { headers: { 'cache-control': 'no-store' } });
	}
	const origin = raw.headers.get(ORIGIN_HEADER);
	// Without it, the object does not guess an origin: a wrong one redirects every page.
	if (!origin) return new Response('missing ' + ORIGIN_HEADER, { status: 500 });
	const url = new URL(handoffUrl(origin, objectUrl.pathname, objectUrl.search)); // #1700: set on a URL object, not a relative string parsed again
	// Only a real request arms/feeds the cron alarm. The deploy-time spike endpoints
	// (/_install, /_activate) run a long direct php.run that bypasses withPhp; arming the
	// alarm there let it fire runCron mid-activation and its php.run output replaced the
	// activation's (WooCommerce did not activate, #185). A real visitor (a page, an order)
	// arms it instead, which is when the deferred work actually needs to run.
	// An overflowed request (#296 (3)) never arms the cron alarm: the pool objects only absorb a queue.
	const overflowed = raw.headers.get(OVERFLOW_HEADER) === '1';
	// #1157: a same-host hop from a request in THIS isolate would queue behind its own asker: answer at once.
	if (selfFetchSameIsolate(overflowed, raw.headers.get(CALL_HEADER))) {
		return new Response(null, { status: 503, headers: { [SELF_SAME_ISOLATE_HEADER]: '1', 'cache-control': 'no-store' } });
	}
	// #296 (3)(c): this object already runs or holds PHP, and the Worker can send the request elsewhere: answer busy
	// now, before anything runs (no cron arm, no PHP, no write), so the queue never moves into the pool.
	if (overflowed && raw.headers.get(OVERFLOW_BUSY_OK_HEADER) === '1' && objectBusy({ running: phpLock.running, waiting: phpLock.waiting })) {
		return new Response(null, { status: 503, headers: { 'x-php-busy': '1', 'cache-control': 'no-store', 'retry-after': '1' } });
	}
	// #708: the Worker's start-by and correlation id (the Worker sends none on a control path, review2 6).
	const startByHeader = raw.headers.get(START_BY_HEADER);
	const callId = raw.headers.get(CALL_HEADER);
	// #715 review2 5: a real request writes its origin and arms cron INSIDE its PHP run (below), so a request refused
	// or shed before it runs has written nothing, and x-write-loss: none is exact.
	const armsCron = !(env.DB_IN_DO === 'on' && rendering.has(this.ctx.storage.sql)) &&
		!url.pathname.startsWith('/_') && !overflowed && !aCronObjectOff(env); // a reader never arms cron on its copy
	const inboxMs = raw.headers.get(SENT_HEADER) ? Date.now() - Number(raw.headers.get(SENT_HEADER)) : null;
	// #708: PHP never sees the Worker's start-by or correlation id.
	const req = new Request(raw);
	req.headers.delete(START_BY_HEADER);
	req.headers.delete(CALL_HEADER);
	req.headers.delete(OVERFLOW_HEADER);
	req.headers.delete(CRON_TICK_HEADER);
	req.headers.delete(ORIGIN_HEADER);
	req.headers.delete(SENT_HEADER);
	// The front Worker's Turnstile answer (#351): kept for this request's PHP run, never shown to PHP.
	const turnstileHeader = takeResultHeader(req.headers);
	// #1087: no connection reset here (outside the PHP lock); withPhp's withDbRun owns the connection's life.
	// The Worker checked the spike token already. Checked again: the object
	// trusts nothing it did not check itself.
	// #3876: authorize first. Check recovery after acquiring the same lock as
	// PHP, so a queued operator cannot inherit a newly stranded frame.
	const operator = async (work, { gate = true } = {}) => {
		const result = await withPhp(async () => {
		const epoch = workerState.runEpoch;
		const storage = this.ctx.storage;
		const sql = env.DB_IN_DO === 'on' ? storage.sql : null;
		const guarded = sql && env.REAL_TRANSACTIONS !== 'off';
		if (guarded) {
			dbState.sqlDb = sql; // #4887: the file deletes of a recovery name the frame rolled back
			dbState.sqlStorage = storage;
			await txnRecover(sql, storage, undo, deleteFrameR2);
			const log = undo(env);
			let cleared = true;
			try {
				log.clearForgotten(sql, storage); // #4908: a command calls no end(), so the next one must not use its log
			} catch {
				cleared = false;
			}
			if (!cleared || epoch !== workerState.runEpoch || log.blocked() || log.frameOpen() || log.phpTxnOpen()) {
				return Response.json({ ok: false, error: 'recovery-pending' }, {
					status: 503, headers: { 'retry-after': '1', 'cache-control': 'private, no-store' },
				});
			}
		}
		dbState.sqlDb = sql;
		dbState.sqlStorage = sql ? storage : null;
		// Never signal progress on a successor's lock. A slow stream can
		// lose its turn while waiting for the consumer to read.
		const progress = () => {
			if (epoch !== workerState.runEpoch) return false;
			if (guarded) {
				const log = undo(env);
				if (log.blocked() || log.frameOpen() || log.phpTxnOpen()) return false;
			}
			phpLock.progress();
			return true;
		};
		return work(!!guarded, progress);
		}, { gate });
		return result === ISOLATE_PHP_SHED ? isolateShedResponse() : result;
	};
	// #1258: POST /_pf/wp-cli runs in this object (the one writer) when WP_CLI_ENDPOINT=on.
	// Unset: the /_pf/ answer below, and the module is not loaded.
	if (url.pathname === '/_pf/wp-cli' && env.WP_CLI_ENDPOINT === 'on') {
		const { handleWpCli } = await import('../wp-cli-endpoint.mjs');
		const sql = env.DB_IN_DO === 'on' ? this.ctx.storage.sql : null;
		return handleWpCli(req, env, {
			runCli: (argv, ctl) => runSiteWpCli(argv, ctl, siteOrigin(env, url), { ...wpCliRuntime, withPhp: importGate(this, sql, operator) }),
		});
	}
	// #394 L1: the OPcache boot packs live under /_pf/ in the static assets. They hold compiled PHP of
	// the site's code, so no request may read them; only the object fetches them, through the binding.
	if (url.pathname.startsWith('/_pf/')) return new Response('Not Found', { status: 404 });
	// The scheduled snapshot (#533, db-snapshot.mjs): its own key, SNAPSHOT_TOKEN, never SPIKE_TOKEN.
	// Checked here again, like the spike token: the object trusts nothing it did not check itself.
	if (url.pathname === SNAPSHOT_PATH) {
		const gate = await snapshotGate(req, env);
		if (gate !== 'ok') return gateResponse(gate);
		// #841: re-arm the cron alarm FIRST (only a re-arm; no cron runs here). This call reaches every object daily,
		// even a fully edge-cached site's, where no request re-arms a deleted alarm. Its state goes in the snapshot.
		const snapAlarm = await snapshotRearm(this.ctx.storage, Date.now(), Number(env.CRON_INTERVAL_MS || 60000));
		if (snapAlarm.state !== 'ok') console.log(JSON.stringify({ m: 'alarm', rearmedBy: 'snapshot', was: snapAlarm.state }));
		const sql = env.DB_IN_DO === 'on' ? this.ctx.storage.sql : null;
		if (!sql || !env.MEDIA) return Response.json({ ok: false, error: 'no-db-or-bucket' }, { status: 409 });
		return operator(async (verified, progress) => {
			const held = cronHeld(await this.ctx.storage.get(IMPORT_HOLD_KEY), Date.now()) || importOpen(this, sql);
			const r = await takeSnapshot({ dump: (w) => dumpTo(w, env, 'object', dbState, progress), media: env.MEDIA, build: BUILD_ID, held, alarm: snapAlarm, verified, progress });
			console.log('@event snapshot ' + JSON.stringify(r.body));
			return Response.json(r.body, { status: r.status, headers: { 'cache-control': 'private, no-store' } });
		}, { gate: false });
	}
	const spikeOk = await tokensEqual(req.headers.get('x-spike-token'), env.SPIKE_TOKEN);
	if (url.pathname.startsWith('/_') && !spikeOk) return new Response('forbidden', { status: 403 });
	// MySQL import (#31, #551). The front Worker forwards here when PHP_IN_DO=on,
	// because this isolate holds the MySQL client (index-a-lean.js). On WfP kind a,
	// a streamed bulk import crosses the Durable Object request's I/O context and
	// can fail after replace=1 has already dropped the tables (#1478). Refuse before
	// reading or applying the body; the operator can load the prepared SQL with a
	// MySQL client connected directly to the provider database. Counts and import
	// updates through this route are unavailable there too. No client (b-dosql,
	// SQLite in the object): sqlImport answers 404, as before. The token was checked
	// above; sqlImport checks it again. The prefix rule is unchanged.
	// The token was checked above (spikeOk), so the refusal cannot be probed by a stranger.
	if (url.pathname === '/_sqlimport') return sqlImportRefusal(env, url, req.method) || sqlImport(req, env, url, workerState.dbHandler);
	// Spike: the URL the object got, and the origin it uses.
	if (url.pathname === '/_origin') return Response.json({ objectUrl: raw.url, publicOrigin: origin, used: url.href });
	// The purge state of this object (issue #78): pending, last sent, the last 20 sends, the next alarm.
	// Local tests can resume one stalled statement while another request still holds the PHP lock (#2179).
	if (url.pathname === '/_purgestate' && env.DEV_LOCAL === '1' && req.method === 'POST' && stallReleaseNow(env, spikeOk, req.headers)) {
		const only = req.headers.get('x-pf-fault-stall-release-needle');
		return Response.json({ released: only ? releaseStalledStatements(fault.stallResumes, only) : 0 });
	}
	if (url.pathname === '/_purgestate') return Response.json({ ...((await this.ctx.storage.get(PURGE_STATE_KEY)) || {}), alarm: await this.ctx.storage.getAlarm(), alarmSet: (await this.ctx.storage.get(ALARM_SET_KEY)) || null, alarmFatal: (await this.ctx.storage.get(ALARM_FATAL_KEY)) || null, cronSkip: (await this.ctx.storage.get(CRON_SKIP_KEY)) || null, cronRun: (await this.ctx.storage.get(CRON_RUN_KEY)) || null, now: Date.now() });
	// The build this OBJECT is running (issue #35 slice 5). After a re-upload a
	// warm object keeps the old code until it is evicted, so this reports the
	// object's version, which can lag the Worker's until /_evict or a sleep.
	if (url.pathname === '/_build') { const ab = await this.ctx.storage.get(CRON_ALARM_BUILD_KEY); return Response.json({ build: BUILD_ID, alarmBuild: (ab && ab.build) || null, alarmAt: (ab && ab.at) || null, engine: PHP_ENGINE, recycleMiB: recycleLine(env, ENGINE_RECYCLE_MIB).mib }); } // #771: engine and line; #1152: alarmBuild
	// #394 headroom probe (HEADROOM_PROBE=on, off by default; a MEASUREMENT that ends this isolate, so
	// only on a throwaway). After a real request, this same isolate allocates held 1 MiB ArrayBuffers
	// until it dies, streaming the count (headroom.mjs). The first line is the ledger at that moment, so
	// 255 (a bare isolate, #394 floor probes) minus the reach minus its wasmMiB is what the runtime holds
	// outside the wasm heap. No PHP lock: it never runs PHP. gc reports whether a forced GC exists.
	if (url.pathname === '/_headroom') {
		if (env.HEADROOM_PROBE !== 'on') return new Response('Not Found', { status: 404 });
		const snap = ledgerSnapshot('headroom');
		const gcAvailable = typeof globalThis.gc === 'function';
		if (gcAvailable && url.searchParams.get('gc') === '1') globalThis.gc();
		// #394: counted as a PHP-pending holder while it runs, so the alarm's cron gate (cronGo needs
		// phpPending === 0) does not boot PHP in this isolate in the middle of the measurement.
		workerState.phpPending++;
		const { response, job } = headroomStream({ first: JSON.stringify({ m: 'headroom', build: BUILD_ID, gc: gcAvailable, ...snap }), max: url.searchParams.get('max') || 1024, every: 16, probe: () => headroomLedger() });
		this.ctx.waitUntil(job.finally(() => { workerState.phpPending--; }));
		return response;
	}
	// Reset this object so the next request boots the new code (issue #35 slice 5). #3294 (Part of #1572): the runtime is KEPT
	// (a drop left its memory resident beside the next boot), and the reset waits for a bounded drain: new page requests are refused
	// (503, retryable) and the abort runs only when no PHP run is queued or running, or at the bound (evict.mjs). ctx.abort() may not
	// exist on an older compat date: then 501.
	if (url.pathname === '/_evict') {
		const runEpochAtStart = workerState.runEpoch;
		// ab1210 (#2151, F1): end the pack request on every exit (endPackRequest, packs.mjs).
		try {
			const drain = workerState.evictDrain;
			const plan = evictPlan({ abortable: typeof this.ctx.abort === 'function', draining: drain.draining, build: BUILD_ID, drop: req.headers.get('x-pf-evict-drop') === '1', sqlite: env.DB_IN_DO === 'on', pending: workerState.phpPending, running: workerState.phpRunning });
			console.log(JSON.stringify({ m: 'evict', status: plan.status, start: plan.start, iso: ISOLATE_ID, pending: workerState.phpPending, running: workerState.phpRunning }));
			// The opt-in drop runs at the abort, after the drain (never under a run): a probe that wants a fresh runtime on the same build.
			if (plan.start) this.ctx.waitUntil(drain.start({ abort: (why) => this.ctx.abort(why), drop: plan.drop ? dropRuntime : null, prepare: workerState.retireForReset }));
			return Response.json(plan.body, { status: plan.status, headers: { 'cache-control': 'private, no-store' } });
		} finally {
			endPackRequest(packs, runEpochAtStart, workerState.runEpoch);
		}
	}
	const maxBody = env.MEDIA && isMediaUpload(req, url) ? Number(env.MAX_UPLOAD_BYTES || MAX_UPLOAD_BYTES) : Number(env.MAX_BODY_BYTES || MAX_BODY_BYTES);
	// An overflowed request (#296 (3)) hands its purge back to the front Worker: the object's purge alarm is
	// also its cron driver (a pool object must never run cron), and an object cannot purge the Worker's page
	// cache anyway (measured locally: "no cache API").
	const ctx = { inObject: true, overflowed, storage: this.ctx.storage, waitUntil: (p) => this.ctx.waitUntil(p), requestPurge: overflowed ? async () => 'front' : () => this.requestPurge() };
	ctx.mailGate = createMailGate({ peek: () => mailState.pendingEmails, clear: () => { mailState.pendingEmails = []; }, send: () => sendPending(env, stats, mailState), waitUntil: (p) => this.ctx.waitUntil(p), log: (e) => console.log(JSON.stringify(e)) }); // #1633
	ctx.callId = callId; // #708 review 2: per request, so overlapping runs (after a stale takeover) keep their own id
	if (url.pathname === '/_d1ping') return d1ping(req, env, url, ctx, workerState.dbHandler, withPhp);
	// DB_IN_DO=on: WordPress's database is this object's SQLite (8j).
	const sql = env.DB_IN_DO === 'on' ? this.ctx.storage.sql : null;
	if (url.pathname === '/_dbping') return dbping(env, url, sql);
	if (url.pathname === '/_dbexport' && req.method === 'GET') {
		const from = url.searchParams.get('from') === 'd1' ? 'd1' : 'object';
		if (from === 'object' && !sql) return new Response('DB_IN_DO is off', { status: 409 });
		// Return headers only after the gate opens. Keep the lock until the
		// consumer drains the stream, without waiting on backpressure here.
		return new Promise((resolve, reject) => {
			const job = operator((verified, progress) => {
				// #4984: asked with the lock held, so no first part can land between the answer and the dump.
				if (importOpen(this, sql)) return resolve(importOpenExport());
				const { readable, writable } = new TransformStream();
				resolve(new Response(readable, { headers: { 'content-type': 'application/x-ndjson', 'cache-control': 'private, no-store' } }));
				// #4869: the per-table counts only on request, so the end line of every other reader has none.
				return dumpTo(writable.getWriter(), env, from, dbState, progress, url.searchParams.get('counts') === '1');
			}, { gate: false });
			this.ctx.waitUntil(job);
			job.then(resolve, reject);
		});
	}
	if (url.pathname === '/_hold') return moveHoldRequest(this.ctx.storage, req.method, url);
	if (url.pathname === '/_mysqlexport' && req.method === 'GET') {
		// #479: a rows-only, paged export of one table (mysql-export.mjs). Raw sql.exec, no PHP
		// boot, read only; the caller proves it complete against ?stats=1 (COUNT and MAX(rowid)).
		if (!sql) return new Response('DB_IN_DO is off', { status: 409 });
		if (importOpen(this, sql)) return importOpenExport();
		return exportRequest((q, ...b) => { const c = sql.exec(q, ...b); return { columns: c.columnNames, rows: [...c.raw()] }; }, url);
	}
	if (url.pathname === '/_dbcounts' && req.method === 'GET') {
		// Per-table row counts for the import self-verify (issue #165): bounded
		// (one COUNT(*) per table), so it completes for a large object where a
		// full /_dbexport does not. Raw sql.exec (no PHP boot), read before any
		// page view, so no undo-log tables are made; same data tables as dumpTo.
		if (!sql) return new Response('DB_IN_DO is off', { status: 409 });
		const all = [...sql.exec("SELECT name FROM sqlite_master WHERE type = 'table'").raw()].map((r) => r[0]);
		return Response.json({ rows: tableCounts(sql, all), databaseBytes: sql.databaseSize });
	}
	if (url.pathname === '/_dbimport' && req.method === 'POST') {
		if (!sql) return new Response('DB_IN_DO is off', { status: 409 });
		const text = await req.text();
		return operator(async (_guarded, progress) => {
			const epoch = workerState.runEpoch;
			// Even replace=1 must preserve an unresolved rollback.
			await this.ctx.storage.put(IMPORT_HOLD_KEY, Date.now() + IMPORT_HOLD_MS);
			try {
				// the database changes outside WordPress's cache (#3851)
				if (!(await objectCacheBulkChange(oc))) throw new Error('the object cache token could not be changed, so nothing was imported');
				const done = await importKeysOff(sql, this.ctx.storage, () => importInto(sql, this.ctx.storage, text, url.searchParams.get('replace') === '1', url.searchParams.get('append') === '1', workerState.replicaState), () => epoch !== workerState.runEpoch, progress);
				forgetImportOpen(this); // #4984: a first part opens the import, and the end line closes it
				// Replacement, and the drop of the engine tables (#3807), remove the old undo schema and triggers.
				if (url.searchParams.get('replace') === '1' || done.engineDropped) dbState.undoLog = null;
				// The pages in the page cache show the old database: the object purges them (issue #78).
				return Response.json({ ...done, databaseBytes: sql.databaseSize }, { headers: { 'x-cache-purge': await this.requestPurge() } });
			} catch (e) {
				const body = { ok: false, error: String((e && e.message) || e) };
				// #5196: an ended run is the one refusal that the same part can pass: a restore sends a 503 again, not a 400.
				if (e && e.code === IMPORT_RUN_ENDED) return Response.json(body, { status: 503, headers: { 'retry-after': '1', 'cache-control': 'private, no-store' } });
				return Response.json(body, { status: 400 });
			}
		}, { gate: false });
	}
	// Queue: requests ahead of this one in the PHP lock (a count), and the
	// wait for the lock (the clock moves at the I/O that ends each request).
	const tArrive = Date.now();
	// #708: a request whose start-by has passed never queues and never runs: its caller has given up. Otherwise the
	// remainder is this run's shed bound (the tighter of it and PHP_QUEUE_SHED_MS), and a shed never runs PHP.
	const plan = objectShedPlan(startByHeader, tArrive, phpShedMs(env, true));
	let lateByClock = false;
	// #721: a caller already gone (request.signal, with enable_request_signal) is refused here too: one refusal, before
	// this object writes anything.
	const callerSignal = disconnectSignal(env, raw.signal); // null with OBJECT_DISCONNECT_SHED=off
	const gone = !!(callerSignal && callerSignal.aborted);
	if (plan.refuseNow || gone) {
		console.log(JSON.stringify({ m: 'php-lock', iso: ISOLATE_ID, event: 'shed', at: 'arrive', why: gone ? 'disconnect' : 'start-by', ...(callId ? { call: callId } : {}) }));
		return startByResponse();
	}
	// #3294: the object drains for /_evict. A request that arrives now never writes, queues or runs PHP (REVIEW-3312-ERNST F2).
	if (workerState.evictDrain.draining) { console.log(JSON.stringify({ m: 'evict-refused', at: 'arrive', iso: ISOLATE_ID, path: url.pathname })); return drainRefusal(); }
	// #4984: from here on a request can run PHP (a visit, /_install, /_activate, /_runcron, the probes). While an
	// import is open each one is refused, and writes and arms nothing.
	if (importOpen(this, sql)) return importRefusal();
	// #715 review3 2: a real request writes its origin and arms cron after the refusal (review2 5: a refused request
	// writes nothing) and OUTSIDE the PHP lock, so this storage I/O never delays a grant. A request shed later in the
	// queue has written only these two: the origin key and the alarm, never site data (x-write-loss is about the site).
	if (armsCron) {
		workerState.lastOrigin = origin;
		await this.ctx.storage.put(ORIGIN_KEY, origin);
		// A STALE alarm (long past, its run never completed) counts as none (#291): otherwise it
		// blocks every later arm and the cron stops for good. alarm-arm.mjs.
		// A stale one is deleted, then set (rearm): a re-set alone was not delivered on ggc-test.
		const ra = await rearm(this.ctx.storage, Date.now(), Number((workerState.ENV && workerState.ENV.CRON_INTERVAL_MS) || 60000));
		if (ra.stale) console.log(JSON.stringify({ m: 'alarm', unstuck: true, was: ra.was }));
		// #390: a request pulls an idle-backed-off alarm back to the normal interval (its work may be due soon).
		if (!ra.armed) {
			const pl = await pullIn(this.ctx.storage, Date.now(), Number((workerState.ENV && workerState.ENV.CRON_INTERVAL_MS) || 60000));
			if (pl.pulled) await this.ctx.storage.delete(IDLE_KEY);
		}
	}
	const ahead = workerState.phpPending;
	const isSpikeLongOp = url.pathname === '/_install' || url.pathname === '/_activate';
	// #603 (B) test seam (BOOT_TEST_DELAY_MS set, a spike request only): drop the runtime OUTSIDE the PHP lock,
	// as /_evict and a stale lock do, so the drop can land in the middle of another request's boot.
	if (bootTestDelayMs(env) && spikeOk && req.headers.get('x-pf-test-drop') === '1') dropRuntime();
	// #962: an idle lookup waits one beat so the templates list can take the lock first.
	const lookupYield = templateLookupYield(req.method, url, phpLock);
	if (lookupYield) await new Promise((resolve) => setTimeout(resolve, lookupYield));
	// #3294 F2: a request that passed the check above before the drain began has awaited since (the origin write, the alarm, the
	// beat); it is checked again here, with no await between this check and the count, so the drain sees every run it lets in.
	if (workerState.evictDrain.draining) { console.log(JSON.stringify({ m: 'evict-refused', at: 'queue', iso: ISOLATE_ID, path: url.pathname })); return drainRefusal(); }
	// #3294 F4: this request's pending hold ends exactly once: its run's end, a throw anywhere in the run (the setup below too),
	// a shed, or abandonRun ending its run (runRelease).
	let pendingHeld = true;
	const releasePending = () => { if (pendingHeld) { pendingHeld = false; workerState.phpPending--; } };
	workerState.phpPending++;
	// #296: shed only with PHP_QUEUE_SHED_MS set (the default is never, on every path).
	const objectTurn = async () => {
		const waitMs = Date.now() - tArrive;
		// #4984: asked again with the PHP lock held: a request that waited behind the first part is refused too.
		if (importOpen(this, sql)) return importRefusal();
		dbState.sqlDb = sql;
		dbState.sqlStorage = sql ? this.ctx.storage : null;
		const realTxn = sql && env.REAL_TRANSACTIONS !== 'off';
		// #809's seam, read BEFORE the recovery: the request that turns it off is the one whose recovery succeeds.
		const uf = undoFailSet(env, spikeOk, req.headers);
		if (uf !== null) { dbState.undoFailOn = uf; console.log(JSON.stringify({ m: 'fault-undo', on: uf })); }
		const myEpoch = workerState.runEpoch; // bd1201 (#1571): the run this request belongs to
		if (realTxn) await txnRecover(sql, this.ctx.storage, undo, deleteFrameR2);
		// #4950: the lock can end this run while the recovery waits on R2. The lock and the undo log are the next run's then: arm()
		// would roll back its transaction. PHP has not run, so nothing of this request is saved and it is safe to retry.
		if (myEpoch !== workerState.runEpoch) {
			console.log(JSON.stringify({ '@event': 'run-ended-in-recovery', m: 'run-ended-in-recovery', iso: ISOLATE_ID, method: req.method, path: url.pathname, answered: 503, ...(callId ? { call: callId } : {}) }));
			const headers = new Headers({ 'content-type': 'text/plain; charset=utf-8', 'retry-after': '5', 'x-write-loss': 'none' });
			noStoreAnywhere(headers);
			return new Response('The request did not start. Nothing was saved. Please try again in a few seconds.\n', { status: 503, headers });
		}
		// #352: arm the request frame (REQUEST_FRAMES=on); it opens at the first write. The Worker sends the id.
		// #4900, #4908: arm() throws when a left transaction cannot be rolled back (stranded) or a forgotten log cannot be
		// cleared (the next arm() tries again). blocked() is true then, so the check below answers 503.
		if (realTxn) {
			try {
				undo(env).arm(sql, req.headers.get('x-pf-req') || 'obj-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8), this.ctx.storage);
			} catch (e) {
				console.log(JSON.stringify({ m: 'arm-failed', at: 'request', error: String((e && e.message) || e).slice(0, 160) }));
			}
		}
		// #730: the post-INSERT fault, a measurement for throwaway sites only (fault-inject.mjs).
		fault.faultPending = faultArmed(env, spikeOk, req.headers);
		fault.faultReq = fault.faultPending ? req.headers.get('x-pf-req') : null;
		{ const needle = sqlFailNeedle(env, spikeOk, req.headers); if (needle !== null || !fault.sqlFailCron) fault.sqlFailAt = needle; } // #766 (bd1201: an armed cron-seam needle outlives ordinary requests until a statement consumes it)
		fault.sqlFailMsg = sqlFailMessage(req.headers);
		// bd1201 (#1571): arm a stall or resume one from this request's run.
		const sn = stallNeedle(env, spikeOk, req.headers);
		if (sn !== null) {
			fault.stallAt = sn;
			fault.stallAtMs = Math.min(60000, Math.max(0, Number.parseInt(req.headers.get('x-pf-fault-stall-ms') || '0', 10) || 0));
		}
		if (stallReleaseNow(env, spikeOk, req.headers)) releaseStalledStatements(fault.stallResumes, req.headers.get('x-pf-fault-stall-release-needle'));
		fault.sqlFailCron = fault.sqlFailAt !== null && (fault.sqlFailCron || sqlFailSticky(req.headers));
		fault.endFailOn = endFailNow(env, spikeOk, req.headers);
		fault.killMsg = killNow(env, spikeOk, req.headers, req.headers.get('x-pf-req'));
		// One PHP run at a time (withPhp), so one slot holds this run's answer.
		turnstileSlot.set(turnstileHeader);
		try {
			// #809: a stranded frame (its rollback and the recovery above both failed) is still stored open. Nothing
			// may write under it, so no PHP runs: the answer is the retryable platform failure, until a recovery
			// succeeds (txnRecover above, on the next request). undo-log.mjs refuses its writes as well.
			// #4908: the same while a clear is owed, so PHP cannot send mail or call out and then save nothing.
			if (realTxn && undo(env).blocked()) {
				// #4887: the Worker can send an id again, and an earlier attempt of it can have saved rows. "Nothing was saved" only
				// with no row for the id, or with a row that proves a rollback. arm() records nothing while blocked, so the row is the
				// earlier attempt's.
				const id = req.headers.get('x-pf-req');
				const row = id ? undo(env).status(sql, id) : null;
				const json = wantsJson(url.pathname, url.search, req.headers.get('accept'));
				const sf = row === null || frameProvesRollback(row) ? statementFailureResponse(1, json, false) : writeLossResponse('unknown', json, 'internal');
				undo(env).refused?.(); // #4887: no PHP runs for this request, and the block ends here
				console.log(JSON.stringify({ '@event': 'frame-stranded-refused', m: 'frame-stranded-refused', method: req.method, path: url.pathname, answered: sf.status }));
				return new Response(sf.body, { status: sf.status, headers: sf.headers });
			}
			let res;
			try {
				res = await handle(req, env, url, spikeOk, maxBody, ctx);
			} catch (e) {
				ctx.mailGate.hold(e && e.runEnded ? 'run-ended' : 'threw', { method: req.method, path: url.pathname }, { owns: myEpoch === workerState.runEpoch }); // #1633: an ended run's mail was held in abandonRun
				if (e && e.runEnded) return runEndedResponse(req, url);
				throw e;
			}
			if (myEpoch !== workerState.runEpoch) { ctx.mailGate.hold('run-ended', { method: req.method, path: url.pathname }, { owns: false }); return runEndedResponse(req, url); } // #1633: the list is the new run's now // bd1201 (#1571): ended while it ran; its frame is the lock's to undo, never closed here
			// bd1201 (#1580): the kill seam. The object dies here, after PHP answered and before the frame closes, once per call id.
			if (fault.killMsg) { const m = fault.killMsg; fault.killMsg = null; fault.endFailOn = true; throw new Error(m); }
			if (realTxn) {
				// bd1201 (#1576): a frame close that fails is a failed request, never PHP's 2xx. The frame stays open in storage and
				// the next request in this object, or the next isolate, rolls it back first (#3990): "unknown" is the safe claim.
				let endErr = txnEndStrict(sql, this.ctx.storage, undo, fault);
				if (endErr?.then) {
					endErr = await endErr; // #5194: an open transaction was undone with the keys off
					if (myEpoch !== workerState.runEpoch) { ctx.mailGate.hold('run-ended', { method: req.method, path: url.pathname }, { owns: false }); return runEndedResponse(req, url); }
				}
				if (endErr) {
					ctx.mailGate.hold('frame-close', { method: req.method, path: url.pathname }); // #1633: the frame is rolled back next isolate; no mail for a rolled-back change
					const wl = writeLossResponse('unknown', wantsJson(url.pathname, url.search, req.headers.get('accept')), 'internal');
					console.log(JSON.stringify({ '@event': WRITE_LOSS_EVENT, m: WRITE_LOSS_EVENT, kind: 'internal', phase: 'frame-close', ...(await memIdOf(req, env)), method: req.method, path: url.pathname, failed: 'unknown', error: endErr.slice(0, 120), phpStatus: res.status, answered: wl.status, call: req.headers.get(CALL_HEADER) }));
					return new Response(wl.body, { status: wl.status, headers: wl.headers });
				}
			}
			ctx.mailGate.release(); // #1633: the request's last failure point has passed; send what handle() deferred
			try {
				// inMs: from the start of fetch to the response (object clock). The
				// Worker's object time minus inbox minus inMs is the wait to send the
				// response back, which the next request's PHP can block the same way.
				res.headers.set('x-perf-queue', JSON.stringify({ inboxMs, ahead, waitMs, inMs: Date.now() - tArrive }));
			} catch {}
			return res;
		} finally {
			turnstileSlot.clear();
			if (ctx.mailGate.deferred) ctx.mailGate.hold('threw', { method: req.method, path: url.pathname }, { owns: myEpoch === workerState.runEpoch }); // #1633: a throw after handle (the kill seam)
			fault.faultPending = false; // #730: never carried to the next request
			if (!fault.sqlFailCron) fault.sqlFailAt = null; // #766: nor this (bd1201: unless the cron seam keeps it for the next leg)
			fault.sqlFailCron = fault.sqlFailAt !== null && fault.sqlFailCron; // kept only while armed and unconsumed
			// A request that threw also ends its transaction (rolled back), and keeps its frame. Idempotent.
			const ending = realTxn && myEpoch === workerState.runEpoch ? txnEnd(sql, this.ctx.storage, undo, fault) : null; // bd1201 (#1571): never end a NEW run's frame
			if (ending) await ending; // #5194: an open transaction was undone with the keys off
			fault.endFailOn = false; // bd1201: after the close above, so a failing close fails here too, as a real one would (#1576, #1580)
			fault.killMsg = null;
			releasePending();
			// Hold cron off briefly so an externally-armed alarm cannot run runCron in the
			// /_install -> /_activate gap, where /_activate would reuse the cron runtime (#185).
			if (isSpikeLongOp) workerState.lastSpikeEndAt = Date.now();
		}
	};
	// #3294 F4: the hold is released on every exit of the run, a throw in its setup included (txnRecover, the frame arm, the pack
	// handle), and abandonRun can release it when it ends this run (its finally may never come).
	const objectRun = await withPhp(async () => {
		workerState.runRelease = releasePending;
		try {
			bindPackStorage(packs, this.ctx); // pagefeather#3221: the pack store's handle, inside the PHP turn only, as the database handle (REVIEW-3255-ERNST F2)
			return await objectTurn();
		} finally {
			releasePending();
			if (workerState.runRelease === releasePending) workerState.runRelease = null;
		}
	}, {
		shedMs: plan.shedMs,
		tag: callId ? { call: callId } : null,
		shedWhy: plan.byStartBy ? 'start-by' : 'queue-shed',
		// #715 review2 4, review3 4 and 5: the lock rechecks the start-by at a contended grant, on a clock read again.
		signal: callerSignal, // #721: a queued waiter sheds when its caller disconnects (why: disconnect), unless off
		// #752, #754: the tick is a real subrequest to this site's own TICK_PATH, never to this object.
		recheck: plan.startBy > 0 ? async () => { const rc = await recheckStartBy(plan.startBy, { tick: () => tickFetch(origin), signal: callerSignal }); lateByClock = rc.late; return rc; } : null,
		priority: templateQueuePriority(req.method, url), // #962
		staleAction: 'shed', // #1060: a stuck head sheds this waiter (503), never a second runtime beside it
	});
	if (objectRun === ISOLATE_PHP_SHED) {
		releasePending();
		return isolateShedResponse();
	}
	if (objectRun !== PHP_SHED) return objectRun;
	releasePending(); // a shed run never ran its finally
	// A start-by shed says so: queued, never ran, safe to retry. The operator's PHP_QUEUE_SHED_MS keeps its own answer.
	return plan.byStartBy || lateByClock ? startByResponse() : phpShedResponse();
}
