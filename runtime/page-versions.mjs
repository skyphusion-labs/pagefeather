// Exact invalidation for the #63 page cache on approach A (#296 step 1). PAGE_CACHE_VERSIONS=on.
//
// #63 keeps a guest page at the edge for PAGE_CACHE_TTL plus stale-while-revalidate, and purges on
// some content hooks (rate-limited). It does not purge when a checkout changes a product, so a
// cached shop or product page can show old stock or price. Here, one counter `pages` in
// <prefix>skyph_page_version is bumped by AFTER triggers IN THE SAME STATEMENT as each write that
// can change a guest page (one commit: the counter never moves before or after its data). The
// gateway reads it once per cacheable request and SETS it on the URL it sends to the cached Pages
// entrypoint (PCV_PARAM), so the cache key moves at every write, in every isolate and colo at once.
// Pages strips the param before WordPress sees it. A failed read is served uncached: exactness
// never falls back to a TTL.
//
// Upgrade (#5067): install() takes the counter row away first and adds it last, as cache-versions.mjs does. No row is a
// failed read, so pages are served uncached while the triggers are re-made.
//
// What does not bump (no trigger, or a skip): transients, cron and WooCommerce order locks in options; orders, revisions,
// scheduled actions, auto-drafts in posts; edit locks and order meta in postmeta; order notes in
// comments; HPOS order tables, sessions and Action Scheduler tables (no trigger at all).
// A stock change (postmeta _stock on a product) bumps, as it must.
//
// Pure: q(sql) -> { ok, rows?, error?, errno? } (the dbHandler reply shape), so tests drive it with
// a fake. Each SQL is ONE statement: Hyperdrive refuses multi-statement queries (errno 1002, #296).

export const PCV_PARAM = '__pcv';
// The plain text a current options trigger body holds (#5067).
const ORDER_LOCK_SKIP = 'wc_store_api_order_lock_';
export const ORDER_TYPES = ['shop_order', 'shop_order_placehold', 'shop_order_refund', 'shop_subscription'];
const POST_SKIP = [...ORDER_TYPES, 'scheduled-action', 'revision', 'customize_changeset', 'oembed_cache'];
const COMMENT_SKIP = ['order_note', 'action_log', 'webhook_delivery'];
const TABLES = ['options', 'posts', 'postmeta', 'comments', 'terms', 'term_taxonomy', 'term_relationships'];
const EVENTS = [['INSERT', 'ai', 'NEW'], ['UPDATE', 'au', 'NEW'], ['DELETE', 'ad', 'OLD']];
const list = (a) => a.map((s) => `'${s}'`).join(', ');

export function validPrefix(prefix) {
	return typeof prefix === 'string' && /^[A-Za-z0-9_]{1,20}$/.test(prefix);
}
export function versionTable(prefix) { return `${prefix}skyph_page_version`; }
export function createTableSql(prefix) {
	return `CREATE TABLE IF NOT EXISTS ${versionTable(prefix)} (grp VARCHAR(32) NOT NULL PRIMARY KEY, v BIGINT UNSIGNED NOT NULL DEFAULT 0) ENGINE=InnoDB`;
}
// A value inside a LIKE pattern: the backslash (the default escape) first, then % and _.
export function likeEscape(s) { return String(s).replace(/[\\%_]/g, (c) => '\\' + c); }
export function triggerNames(prefix) {
	return TABLES.flatMap((t) => EVENTS.map(([, ab]) => `${prefix}skyph_pv_${t}_${ab}`));
}

// The condition under which a row's write can change a guest page; null means always.
function condition(prefix, table, row) {
	switch (table) {
		case 'options':
			return `${row}.option_name NOT LIKE '\\_transient\\_%' AND ${row}.option_name NOT LIKE '\\_site\\_transient\\_%' AND ${row}.option_name <> 'cron' AND ${row}.option_name NOT LIKE 'wc\\_store\\_api\\_order\\_lock\\_%'`;
		case 'posts':
			return `${row}.post_type NOT IN (${list(POST_SKIP)}) AND ${row}.post_status <> 'auto-draft'`;
		case 'postmeta':
			// The parent post's type, by primary key. A meta row of a deleted post reads NULL, which
			// COALESCE turns into a bump (safe side).
			return `${row}.meta_key NOT IN ('_edit_lock', '_edit_last') AND COALESCE((SELECT post_type FROM ${prefix}posts WHERE ID = ${row}.post_id), '') NOT IN (${list(ORDER_TYPES)})`;
		case 'comments':
			return `${row}.comment_type NOT IN (${list(COMMENT_SKIP)})`;
		default:
			return null;
	}
}

export function triggerSql(prefix) {
	const bump = `UPDATE ${versionTable(prefix)} SET v = v + 1 WHERE grp = 'pages'`;
	return TABLES.flatMap((table) => EVENTS.map(([ev, ab, row]) => {
		const c = condition(prefix, table, row);
		const body = c ? `BEGIN IF ${c} THEN ${bump}; END IF; END` : bump;
		const name = `${prefix}skyph_pv_${table}_${ab}`;
		return { name, sql: `CREATE TRIGGER ${name} AFTER ${ev} ON ${prefix}${table} FOR EACH ROW ${body}` };
	}));
}

// A cell as the dbHandler sends it: a string, or { $b: base64 } for a binary-charset column, which
// COUNT(*) and a BIGINT are (mysql-lean-bridge.js; found live on #341, 2026-11-12).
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

// The counter, as a string of digits. No table, no row or anything else is a failure: a missing
// counter must never read as version 0, or two states of the site would share one key.
export async function readPageVersion(q, prefix) {
	if (!validPrefix(prefix)) return { ok: false, error: 'bad table prefix' };
	const r = await q(`SELECT v FROM ${versionTable(prefix)} WHERE grp = 'pages'`);
	if (!r || !r.ok) return { ok: false, error: err(r) };
	const v = r.rows && r.rows[0] ? String(cell(r.rows[0][0])) : '';
	return /^[0-9]{1,20}$/.test(v) ? { ok: true, v } : { ok: false, error: 'no pages row' };
}

// complete: the table and its row, every trigger by name, and no options trigger with an old body. A body the server does
// not give is listed in bodyUnknown and does not make the set incomplete.
export async function status(q, prefix) {
	if (!validPrefix(prefix)) return { ok: false, error: 'bad table prefix' };
	const t = await q(`SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = '${versionTable(prefix)}'`);
	const g = await q(`SELECT trigger_name, action_statement FROM information_schema.triggers WHERE trigger_schema = DATABASE() AND trigger_name LIKE '${likeEscape(prefix)}skyph\\_pv\\_%'`);
	if (!t.ok || !g.ok) return { ok: false, error: err(t.ok ? g : t) };
	const table = Number(cell(t.rows[0][0])) > 0;
	const r = table ? await readPageVersion(q, prefix) : { ok: false };
	const triggers = g.rows.map((x) => cell(x[0])).sort();
	const expected = triggerNames(prefix);
	const stale = [];
	const bodyUnknown = [];
	for (const x of g.rows) {
		const name = cell(x[0]);
		if (!name.startsWith(`${prefix}skyph_pv_options_`) || !expected.includes(name)) continue;
		const body = cell(x[1]);
		if (typeof body !== 'string' || body === '') bodyUnknown.push(name);
		else if (!body.replaceAll('\\', '').includes(ORDER_LOCK_SKIP)) stale.push(name);
	}
	const complete = table && r.ok && stale.length === 0 && expected.every((n) => triggers.includes(n));
	const inert = table && r.error === 'no pages row' && triggers.length === 0; // the table alone: the same as no table, and safe
	return { ok: true, table, inert, triggers, version: r.ok ? Number(r.v) : null, stale: stale.sort(), bodyUnknown: bodyUnknown.sort(), complete };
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
	const vt = versionTable(prefix);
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
		for (const t of TABLES) {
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

// Install: the table, then every trigger, then the row (#5067: row away first, row LAST). A complete set is left as it
// is. If a step fails, the site stays unversioned (versioned: false, reason). The row starts at the server's time in
// microseconds, taken by the INSERT, and above the old value, to avoid reusing a low version after a database load.
export async function install(q, prefix) {
	if (!validPrefix(prefix)) return { ok: false, error: 'bad table prefix' };
	const before = await status(q, prefix);
	if (!before.ok) return before;
	if (before.complete) return { ok: true, versioned: true, status: before };
	const vt = versionTable(prefix);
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
		if (!r.ok) return refused('the version table', r);
	}
	for (const t of triggerSql(prefix)) {
		const d = await q(`DROP TRIGGER IF EXISTS ${t.name}`);
		if (!d.ok) return refused(`the old trigger ${t.name}`, d); // the first failure ends it: each one waits for the same lock
		const r = await q(t.sql);
		if (!r.ok) return refused(`the trigger ${t.name}`, r);
	}
	const above = (before.version ?? 0) + 1;
	const row = await q(`INSERT INTO ${vt} (grp, v) VALUES ('pages', GREATEST(${SERVER_NOW}, ${above})) ON DUPLICATE KEY UPDATE v = GREATEST(v + 1, ${SERVER_NOW})`);
	if (!row.ok) return refused('the version row', row);
	const s = await status(q, prefix);
	// A run beside this one took a trigger or the table away: take the row away again.
	if (s.ok && !s.complete) return refused('the set is not complete after the install', { error: s.table ? 'a trigger or the row is missing' : 'the table is gone' });
	return { ok: s.ok && s.complete, versioned: s.ok && s.complete, status: s };
}

// The URL the gateway sends to Pages: the param is SET, so a client cannot pin another key.
export function versionedUrl(url, v) {
	const u = new URL(url);
	u.searchParams.set(PCV_PARAM, v);
	return u.toString();
}

// The request WordPress sees: the param removed, everything else as it came.
export function stripPcv(req) {
	const u = new URL(req.url);
	if (!u.searchParams.has(PCV_PARAM)) return req;
	u.searchParams.delete(PCV_PARAM);
	return new Request(u.toString(), req);
}

// On only with the flag, on approach A's external MySQL, with a handler that can run one query on
// its own connection (oneShot: the gateway must not share a connection with a request it calls).
// #4321: never on direct MySQL, which has no pool: the read would be a login for each request, cached ones too.
let toldDirect = false;
export function pageVersionsOn(env, handler) {
	if (env.PAGE_CACHE_VERSIONS === 'on' && env.MYSQL_TRANSPORT === 'direct' && !toldDirect) {
		toldDirect = true;
		console.log(JSON.stringify({ m: 'page-versions', off: 'direct MySQL does not use PAGE_CACHE_VERSIONS' }));
	}
	return env.PAGE_CACHE_VERSIONS === 'on' && env.DB_IN_DO !== 'on' && env.MYSQL_TRANSPORT !== 'direct' && !!(handler && typeof handler.oneShot === 'function');
}
