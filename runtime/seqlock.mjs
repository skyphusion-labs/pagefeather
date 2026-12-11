// A trigger-free invalidation signal for the approach A object cache (skyphusion-labs/pagefeather#2153, step 3; design on
// the issue, comment 7595578968, approved with conditions). OBJECT_CACHE_SEQLOCK=on, default OFF.
//
// One small table per site, <prefix>skyph_cache_seq (grp, v, n, hot_until), holds a version per cache group (posts, post_meta and,
// since skyphusion-labs/pagefeather#2200, options: alloptions, notoptions and the single options). The Worker's DB bridge, where
// EVERY PHP statement passes, bumps it around each write (a seqlock with a
// lease), so the signal needs no trigger (PlanetScale has none) and no WordPress hook (a hook misses direct $wpdb writes):
//
//   before the first write of a group in a run, awaited:  n = n + 1 (or 1 when the lease ran out), hot_until = now + lease, v = v + 1
//   the write
//   at the end of the run, awaited, before the response:  n = n - 1, hot_until = 0 when this was the last writer, v = v + 1
//
// A reader reads the versions ONCE per request before any data read (php/object-cache-js.php). A group that is hot (a write
// is in flight, or its writer died inside the lease) is read per request: nothing is stored under it. Otherwise the group's
// salt is "s<v>". So a reader can only store old data under a version that the writer has already moved past, and a writer
// that dies between the two bumps costs only the lease (LEASE = the query bound + a margin, so a write still in flight cannot
// commit after the lease ended). Inside a PHP transaction the bump joins the transaction, just before COMMIT: atomic with the write.
//
// The statement reader below is the whole trick: anything that is not plainly a read is a write; a statement that cannot be
// read bumps EVERY group; the tables are found by a scan of the whole statement, never by "the first table" (dbTableOf in
// pure.mjs is a counter for x-oc-stats and must not be used here).
//
// Pure apart from the handler it wraps: query is the dbHandler (mysql-lean-bridge.js) shape, async (env, {mysql}) -> {ok, rows?, error?, errno?}.
import { queryTimeoutMs } from './connector.mjs';

// O9 of TM-BQ1211-ERNST: this list is the whole scope. Only options joined it in #2200: never users, user_meta, site-options,
// sessions or a WooCommerce group (a test pins the list). It is also what the PHP drop-in is told to put under the signal
// (index.js defines JS_OBJECT_CACHE_SEQLOCK from it).
export const SEQ_GROUPS = Object.freeze([{ grp: 'posts', table: 'posts' }, { grp: 'post_meta', table: 'postmeta' }, { grp: 'options', table: 'options' }]);
export const LEASE_MARGIN_MS = 10000;
export const ABSENT_TTL_MS = 60000;
const NO_TABLE_ERRNO = 1146;

// O11 of TM-BQ1211-ERNST: the signal is read from the primary, and a replica can answer an older row than the version it
// just read. A replica reader is refused: the flag counts as OFF (no bump, nothing under the signal in PHP) and the isolate
// logs it once. This repo spells a replica reader two ways, and both are refused: user@replica in the login (PlanetScale)
// and <database>@replica in the database name (see foldDb in deploy/provision/data-teardown.mjs). A PlanetScale replica
// credential with no mark in the login or the database name cannot be seen here: that is the adopt doctor check (pagefeather#2262).
export function replicaLogin(env) {
	const h = env && env.HYPERDRIVE;
	const marked = (v) => typeof v === 'string' && /@replica\b/i.test(v);
	return Boolean(h) && (marked(h.user) || marked(h.database));
}
// The one question "is the seqlock signal on for this site": the flag is exactly 'on' and the login is not a replica.
export function seqlockOn(env) {
	return Boolean(env) && env.OBJECT_CACHE_SEQLOCK === 'on' && !replicaLogin(env);
}

export function validPrefix(prefix) {
	return typeof prefix === 'string' && /^[A-Za-z0-9_]{1,20}$/.test(prefix);
}
export function seqTable(prefix) { return `${prefix}skyph_cache_seq`; }
export function leaseMs(env) { return queryTimeoutMs(env) + LEASE_MARGIN_MS; }
const NOW_MS = 'CAST(UNIX_TIMESTAMP(NOW(3)) * 1000 AS UNSIGNED)';

// The reader's statement (the PHP drop-in sends exactly this; versions-guard.mjs matches it, whole).
export function seqReadSql(prefix) {
	return `SELECT grp, v, (hot_until > ${NOW_MS}) AS hot FROM ${seqTable(prefix)}`;
}
const list = (groups) => [...groups].map((g) => `'${g}'`).join(', ');
// MySQL evaluates the assignments of a single-table UPDATE left to right, and a later one sees an earlier one: n is
// computed from the OLD hot_until, hot_until from the OLD n. (To confirm on the throwaway with the status op below.)
export function beforeSql(prefix, groups, lease) {
	return `UPDATE ${seqTable(prefix)} SET n = IF(hot_until > ${NOW_MS}, n + 1, 1), hot_until = ${NOW_MS} + ${Math.trunc(lease)}, v = v + 1 WHERE grp IN (${list(groups)})`;
}
// A run that outlives half its lease (a long cron leg) renews it: same writer, so n is not counted again.
export function renewSql(prefix, groups, lease) {
	return `UPDATE ${seqTable(prefix)} SET hot_until = ${NOW_MS} + ${Math.trunc(lease)}, v = v + 1 WHERE grp IN (${list(groups)})`;
}
export function afterSql(prefix, groups) {
	return `UPDATE ${seqTable(prefix)} SET hot_until = IF(n <= 1, 0, hot_until), n = IF(n > 0, n - 1, 0), v = v + 1 WHERE grp IN (${list(groups)})`;
}
// Inside a transaction: the version moves with the commit; the lease is not touched.
export function inTxSql(prefix, groups) {
	return `UPDATE ${seqTable(prefix)} SET v = v + 1 WHERE grp IN (${list(groups)})`;
}
// Only the version moves (F6 of the #2159 review): n and hot_until belong to a writer that may be in flight right now.
export function bumpAllSql(prefix) {
	return `UPDATE ${seqTable(prefix)} SET v = v + 1`;
}

// ---- the statement reader ------------------------------------------------------------------------------------------
// Tokens outside strings and comments. Returns null when the statement cannot be read with certainty: an unbalanced quote or
// comment, a MySQL conditional comment (/*! ... */ runs as SQL), a second statement.
export function scan(sql) {
	const s = String(sql);
	const toks = [];
	let i = 0;
	const n = s.length;
	let semi = false;
	while (i < n) {
		const c = s[i];
		if (c === '/' && s[i + 1] === '*') {
			if (s[i + 2] === '!') return null;
			const e = s.indexOf('*/', i + 2);
			if (e < 0) return null;
			i = e + 2;
		} else if ((c === '-' && s[i + 1] === '-' && /\s/.test(s[i + 2] || ' ')) || c === '#') {
			const e = s.indexOf('\n', i);
			if (e < 0) { i = n; } else { i = e + 1; }
		} else if (c === "'" || c === '"') {
			let j = i + 1;
			for (;;) {
				if (j >= n) return null;
				if (s[j] === '\\') { j += 2; continue; }
				if (s[j] === c) { if (s[j + 1] === c) { j += 2; continue; } break; }
				j++;
			}
			if (semi) return null;
			toks.push({ t: 'str' });
			i = j + 1;
		} else if (c === '`') {
			let j = i + 1;
			let name = '';
			for (;;) {
				if (j >= n) return null;
				if (s[j] === '`') { if (s[j + 1] === '`') { name += '`'; j += 2; continue; } break; }
				name += s[j++];
			}
			if (semi) return null;
			toks.push({ t: 'id', v: name.toLowerCase() });
			i = j + 1;
		} else if (c === ';') {
			semi = true;
			i++;
		} else if (/[A-Za-z0-9_$]/.test(c)) {
			let j = i;
			while (j < n && /[A-Za-z0-9_$]/.test(s[j])) j++;
			if (semi) return null;
			toks.push({ t: 'w', v: s.slice(i, j).toLowerCase() });
			i = j;
		} else if (/\s/.test(c)) {
			i++;
		} else {
			if (semi) return null;
			toks.push({ t: 'p', v: c });
			i++;
		}
	}
	return toks;
}

// ---- O3: the one options write that needs no bump ----------------------------------------------------------------------------
// The drop-in keeps transients as option rows (php/object-cache-js.php skyphusion_transient_put and _delete) and writes them on most
// requests. A bump for each would keep the options group hot all day. So a write of ONLY transient rows skips the bump, and only
// for the exact statements the drop-in sends (wpdb::replace and a prepared DELETE), each name a _transient_ or _site_transient_
// name. This reader is separate from scan() on purpose: scan() drops every string, this one needs the first one. It FAILS CLOSED:
// the lexer knows only words, plain identifiers, single-quoted strings with no backslash in them, ( ) , and the one optimizer hint
// that php/hyperdrive-sql-mode.php adds. Anything else (a number or hex literal, X'..', a charset introducer, a double-quoted name,
// =, ;, a comment, a backslash) is a null, and a null is a bump. The token symbols are then matched whole against two shapes.
const NAME_OK = /^(?:_transient_|_site_transient_)[^\\']*$/;
const HINT_OK = /^\/\*\+ SET_VAR\(sql_mode='[A-Za-z_,]*'\) \*\/$/;
const REPLACE_SHAPE = /^replace (?:HINT )?into TBL \( option_name , option_value , autoload \) values \( S , S , S \)$/;
const DELETE_SHAPE = /^delete (?:HINT )?from TBL where option_name in \( S(?: , S)* \)$/;
function lexExact(sql, optionsTable) {
	const s = String(sql);
	const n = s.length;
	const toks = [];
	let i = 0;
	while (i < n) {
		const c = s[i];
		if (c === ' ' || c === '\t' || c === '\n' || c === '\r') { i++; continue; }
		if (c === '/') {
			const e = s.indexOf('*/', i + 2);
			if (s[i + 1] !== '*' || s[i + 2] !== '+' || e < 0 || !HINT_OK.test(s.slice(i, e + 2))) return null;
			toks.push({ k: 'HINT' });
			i = e + 2;
		} else if (c === "'") {
			let j = i + 1;
			for (;;) {
				if (j >= n || s[j] === '\\') return null;
				if (s[j] === "'") { if (s[j + 1] === "'") { j += 2; continue; } break; }
				j++;
			}
			toks.push({ k: 'S', s: s.slice(i + 1, j) });
			i = j + 1;
		} else if (c === '`') {
			const e = s.indexOf('`', i + 1);
			if (e < 0 || !/^[A-Za-z0-9_$]+$/.test(s.slice(i + 1, e))) return null;
			const v = s.slice(i + 1, e).toLowerCase();
			toks.push({ k: optionsTable.test(v) ? 'TBL' : v });
			i = e + 1;
		} else if (/[A-Za-z_]/.test(c)) {
			let j = i + 1;
			while (j < n && /[A-Za-z0-9_$]/.test(s[j])) j++;
			const v = s.slice(i, j).toLowerCase();
			toks.push({ k: optionsTable.test(v) ? 'TBL' : v });
			i = j;
		} else if (c === '(' || c === ')' || c === ',') {
			toks.push({ k: c });
			i++;
		} else {
			return null;
		}
	}
	return toks;
}
// True ONLY for a one-row REPLACE (the name in the first value position, autoload off) or a DELETE ... WHERE option_name IN (...) on
// the options table, every name a transient name.
export function transientWrite(sql, prefix) {
	const lp = String(prefix).toLowerCase().replace(/[^a-z0-9_]/g, '');
	const toks = lexExact(sql, new RegExp(`^${lp}(\\d+_)?options$`));
	if (toks === null) return false;
	const syms = toks.map((t) => t.k).join(' ');
	const strs = toks.filter((t) => t.k === 'S').map((t) => t.s);
	if (REPLACE_SHAPE.test(syms)) return NAME_OK.test(strs[0]) && strs[2] === 'off';
	if (DELETE_SHAPE.test(syms)) return strs.every((x) => NAME_OK.test(x));
	return false;
}

const NO_BUMP_FIRST = new Set(['set', 'use', 'start', 'begin', 'commit', 'rollback', 'savepoint', 'release']);
const READ_FIRST = new Set(['select', 'show', 'describe', 'desc', 'explain']);
const MAY_NAME_TABLES = new Set(['insert', 'replace', 'update', 'delete', 'with', 'select']);

// -> { kind: 'read' | 'none' | 'write', groups: Set<string>, txn: null | 'begin' | 'commit' | 'rollback' }
// A write names the groups whose tables its text mentions anywhere; `groups` holds every group for anything it cannot
// place (unreadable, DDL, CALL, LOAD, an unknown first word).
// recog is a test seam: the recognizer of the one write that needs no options bump (the mutants of seqlock.test.mjs pass their own).
export function classify(sql, prefix, recog = transientWrite) {
	const ALL = () => new Set(SEQ_GROUPS.map((g) => g.grp));
	const toks = scan(sql);
	if (toks === null || !toks.length) return { kind: 'write', groups: ALL(), txn: null };
	const first = toks[0].t === 'w' ? toks[0].v : toks[0].t === 'p' && toks[0].v === '(' ? 'select' : null;
	if (first === null) return { kind: 'write', groups: ALL(), txn: null };
	let txn = null;
	if (first === 'start' && toks[1] && toks[1].v === 'transaction') txn = 'begin';
	else if (first === 'begin') txn = 'begin';
	else if (first === 'commit') txn = 'commit';
	else if (first === 'rollback' && !(toks[1] && toks[1].v === 'to')) txn = 'rollback';
	if (NO_BUMP_FIRST.has(first)) return { kind: 'none', groups: new Set(), txn };
	const lp = String(prefix).toLowerCase();
	const re = new RegExp(`^${lp.replace(/[^a-z0-9_]/g, '')}(\\d+_)?(${SEQ_GROUPS.map((g) => g.table).join('|')})$`);
	const found = new Set();
	for (const t of toks) {
		if ((t.t === 'w' || t.t === 'id') && t.v) {
			const m = re.exec(t.v);
			if (m) found.add(SEQ_GROUPS.find((g) => g.table === m[2]).grp);
		}
	}
	const hasInto = toks.some((t) => t.t === 'w' && (t.v === 'into'));
	if (READ_FIRST.has(first) && !hasInto) return { kind: 'read', groups: new Set(), txn };
	if (!MAY_NAME_TABLES.has(first) && !READ_FIRST.has(first)) return { kind: 'write', groups: ALL(), txn };
	// insert, replace, update, delete, with, select ... into: the groups the text names, none when it names none
	// O3: a statement that names the options table and nothing else is no bump ONLY when it is exactly a transient write.
	if ((first === 'replace' || first === 'delete') && found.size === 1 && found.has('options') && recog(sql, prefix)) found.delete('options');
	return { kind: 'write', groups: found, txn };
}

// ---- the handler wrapper -----------------------------------------------------------------------------------------
const reasonOf = (r) => `${(r && r.errno) || ''} ${(r && r.error) || 'no reply'}`.trim();

// handler: { query(env, m), end(), reset(), oneShot?(env, sql), ... } -> the same shape, with the signal around every write.
// Off (env.OBJECT_CACHE_SEQLOCK !== 'on') every call goes straight through.
export function withSeqlock(handler, { now = Date.now, log = (o) => console.log(JSON.stringify(o)), tablePrefix } = {}) {
	if (!handler) return handler;
	let st = fresh();
	let absentUntil = 0;
	function fresh() { return { env: null, inRun: false, inTx: false, leased: new Map(), txDirty: new Set(), wrote: new Set(), endP: null }; }
	let replicaLogged = false;
	const on = (env) => {
		if (seqlockOn(env)) return true;
		if (Boolean(env) && env.OBJECT_CACHE_SEQLOCK === 'on' && replicaLogin(env) && !replicaLogged) {
			replicaLogged = true; // names only, once per isolate (O8)
			log({ '@event': 'ocv-replica-refused', m: 'ocv-replica-refused', reason: 'the database login reads from a replica: OBJECT_CACHE_SEQLOCK is off for this site' });
		}
		return false;
	};
	const prefixOf = (env) => (typeof tablePrefix === 'function' ? tablePrefix(env) : 'wp_');
	const absent = () => absentUntil > now();
	const q = (env, sql) => handler.query(env, { mysql: sql });

	// One bump. A missing table is not an error: no table means readers read per request (versions-guard), so a write needs no
	// bump, and the verdict is kept for a minute so a site without the table pays no failed statement per write.
	async function bump(env, sql) {
		if (absent()) return { ok: true, absent: true };
		const r = await q(env, sql);
		if (!r.ok && Number(r.errno) === NO_TABLE_ERRNO) {
			absentUntil = now() + ABSENT_TTL_MS;
			return { ok: true, absent: true };
		}
		return r;
	}
	// A lease older than this is treated as ended: another writer may have started a new generation of n by now, and an
	// after-bump from this one must not count itself out of it. (The DB clock decides hot; this clock only has to be within the margin.)
	const leaseLive = (env, t) => now() - t < leaseMs(env) - LEASE_MARGIN_MS / 2;
	async function lease(env, groups) {
		const ms = leaseMs(env);
		const t = now();
		for (const g of [...groups]) if (st.leased.has(g) && !leaseLive(env, st.leased.get(g))) st.leased.delete(g); // expired: join again as a new writer
		const need = new Set([...groups].filter((g) => !st.leased.has(g)));
		const renew = new Set([...groups].filter((g) => st.leased.has(g) && t - st.leased.get(g) > ms / 2));
		if (need.size) {
			const r = await bump(env, beforeSql(prefixOf(env), need, ms));
			if (!r.ok) return r;
			if (!r.absent) for (const g of need) st.leased.set(g, t);
		}
		if (renew.size) {
			const r = await bump(env, renewSql(prefixOf(env), renew, ms));
			if (!r.ok) return r;
			for (const g of renew) st.leased.set(g, t);
		}
		return { ok: true };
	}
	// A bump that is retried once, on its own; a bump that is lost is logged (the lease and the 10 s key bound cover it).
	async function bumpTwice(env, sql) {
		let r = await bump(env, sql);
		if (!r.ok) r = await bump(env, sql);
		if (!r.ok) log({ '@event': 'ocv-bump-lost', m: 'ocv-bump-lost', error: reasonOf(r).slice(0, 160) });
	}
	// The end of a run. It acts on the state it is GIVEN (s), never on `st`: end() is called twice per request (index.js
	// waitUntil, then withDbRun) and a reset() for the next run can come while this one is still awaiting (F4 of the #2159 review).
	async function release(s, env) {
		// F5: a transaction still open at the end of the run is rolled back by the close. Say so first, on this connection, so
		// the bump below is outside it (a bump inside it would be rolled back too), then move the version for what it wrote.
		if (s.inTx) {
			try { await handler.query(env, { mysql: 'ROLLBACK' }); } catch { /* the connection is gone: the transaction went with it */ }
			s.inTx = false;
		}
		if (s.txDirty.size) {
			const g = new Set(s.txDirty);
			s.txDirty.clear();
			await bumpTwice(env, inTxSql(prefixOf(env), g));
		}
		if (!s.leased.size) return;
		const live = new Set();
		const late = new Set();
		for (const [g, t] of s.leased) (leaseLive(env, t) ? live : late).add(g);
		s.leased = new Map();
		if (live.size) await bumpTwice(env, afterSql(prefixOf(env), live));
		if (late.size) await bumpTwice(env, inTxSql(prefixOf(env), late)); // lease ended: only the version moves (a newer writer owns n and hot_until)
	}
	const refused = (r) => ({ ok: false, error: `cache version bump failed, write refused: ${reasonOf(r)}`.slice(0, 300), errno: 2000 });

	const wrapped = {
		...handler,
		reset() {
			st = fresh();
			st.inRun = true;
			return handler.reset();
		},
		// Single flight per run (F4 of the #2159 review). index.js calls end() twice for one request: in ctx.waitUntil (not awaited),
		// then withDbRun awaits it again. The second call gets the FIRST call's promise, so the inner end() runs once, after the
		// bumps, and never closes the connection under a bump or under the next run. Off, the call goes straight to the inner end().
		async end() {
			const s = st;
			if (s.endP) return s.endP;
			if (!(s.env && on(s.env))) {
				s.inRun = false;
				return handler.end();
			}
			s.endP = (async () => {
				try {
					await release(s, s.env);
				} catch (e) {
					log({ '@event': 'ocv-bump-lost', m: 'ocv-bump-lost', error: String((e && e.message) || e).slice(0, 160) });
				}
				s.inRun = false;
				return handler.end();
			})();
			return s.endP;
		},
		// O4 of TM-BQ1211-ERNST: this run saw a failed statement and set an options key. Nothing of its options reaches the shared
		// store (object-cache.mjs ocReqSettle), and the version moves once at the end of the run, outside any lease, so every key
		// that run could have touched is left behind. No-op when the flag is off. Returns whether it was taken.
		poison(group) {
			if (!(st.env && on(st.env)) || !SEQ_GROUPS.some((g) => g.grp === group)) return false;
			st.txDirty.add(group);
			return true;
		},
		// True when this run has written the group. The object cache stores nothing more under it in this run (F5: the writer's
		// own re-read of an uncommitted row must not reach L1 or L2). False when the flag is off (st.wrote is only filled when on).
		wrote(group) { return st.wrote.has(group); },
		// /_ocversions install or remove: the "no table" verdict is wrong from now on in this isolate (F6).
		forgetAbsent() { absentUntil = 0; },
		async query(env, m) {
			if (!on(env) || m.mysql === undefined) return handler.query(env, m);
			st.env = env;
			const c = classify(m.mysql, prefixOf(env));
			if (c.txn === 'begin') {
				const r = await handler.query(env, m);
				if (r.ok) st.inTx = true;
				return r;
			}
			if (c.txn === 'rollback') {
				const r = await handler.query(env, m);
				st.inTx = false;
				// F5: the rows are gone but the writer's own re-read may sit in the cache under the live key: move the version.
				if (st.txDirty.size) {
					const g = new Set(st.txDirty);
					st.txDirty.clear();
					await bumpTwice(env, inTxSql(prefixOf(env), g));
				}
				return r;
			}
			if (c.txn === 'commit') {
				if (st.inTx && st.txDirty.size) {
					const b = await bump(env, inTxSql(prefixOf(env), st.txDirty));
					if (!b.ok) return refused(b); // the transaction stays open and ends with the run: nothing is published
					st.txDirty.clear();
				}
				const r = await handler.query(env, m);
				st.inTx = false;
				return r;
			}
			if (c.kind !== 'write' || !c.groups.size) return handler.query(env, m);
			if (st.inTx) {
				for (const g of c.groups) st.wrote.add(g);
				const r = await handler.query(env, m);
				if (r.ok) for (const g of c.groups) st.txDirty.add(g);
				return r;
			}
			const l = await lease(env, c.groups);
			if (!l.ok) return refused(l);
			for (const g of c.groups) st.wrote.add(g);
			const r = await handler.query(env, m);
			if (!st.inRun) await release(st, env); // a statement outside a run (no reset() before it) is its own run
			return r;
		},
		_state: () => ({ leased: [...st.leased.keys()], inTx: st.inTx, txDirty: [...st.txDirty], wrote: [...st.wrote], inRun: st.inRun, absent: absent() }),
	};
	// The cron idle read and the media sweep: their own connection. A write there takes its own lease and releases it.
	// Only when the handler has oneShot (index.js tests for the function).
	if (typeof handler.oneShot === "function") {
		wrapped.oneShot = async function oneShot(env, sql) {
			if (!on(env)) return handler.oneShot(env, sql);
			const c = classify(sql, prefixOf(env));
			if (c.kind !== 'write' || !c.groups.size || absent()) return handler.oneShot(env, sql);
			const g = c.groups;
			const b = await handler.oneShot(env, beforeSql(prefixOf(env), g, leaseMs(env)));
			if (!b.ok && Number(b.errno) !== NO_TABLE_ERRNO) return refused(b);
			const r = await handler.oneShot(env, sql);
			const a = await handler.oneShot(env, afterSql(prefixOf(env), g));
			if (!a.ok && Number(a.errno) !== NO_TABLE_ERRNO) log({ '@event': 'ocv-bump-lost', m: 'ocv-bump-lost', groups: [...g], error: reasonOf(a).slice(0, 160) });
			return r;
		};
	}
	return wrapped;
}

// ---- the schema, for /_ocversions when the flag is on ------------------------------------------------------------------
const cell = (v) => (v && typeof v === 'object' && typeof v.$b === 'string' ? new TextDecoder().decode(Uint8Array.from(atob(v.$b), (c) => c.charCodeAt(0))) : v);

export async function status(qq, prefix) {
	if (!validPrefix(prefix)) return { ok: false, error: 'bad table prefix' };
	const t = await qq(`SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = '${seqTable(prefix)}'`);
	if (!t.ok) return { ok: false, error: reasonOf(t) };
	const table = Number(cell(t.rows[0][0])) > 0;
	let versions = null;
	if (table) {
		const v = await qq(`SELECT grp, v, n, (hot_until > ${NOW_MS}) FROM ${seqTable(prefix)}`);
		if (v.ok) versions = Object.fromEntries(v.rows.map(([k, n, w, h]) => [cell(k), { v: Number(cell(n)), writers: Number(cell(w)), hot: Number(cell(h)) === 1 }]));
	}
	return { ok: true, scheme: 'seqlock', table, versions, complete: table && versions !== null && SEQ_GROUPS.every((g) => versions[g.grp]) };
}
export async function remove(qq, prefix) {
	if (!validPrefix(prefix)) return { ok: false, errors: ['bad table prefix'] };
	const r = await qq(`DROP TABLE IF EXISTS ${seqTable(prefix)}`);
	const s = await status(qq, prefix);
	return { ok: r.ok && s.ok && !s.table, errors: r.ok ? [] : [reasonOf(r)], after: s };
}
// A table made again starts above every number the old one held (R17): the rows start at the time in ms, and a row that is
// already there moves to max(v + 1, now).
// F6 of the #2159 review: an isolate that wrote while the table was missing keeps a "no table" verdict for ABSENT_TTL_MS and sends
// no bump. So the rows start HOT for that long plus one lease: every reader stays per request until every such verdict has run out.
export async function install(qq, prefix, nowMs = Date.now(), lease = leaseMs({})) {
	if (!validPrefix(prefix)) return { ok: false, error: 'bad table prefix' };
	const t = seqTable(prefix);
	const steps = [
		`CREATE TABLE IF NOT EXISTS ${t} (grp VARCHAR(32) NOT NULL PRIMARY KEY, v BIGINT UNSIGNED NOT NULL DEFAULT 0, n INT UNSIGNED NOT NULL DEFAULT 0, hot_until BIGINT UNSIGNED NOT NULL DEFAULT 0) ENGINE=InnoDB`,
		// O6 of TM-BQ1211-ERNST (B8a of #2159): a row that is already there keeps its n. n counts the writers in flight and is not
		// the installer's to reset: "n = 0" under a writer in flight made that writer's after-bump end the hot time of every other
		// writer. The hot time can only grow here (GREATEST), so adding the options row to a table that has the two old rows moves
		// their versions and never shortens a lease. A stale n from a dead writer heals by itself: the next before-bump after the
		// lease sets n = 1.
		`INSERT INTO ${t} (grp, v, n, hot_until) VALUES ${SEQ_GROUPS.map(({ grp }) => `('${grp}', ${Math.trunc(nowMs)}, 0, ${NOW_MS} + ${Math.trunc(ABSENT_TTL_MS + lease)})`).join(', ')} ON DUPLICATE KEY UPDATE v = GREATEST(v + 1, VALUES(v)), hot_until = GREATEST(hot_until, VALUES(hot_until))`,
	];
	for (const s of steps) {
		const r = await qq(s);
		if (!r.ok) return { ok: false, error: `${s.slice(0, 40)}: ${reasonOf(r)}` };
	}
	const s = await status(qq, prefix);
	return { ok: s.ok && s.complete, status: s };
}
export async function bumpAll(qq, prefix) {
	if (!validPrefix(prefix)) return { ok: false, error: 'bad table prefix' };
	const r = await qq(bumpAllSql(prefix));
	return { ok: r.ok, error: r.ok ? undefined : reasonOf(r), affected: r.affected };
}
export const ops = { status, install, remove, 'bump-all': bumpAll };
