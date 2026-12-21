// Opt-in b-dosql readers. A version identifies a complete committed image.
// Compare per-table generations even across missed versions. A schema
// change or primary restart forces a full rebuild. No log to truncate on disk.
const internal = new Set(['_wp_undo', '_wp_undo_state', '_wp_frame', '_wp_plugin_hold', '_wp_frame_r2']);
const quote = s => '"' + s.replaceAll('"', '""') + '"';
const catalog = db => [...db.exec("SELECT type,name,sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' AND name NOT GLOB '__miniflare_*' ORDER BY type DESC,name").raw()]
	.filter(([type,name]) => !internal.has(name) && !(type === 'trigger' && name.startsWith('_wp_undo_')));

export function readerCount(env) {
	return env.DB_IN_DO === 'on' && env.PHP_IN_DO === 'on' && env.REQUEST_FRAMES === 'on' &&
		env.REAL_TRANSACTIONS !== 'off' && /^(?:[1-9]|1[0-6])$/.test(env.DOSQL_READERS) ? Number(env.DOSQL_READERS) : 0;
}

export function eligible(req) {
	const url = new URL(req.url);
	return req.method === 'GET' && !url.search && /^\/(?:wp-json\/wp\/v2\/posts(?:\/[0-9]+)?\/?)?$/.test(url.pathname) &&
		!['cookie','authorization','x-wp-nonce','x-http-method-override','x-spike-token','range','x-wp-http-method-override'].some(k => req.headers.has(k));
}

export function readerQuery(sql) {
	return typeof sql === 'string' && !sql.includes(';') &&
		/^\s*(?:SELECT\b|PRAGMA\s+(?:foreign_keys(?:\s*=\s*(?:ON|1))?\s*$|(?:table_info|index_list|index_info)\s*\())/i.test(sql);
}

function equal(a,b) {
	if (a === b) return true;
	if (a instanceof ArrayBuffer) a = new Uint8Array(a);
	if (b instanceof ArrayBuffer) b = new Uint8Array(b);
	return (Array.isArray(a) || a instanceof Uint8Array) && b != null && a.constructor === b.constructor &&
		a.length === b.length && a.every((v,i) => equal(v,b[i]));
}

export function capture(db, previous) {
	if (db.exec("SELECT 1 FROM sqlite_master WHERE name='_wp_undo_state'").toArray().length &&
		db.exec('SELECT 1 FROM _wp_undo_state WHERE active<>0').toArray().length) throw new Error('active transaction');
	if (db.exec("SELECT 1 FROM sqlite_master WHERE name='_wp_plugin_hold'").toArray().length &&
		db.exec('SELECT 1 FROM _wp_plugin_hold LIMIT 1').toArray().length) throw new Error('active hold');
	const schema = catalog(db);
	const same = previous && equal(schema, previous.schema);
	const tables = [];
	const id = crypto.randomUUID();
	let changed = false;
	let bytes = 0, count = 0;
	for (const [type,name,sql] of schema) {
		if (type === 'index') continue;
		if (type !== 'table' || /^CREATE\s+VIRTUAL\s+TABLE|\b(?:GENERATED\s+ALWAYS|REFERENCES\s+|WITHOUT\s+ROWID)\b/i.test(sql)) throw new Error('unsupported schema');
		const cols = [...db.exec('PRAGMA table_info(' + quote(name) + ')').raw()].map(row => row[1]);
		if (cols.some(c => c.toLowerCase() === '_rowid_')) throw new Error('shadowed rowid');
		const rows = [];
		for (const row of db.exec('SELECT _rowid_,* FROM ' + quote(name) + ' ORDER BY _rowid_').raw()) {
			for (const v of row) {
				if (typeof v === 'number' && Number.isInteger(v) && !Number.isSafeInteger(v)) throw new Error('unsafe integer');
				bytes += typeof v === 'string' ? 3*v.length : (v?.byteLength || 8);
			}
			if (bytes > 4*1024*1024 || ++count > 20000) throw new Error('reader budget');
			rows.push(row);
		}
		const old = same && previous.tables[tables.length];
		const table = old && equal(rows,old.rows) ? old : {name,cols,rows,generation:id};
		tables.push(table);
		if (table !== old) changed = true;
	}
	if (same && !changed) return previous;
	const version = { id, schemaId:same ? previous.version.schemaId : id, revisions:tables.map(t => t.generation) };
	return { version, schema, tables };
}

export function delta(image, version) {
	const current = image.version;
	const full = version?.schemaId !== current.schemaId || !Array.isArray(version?.revisions) ||
		version.revisions.length !== current.revisions.length;
	const tables = full ? image.tables : image.tables.filter((t,i) => t.generation !== version.revisions[i]);
	return { version:current, full, schema:full ? image.schema : [], tables };
}

export function install(storage, patch) {
	const db = storage.sql;
	storage.transactionSync(() => {
		if (patch.full) {
			for (const [type,name] of catalog(db)) if (type === 'table') db.exec('DROP TABLE ' + quote(name));
			for (const [type,,sql] of patch.schema) if (type === 'table') db.exec(sql);
		}
		for (const {name,cols,rows} of patch.tables) {
			const table = quote(name);
			if (!patch.full) db.exec('DELETE FROM ' + table);
			const insert = 'INSERT INTO ' + table + '(_rowid_,' + cols.map(quote).join(',') + ') VALUES(?' + ',?'.repeat(cols.length) + ')';
			for (const row of rows) db.exec(insert,...row);
		}
		if (patch.full) for (const [type,,sql] of patch.schema) if (type === 'index') db.exec(sql);
		storage.kv.put('pf-reader-version',patch.version);
	});
}

// Only a reader's own PHP turn may use this guard. Never trust a request header.
export const rendering = new WeakMap();

// A reader can do local work only. Refuse the whole response if WordPress
// needs a write, network access, mail, cache mutation or other external effect.
export function allowMessage(m) {
	if (m.sql !== undefined) return Object.keys(m).every(k => k === 'sql' || k === 'params') && readerQuery(m.sql);
	return Object.keys(m).every(k => ['qtraceOn','optionPrime','probeMem','heapRead','memTrace','memMark','r2Trace','dbSize'].includes(k));
}

export async function serveReader(object, request, handle) {
	const {env,ctx} = object;
	const count = readerCount(env);
	if (!count || !eligible(request) || ctx.id.equals(env.PHP_RUNTIME.idFromName('php-0'))) return null;
	// Don't start a second sync while the previous turn can still read the old image.
	const prior = object.readerTail;
	let release;
	object.readerTail = new Promise(resolve => { release = resolve; });
	try {
		await prior;
		const version = ctx.storage.kv.get('pf-reader-version');
		const primary = env.PHP_RUNTIME.get(env.PHP_RUNTIME.idFromName('php-0'), env.PHP_LOCATION ? {locationHint:env.PHP_LOCATION} : undefined);
		const patch = await primary.committedImage(version);
		if (!patch) return null;
		if (patch.full || patch.tables.length || patch.version.id !== version?.id) install(ctx.storage,patch);
		const guard = { refused:false, queries:0 };
		rendering.set(ctx.storage.sql,guard);
		const response = await handle({ctx, env:{...env, OBJECT_CACHE:'off', REAL_TRANSACTIONS:'off', REQUEST_FRAMES:'off'}});
		if (guard.refused || !guard.queries || response.status !== 200 || response.headers.has('set-cookie')) {
			await response.body?.cancel();
			return null;
		}
		return {response, version:patch.version.id, tables:patch.tables.length, queries:guard.queries};
	} finally {
		rendering.delete(ctx.storage.sql);
		release();
	}
}
