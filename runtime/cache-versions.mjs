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
// Vitess has none) gets NO versions table, so the cache keeps its unversioned posture there. The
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
	if (table) {
		const v = await q(`SELECT grp, v FROM ${versionsTable(prefix)}`);
		if (v.ok) versions = Object.fromEntries(v.rows.map(([k, n]) => [cell(k), Number(cell(n))]));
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
	return { ok: true, table, triggers, versions, stale: stale.sort(), bodyUnknown: bodyUnknown.sort(), complete };
}

// Drops only what exists. A backend with no triggers (PlanetScale / Vitess cannot even PARSE DROP TRIGGER,
// error 1105, even with IF EXISTS) and no table runs nothing at all. A failure to drop a trigger that
// exists stays a failure (the read-back then still lists it).
export async function remove(q, prefix) {
	if (!validPrefix(prefix)) return { ok: false, error: 'bad table prefix' };
	const errors = [];
	const before = await status(q, prefix);
	if (!before.ok) return { ok: false, errors: [`read before remove: ${before.error}`], after: before };
	const expected = new Set(triggerNames(prefix));
	// #5067: the version rows go first, so no write can be missed by a reader while the triggers go. A failure here is
	// covered by the DROP TABLE below.
	if (before.table) await q(`DELETE FROM ${versionsTable(prefix)}`);
	for (const n of before.triggers) {
		if (!expected.has(n)) continue;
		const r = await q(`DROP TRIGGER IF EXISTS ${n}`); if (!r.ok) errors.push(`${n}: ${err(r)}`);
	}
	if (before.table) {
		const r = await q(`DROP TABLE IF EXISTS ${versionsTable(prefix)}`);
		if (!r.ok) errors.push(`${versionsTable(prefix)}: ${err(r)}`);
	}
	const s = before.table || before.triggers.length ? await status(q, prefix) : before;
	return { ok: errors.length === 0 && s.ok && !s.table && s.triggers.length === 0, errors, after: s };
}

// Install, all or nothing: the table, then every trigger, then its rows. A complete set is left as it is. If ANY step
// fails, everything is removed again and the site stays unversioned (versioned: false, reason).
// The order is the safety rule (#5067): rows away, triggers re-made, rows LAST. See the head of this file.
// The rows start at the install time in ms (now), not at 0, and above the old version: a number a cache entry was salted
// with is then never read as current again. An INSERT that meets a row (two installs at once) still moves it forward.
export async function install(q, prefix, now = Date.now()) {
	if (!validPrefix(prefix)) return { ok: false, error: 'bad table prefix' };
	const before = await status(q, prefix);
	if (!before.ok) return before;
	if (before.complete) return { ok: true, versioned: true, status: before };
	const vt = versionsTable(prefix);
	const refused = async (what, r) => {
		const back = await remove(q, prefix);
		return { ok: true, versioned: false, reason: `${what}: ${err(r)}`, removed: back.ok };
	};
	for (const s of [
		`CREATE TABLE IF NOT EXISTS ${vt} (grp VARCHAR(32) NOT NULL PRIMARY KEY, v BIGINT UNSIGNED NOT NULL DEFAULT 0) ENGINE=InnoDB`,
		`DELETE FROM ${vt}`,
	]) {
		const r = await q(s);
		if (!r.ok) return refused('the versions table', r);
	}
	for (const t of triggerSql(prefix)) {
		await q(`DROP TRIGGER IF EXISTS ${t.name}`);
		const r = await q(t.sql);
		if (!r.ok) return refused(`the trigger ${t.name}`, r);
	}
	for (const { grp } of GROUPS) {
		const n = Math.max(Math.trunc(now), (before.versions?.[grp] ?? 0) + 1);
		const r = await q(`INSERT INTO ${vt} (grp, v) VALUES ('${grp}', ${n}) ON DUPLICATE KEY UPDATE v = GREATEST(v + 1, ${n})`);
		if (!r.ok) return refused('the version row', r);
	}
	const s = await status(q, prefix);
	return { ok: s.ok && s.complete, versioned: s.ok && s.complete, status: s };
}
