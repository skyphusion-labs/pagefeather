// Boot statements sent from JS while the PHP runtime starts (skyphusion-labs/pagefeather#2201, sprint bq1211 item 3).
//
// On a cold isolate PHP's first statements are the same every time (boot-sql-set.mjs) but PHP sends them only after the runtime
// is up, one after another. Here the Worker sends that fixed list on a connection of its own while the runtime boots, and answers
// PHP's matching statements from the results. OFF unless the deploy var BOOT_SQL_PREFETCH is exactly "on" (never a header).
//
// The rules (the issue and TM-BQ1211-ERNST P1 to P11), each one tested with a mutant:
//  - A result is served only for a statement whose text equals the NEXT entry, byte for byte (no trim, no case fold), in list
//    order, at most once. Any other statement of the run (a write, SET, START TRANSACTION, a different read, a repeat) drops
//    the REST of the set: PHP then runs everything live. The set is also dropped at the end of the run and on reset().
//  - The state is one object made for one run (reset() makes a new one) and held by closures, never read by the next run. The
//    prefetch connection of a dropped state is always closed.
//  - P1: the statements go out ONE AT A TIME, in list order. With a version flag on, entry 0 is the version read PHP itself will
//    make (seqReadSql, or versionsReadSql); the options read is not even SENT until that answer is back, and PHP gets that same
//    answer. So rows are never older than the version PHP holds. Both version flags on, or an unreadable prefix: refused.
//  - P7: each result carries its send time and is not served past PREFETCH_MAX_AGE_MS. P8: PHP waits for an entry that is still
//    in flight at most PREFETCH_WAIT_MS, then runs its own statement live. A failed, timed out or cut statement is never served:
//    it is dropped and PHP's own statement runs. Served and live statements are counted apart (prefetchStats).
//  - P9: only a run that boots PHP starts a prefetch (index.js calls prefetchStart on a cold boot, after every gate), one
//    connection per run, closed on every path.
//  - Schema read: PHP's wp-config.php sends SELECT DATABASE() first on a Hyperdrive boot (the login database can differ from the
//    bridge's schema, so only PHP's own connection can answer it). That one text, byte for byte, runs LIVE on PHP's connection and
//    neither consumes nor drops the set, but only before the first entry is served and only once per run. Any other statement, a
//    second one, or one after a served entry keeps the rule above. (skyphusion-labs/pagefeather#2201: it dropped every boot.)
//  - P11: a log line names the list index, the entry id and lengths; never SQL text, never a row.
import { validPrefix, seqReadSql, classify } from './seqlock.mjs';
import { versionsReadSql } from './versions-guard.mjs';
import { BOOT_SQL_SET } from './boot-sql-set.mjs';

export const PREFETCH_WAIT_MS = 500; // PHP waits this long for a result still in flight, then goes live
export const SCHEMA_READ_SQL = 'SELECT DATABASE()'; // the text php/wp-config.php sends; a test reads wp-config.php to keep them equal
export const PREFETCH_MAX_AGE_MS = 10000; // a result older than this (from the send) is not served; a boot p50 is about 2.8 s
const MODE_RE = /^[A-Za-z_,]*$/;

/** The flag: exactly "on", from the deploy's env. Never a header, never a query string. */
export function bootPrefetchOn(env) {
	return Boolean(env) && env.BOOT_SQL_PREFETCH === 'on';
}

// The WordPress sql_mode the PHP side puts in a SELECT as a hint (php/hyperdrive-sql-mode.php skyphusion_hd_hint, when
// HYPERDRIVE_SQL_MODE is set). The Worker writes the constant under the same test, so this is the same text PHP will send.
function sqlModeOf(env) {
	const v = env && env.HYPERDRIVE_SQL_MODE;
	return typeof v === 'string' && MODE_RE.test(v) ? v.toUpperCase() : null;
}
function hinted(sql, mode) {
	if (mode === null) return sql;
	if (!/^SELECT\b/.test(sql) || /^SELECT\s*\/\*\+/.test(sql)) throw new Error('boot prefetch: only a plain SELECT takes the hint');
	return `SELECT /*+ SET_VAR(sql_mode='${mode}') */${sql.slice(6)}`;
}

/** The entries for this deploy: { entries: [{ id, text, gate }] } or { refused: why }. Pure: env and the prefix only. */
export function buildBootSet(env, prefix) {
	if (!validPrefix(prefix)) return { refused: 'prefix' };
	const seq = Boolean(env) && env.OBJECT_CACHE_SEQLOCK === 'on';
	const ver = Boolean(env) && env.OBJECT_CACHE_VERSIONS === 'on';
	if (seq && ver) return { refused: 'both-version-flags' };
	const mode = sqlModeOf(env);
	const entries = [];
	// P1: the version read goes first, and is answered before anything after it is sent.
	if (seq) entries.push({ id: 'gate-seqlock', gate: true, text: hinted(seqReadSql(prefix), mode) });
	if (ver) entries.push({ id: 'gate-versions', gate: true, text: hinted(versionsReadSql(prefix), mode) });
	for (const e of BOOT_SQL_SET) entries.push({ id: e.id, gate: false, text: hinted(e.sql.split('{P}').join(prefix), mode) });
	return { entries };
}

const TIMEOUT = Symbol('timeout');
const defaultLog = (o) => console.log(JSON.stringify(o));

// handler: { query, end, reset, oneShot?, openAux? ... }. openAux(env) -> { query(sql) -> reply, end(), destroy() } on a connection of
// its own. Without it, or with the flag off, every call goes straight through.
export function withBootPrefetch(handler, { tablePrefix, log = defaultLog, now = Date.now, waitMs = PREFETCH_WAIT_MS, maxAgeMs = PREFETCH_MAX_AGE_MS } = {}) {
	if (!handler) return handler;
	const counts = { started: 0, served: 0 };
	const refusedLogged = new Set();
	const prefixOf = (env) => (typeof tablePrefix === 'function' ? tablePrefix(env) : 'wp_');
	let st = fresh();
	function fresh() {
		return { entries: null, next: 0, dead: false, reason: null, session: null, closeP: null, served: 0, schemaRead: false };
	}
	function mkEntry(e) {
		let settle;
		const done = new Promise((ok) => { settle = ok; });
		return { id: e.id, text: e.text, gate: e.gate, sentAt: 0, done, settle };
	}
	function closeSession(s) {
		if (s.closeP) return s.closeP;
		const sess = s.session;
		if (!sess) return Promise.resolve();
		s.session = null;
		s.closeP = Promise.resolve()
			.then(() => sess.end())
			.catch(() => {
				try { if (typeof sess.destroy === 'function') sess.destroy(); } catch { /* already closed */ }
			});
		return s.closeP;
	}
	// Drop the rest of the set. Wakes every waiter (no answer), closes the connection. Once per state.
	function drop(s, reason, info = {}) {
		if (s.dead) return;
		s.dead = true;
		s.reason = reason;
		if (!s.entries) return;
		for (const e of s.entries) e.settle(null);
		closeSession(s);
		const normal = reason === 'end' || reason === 'reset';
		log({ '@event': 'boot-prefetch', m: 'boot-prefetch', action: normal ? reason : 'drop', ...(normal ? {} : { reason }), at: s.next, of: s.entries.length, served: s.served, ...(s.entries[s.next] ? { id: s.entries[s.next].id } : {}), ...info });
	}
	function finish(s) {
		s.dead = true;
		s.reason = 'done';
		closeSession(s);
		log({ '@event': 'boot-prefetch', m: 'boot-prefetch', action: 'done', served: s.served, of: s.entries.length });
	}
	// One statement at a time, in list order, on one connection. The next is not sent before the one before it is answered.
	async function pump(s, env) {
		let sess = null;
		try {
			sess = await handler.openAux(env);
			if (s.dead) {
				try { await sess.end(); } catch { try { sess.destroy(); } catch { /* gone */ } }
				sess = null;
				return;
			}
			s.session = sess;
			for (const e of s.entries) {
				if (s.dead) break;
				e.sentAt = now();
				const r = await sess.query(e.text);
				if (s.dead) break;
				const good = Boolean(r) && r.ok === true;
				e.settle(good ? { reply: r } : null);
				if (!good) {
					e.failed = true;
					break; // nothing after a failed statement is sent
				}
			}
		} catch {
			// a connect that failed or a query that threw: no answer, the entries below settle with none
		} finally {
			for (const e of s.entries) e.settle(null);
			closeSession(s);
		}
	}
	function waitFor(e) {
		let t;
		const timer = new Promise((ok) => { t = setTimeout(() => ok(TIMEOUT), waitMs); });
		return Promise.race([e.done, timer]).finally(() => clearTimeout(t));
	}
	function missReason(env, m) {
		if (typeof m.mysql !== 'string') return 'binary';
		const kind = classify(m.mysql, prefixOf(env)).kind;
		return kind === 'read' ? 'mismatch' : kind === 'write' ? 'write' : 'not-read'; // not-read: SET, START TRANSACTION, COMMIT, USE
	}

	const wrapped = {
		...handler,
		reset() {
			const old = st;
			st = fresh();
			drop(old, 'reset'); // an abandoned run's connection is closed, not left
			return handler.reset();
		},
		async end() {
			const s = st;
			drop(s, 'end');
			try { await s.closeP; } catch { /* closed or destroyed */ }
			return handler.end();
		},
		// Called by index.js when a cold boot begins (after the access gates, the operator routes and the holds). One per run.
		prefetchStart(env) {
			if (!bootPrefetchOn(env) || typeof handler.openAux !== 'function') return false;
			const s = st;
			if (s.entries || s.dead) return false;
			// #2201 (S3): a throw while the list is built never reaches the request. The set is refused and PHP runs live.
			let b;
			try {
				b = buildBootSet(env, prefixOf(env));
			} catch {
				b = { refused: 'build-error' };
			}
			if (b.refused) {
				s.dead = true;
				s.reason = 'refused';
				if (!refusedLogged.has(b.refused)) {
					refusedLogged.add(b.refused);
					log({ '@event': 'boot-prefetch', m: 'boot-prefetch', action: 'refused', reason: b.refused });
				}
				return false;
			}
			s.entries = b.entries.map(mkEntry);
			counts.started++;
			pump(s, env).catch(() => {});
			return true;
		},
		prefetchStats() {
			return { started: counts.started, served: counts.served };
		},
		async query(env, m) {
			const s = st;
			if (!s.entries || s.dead) return handler.query(env, m);
			const e = s.entries[s.next];
			if (m.mysql === SCHEMA_READ_SQL && s.next === 0 && !s.schemaRead) {
				s.schemaRead = true; // once per run; PHP's own connection answers it, the prefetch connection never does
				return handler.query(env, m);
			}
			if (!e || m.mysql !== e.text) {
				drop(s, missReason(env, m), { plen: typeof m.mysql === 'string' ? m.mysql.length : -1, elen: e ? e.text.length : -1 });
				return handler.query(env, m);
			}
			const got = await waitFor(e);
			if (s.dead) return handler.query(env, m); // the run ended or was reset while this waited
			if (got === TIMEOUT || got === null) {
				drop(s, got === TIMEOUT ? 'timeout' : e.failed ? 'error' : 'no-answer');
				return handler.query(env, m);
			}
			if (now() - e.sentAt > maxAgeMs) {
				drop(s, 'age');
				return handler.query(env, m);
			}
			s.next++;
			s.served++;
			counts.served++;
			if (s.next >= s.entries.length) finish(s);
			return got.reply;
		},
		_state: () => ({ next: st.next, dead: st.dead, reason: st.reason, started: Boolean(st.entries), hasSession: Boolean(st.session) }),
	};
	if (typeof handler.oneShot === 'function') {
		// A write on the one-shot connection (the cron idle gate, the media sweep) ends the set too: nothing is served after it.
		wrapped.oneShot = (env, sql) => {
			const s = st;
			if (s.entries && !s.dead && classify(String(sql), prefixOf(env)).kind !== 'read') drop(s, 'oneshot-write');
			return handler.oneShot(env, sql);
		};
	}
	return wrapped;
}
