// Exact cross-isolate object-cache invalidation for approach A (#296 (2); from #341's slice 1).
//
// One small table per site, <prefix>skyph_cache_versions (grp, v), holds a version per cache
// group. Today one group: options. AFTER INSERT / UPDATE / DELETE triggers on <prefix>options bump
// it IN THE SAME STATEMENT as the write (one commit, so the version can never move before or after
// its data). They skip _transient_% and _site_transient_% rows: transients change on their own and
// get their own per-key scheme (#296 (2), the transient half). Measured on 11-12: 0 bumps per guest
// page view on the bench store. Ruled 2026-11-15: one group, triggers skip transients, NO global counter. The object cache (php/object-cache-js.php) reads the versions once per
// request and uses each version as its group's salt, so a bump changes every key of that group in
// every isolate's L1 and in L2 at once. Measured on Hyperdrive/Azure 2026-11-12 (#296): a trigger
// adds about 0 ms to a write; the standalone versions read is one round trip.
//
// They also skip wc_store_api_order_lock_% rows (#5067): WooCommerce 11.4 inserts and deletes one around a checkout, with
// $wpdb, never through the option API, so no cached copy can hold one.
//
// Upgrade and repair (#5067): the trigger names stay (an older Worker's remove() still removes everything). A set with an
// old body, a missing trigger or no version row is not complete. install() takes the version row away FIRST, re-makes the
// triggers, and adds the row LAST. With no row the drop-in keeps options per request, so no write in the gap can leave a
// stale copy, and a run that stops at any step is finished by the next one.
//
// Capability detection (the lead's ruling): a provider that cannot create triggers (PlanetScale /
// Vitess has none) gets a versions table with NO row, so the cache keeps its unversioned posture there. The
// appended-bump fallback for such providers is a later slice.
//
// Pure: every function takes q(sql) -> { ok, rows?, error?, errno? } (the dbHandler reply shape),
// so a test drives it with a fake.

export const GROUPS = [{ table: 'options', grp: 'options' }];
// The plain text a current options trigger body holds (backslashes taken off).
export const ORDER_LOCK_SKIP = 'wc_store_api_order_lock_';
const EVENTS = [['INSERT', 'ai', 'NEW'], ['UPDATE', 'au', 'NEW'], ['DELETE', 'ad', 'OLD']];

export function validPrefix(prefix) {
	return typeof prefix === 'string' && /^[A-Za-z0-9_]{1,20}$/.test(prefix);
}
export function versionsTable(prefix) { return `${prefix}skyph_cache_versions`; }
export function createTableSql(prefix) {
	return `CREATE TABLE IF NOT EXISTS ${versionsTable(prefix)} (grp VARCHAR(32) NOT NULL PRIMARY KEY, v BIGINT UNSIGNED NOT NULL DEFAULT 0) ENGINE=InnoDB`;
}
// A value inside a LIKE pattern: the backslash (the default escape) first, then % and _.
export function likeEscape(s) { return String(s).replace(/[\\%_]/g, (c) => '\\' + c); }
export function triggerNames(prefix) {
	return GROUPS.flatMap(({ table }) => EVENTS.map(([, ab]) => `${prefix}skyph_v_${table}_${ab}`));
}

// The CREATE TRIGGER statements. Each is ONE statement (Hyperdrive refuses multi-statement SQL).
export function triggerSql(prefix) {
	const vt = versionsTable(prefix);
	const out = [];
	for (const { table, grp } of GROUPS) {
		for (const [ev, ab, row] of EVENTS) {
			const bump = `UPDATE ${vt} SET v = v + 1 WHERE grp = '${grp}'`;
			const body = table === 'options'
				? `BEGIN IF ${row}.option_name NOT LIKE '\\_transient\\_%' AND ${row}.option_name NOT LIKE '\\_site\\_transient\\_%' AND ${row}.option_name NOT LIKE 'wc\\_store\\_api\\_order\\_lock\\_%' THEN ${bump}; END IF; END`
				: bump;
			out.push({ name: `${prefix}skyph_v_${table}_${ab}`, sql: `CREATE TRIGGER ${prefix}skyph_v_${table}_${ab} AFTER ${ev} ON ${prefix}${table} FOR EACH ROW ${body}` });
		}
	}
	return out;
}

// A cell as the dbHandler sends it: a string, or { $b: base64 } for a binary-charset column, which
// COUNT(*) and the BIGINT version are (mysql-lean-bridge.js). Measured live on pf1112-a 2026-11-12:
// without this the table count read as NaN and status said "no table" for a table that existed.
export function cell(v) {
	if (v && typeof v === 'object' && typeof v.$b === 'string') return new TextDecoder().decode(Uint8Array.from(atob(v.$b), (c) => c.charCodeAt(0)));
	return v;
}
const err = (r) => `${(r && r.errno) || ''} ${(r && r.error) || 'no reply'}`.trim();
// The statement gave up on a lock: the client's query timeout, or the server's lock wait (1205).
const busy = (r) => !!r && (r.errno === 1205 || /query timed out|lock wait timeout/i.test(String(r.error)));
// A server with no triggers cannot parse DROP TRIGGER (PlanetScale / Vitess answers 1105, pagefeather#1788).
const noSuchStatement = (r) => r.errno === 1105 || r.errno === 1064;
// The server's clock in microseconds, read by the INSERT itself (under 2^53). Two installs never give one number.
const SERVER_NOW = 'FLOOR(UNIX_TIMESTAMP(NOW(6)) * 1000000)';

// complete: the table, a row for each group, every trigger by name, and no options trigger with an old body. A body the
// server does not give (NULL or empty) is listed in bodyUnknown and does not make the set incomplete, so an install is not
// repeated on each update for a body nobody can read.
export async function status(q, prefix) {
	if (!validPrefix(prefix)) return { ok: false, error: 'bad table prefix' };
	const t = await q(`SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = '${versionsTable(prefix)}'`);
	const g = await q(`SELECT trigger_name, action_statement FROM information_schema.triggers WHERE trigger_schema = DATABASE() AND trigger_name LIKE '${likeEscape(prefix)}skyph\\_v\\_%'`);
	if (!t.ok || !g.ok) return { ok: false, error: err(t.ok ? g : t) };
	const table = Number(cell(t.rows[0][0])) > 0;
	let versions = null;
	let noRow = false;
	if (table) {
		const v = await q(`SELECT grp, v FROM ${versionsTable(prefix)}`);
		if (v.ok) { versions = Object.fromEntries(v.rows.map(([k, n]) => [cell(k), Number(cell(n))])); noRow = v.rows.length === 0; }
	}
	const triggers = g.rows.map((r) => cell(r[0])).sort();
	const expected = triggerNames(prefix);
	const stale = [];
	const bodyUnknown = [];
	for (const r of g.rows) {
		const name = cell(r[0]);
		if (!expected.includes(name)) continue;
		const body = cell(r[1]);
		if (typeof body !== 'string' || body === '') bodyUnknown.push(name);
		else if (!body.replaceAll('\\', '').includes(ORDER_LOCK_SKIP)) stale.push(name);
	}
	const rows = versions !== null && GROUPS.every(({ grp }) => Number.isFinite(versions[grp]));
	const complete = table && rows && stale.length === 0 && expected.every((n) => triggers.includes(n));
	const inert = table && noRow && triggers.length === 0; // the table alone: the same as no table, and safe
	return { ok: true, table, inert, triggers, versions, stale: stale.sort(), bodyUnknown: bodyUnknown.sort(), complete };
}

// Drops the triggers, then the table (#5067). The table goes ONLY when every drop passed, a new read shows no trigger,
// and no statement waits for one of the watched tables: a CREATE TRIGGER that its client gave up on still runs when the
// lock is free, and a trigger with no table makes every write fail (1146). Else the table stays with no row, which is
// safe: writes work and readers stay per request. A server or a user that cannot see triggers runs the drops and is told.
export async function remove(q, prefix) {
	if (!validPrefix(prefix)) return { ok: false, error: 'bad table prefix' };
	const before = await status(q, prefix);
	if (!before.ok) return { ok: false, errors: [`read before remove: ${before.error}`], after: before };
	if (!before.table && !before.triggers.length) return { ok: true, errors: [], after: before };
	const vt = versionsTable(prefix);
	const errors = [];
	let held = false;
	const run = async (sql, what) => {
		const r = await q(sql);
		if (!r.ok) { errors.push(`${what}: ${err(r)}`); held = held || busy(r); }
		return r;
	};
	if (before.table) { // the row first. If it stays, the triggers stay too: a row with a trigger missing gives stale entries.
		const r = await q(`DELETE FROM ${vt}`);
		if (!r.ok && r.errno !== 1146) {
			const reason = `${vt}: ${err(r)}`;
			return { ok: false, errors: [reason], reason, ...(busy(r) ? { busy: true } : {}), after: await status(q, prefix) };
		}
	}
	for (const n of triggerNames(prefix)) {
		const r = await q(`DROP TRIGGER IF EXISTS ${n}`);
		if (r.ok || (noSuchStatement(r) && !before.triggers.includes(n))) continue;
		errors.push(`${n}: ${err(r)}`);
		held = held || busy(r);
		break;
	}
	if (before.table && !errors.length) {
		for (const t of GROUPS.map((g) => g.table)) {
			// FOR UPDATE: a waiting CREATE TRIGGER also stands behind a writer, and a plain SELECT passes beside a writer.
			const r = await q(`SELECT 1 FROM ${prefix}${t} LIMIT 0 FOR UPDATE`);
			if (r.ok || r.errno === 1146) continue;
			errors.push(`${prefix}${t} is held: ${err(r)}`);
			held = held || busy(r);
			break;
		}
	}
	if (!errors.length) {
		const s = await status(q, prefix);
		if (!s.ok) errors.push(`read before the table drop: ${s.error}`);
		else if (s.triggers.length) errors.push(`triggers are still there: ${s.triggers.join(', ')}`);
		else if (before.table) await run(`DROP TABLE IF EXISTS ${vt}`, vt);
	}
	let after = await status(q, prefix);
	if (after.ok && !after.table && after.triggers.length) { // made between the read and the drop, or left by an older release
		if (!errors.length) errors.push(`triggers were made while ${vt} was removed: ${after.triggers.join(', ')}`);
		await run(createTableSql(prefix), vt);
		after = await status(q, prefix);
	}
	if (after.ok && after.table) { // last: an install beside this one may have added the row, or made the table again
		if (!errors.length) errors.push(`${vt} is there after the remove: an install ran beside it; run remove again`);
		await run(`DELETE FROM ${vt}`, vt);
	}
	const ok = errors.length === 0 && after.ok && !after.table && after.triggers.length === 0;
	return { ok, errors, ...(errors.length ? { reason: errors.join('; ') } : {}), ...(held ? { busy: true } : {}), after };
}

// Install: the table, then every trigger, then its rows. A complete set is left as it is. If a step fails, the site stays
// unversioned (versioned: false, reason). The order is the safety rule (#5067): rows away, triggers re-made, rows LAST.
// See the head of this file. A row starts at the server's time in microseconds, taken by the INSERT, and above the old
// version: a number a cache entry was salted with is then not read as current again.
export async function install(q, prefix) {
	if (!validPrefix(prefix)) return { ok: false, error: 'bad table prefix' };
	const before = await status(q, prefix);
	if (!before.ok) return before;
	if (before.complete) return { ok: true, versioned: true, status: before };
	const vt = versionsTable(prefix);
	// A failed install NEVER drops the table (#5067): a trigger may be left, or be made later by a statement that the
	// client gave up on, and a trigger with no table makes every write fail. With no row the table is safe. So: the table
	// is there (a remove beside this run may have dropped it), and the row is taken away, last.
	const refused = async (what, r) => {
		await q(createTableSql(prefix));
		const gone = await q(`DELETE FROM ${vt}`);
		const safe = gone.ok || gone.errno === 1146;
		return { ok: safe, versioned: false, reason: `${what}: ${err(r)}${safe ? '' : `; the version row could not be removed: ${err(gone)}`}`, ...(busy(r) ? { busy: true } : {}) };
	};
	for (const s of [createTableSql(prefix), `DELETE FROM ${vt}`]) {
		const r = await q(s);
		if (!r.ok) return refused('the versions table', r);
	}
	for (const t of triggerSql(prefix)) {
		const d = await q(`DROP TRIGGER IF EXISTS ${t.name}`);
		if (!d.ok) return refused(`the old trigger ${t.name}`, d); // the first failure ends it: each one waits for the same lock
		const r = await q(t.sql);
		if (!r.ok) return refused(`the trigger ${t.name}`, r);
	}
	for (const { grp } of GROUPS) {
		const above = (before.versions?.[grp] ?? 0) + 1;
		const r = await q(`INSERT INTO ${vt} (grp, v) VALUES ('${grp}', GREATEST(${SERVER_NOW}, ${above})) ON DUPLICATE KEY UPDATE v = GREATEST(v + 1, ${SERVER_NOW})`);
		if (!r.ok) return refused('the version row', r);
	}
	const s = await status(q, prefix);
	// A run beside this one took a trigger or the table away: take the row away again.
	if (s.ok && !s.complete) return refused('the set is not complete after the install', { error: s.table ? 'a trigger or the row is missing' : 'the table is gone' });
	return { ok: s.ok && s.complete, versioned: s.ok && s.complete, status: s };
}
