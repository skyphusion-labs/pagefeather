// Opt-in b-dosql readers. A version identifies a complete committed image.
// Compare per-table generations even across missed versions. A schema
// change or primary restart forces a full rebuild. No log to truncate on disk.
const internal = new Set(['_wp_undo', '_wp_undo_state', '_wp_frame', '_wp_plugin_hold', '_wp_frame_r2', '_wp_replica_dirty']);
const quote = s => '"' + s.replaceAll('"', '""') + '"';
const catalog = db => [...db.exec("SELECT type,name,sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' AND name NOT GLOB '__miniflare_*' ORDER BY type DESC,name").raw()]
	.filter(([type,name]) => !internal.has(name) && !(type === 'trigger' && (name.startsWith('_wp_undo_') || name.startsWith('_wp_replica_watch_'))));

export function readerCount(env) {
	return env.DB_IN_DO === 'on' && env.PHP_IN_DO === 'on' && env.REQUEST_FRAMES === 'on' &&
		env.REAL_TRANSACTIONS !== 'off' && /^(?:[1-9]|1[0-6])$/.test(env.DOSQL_READERS) ? Number(env.DOSQL_READERS) : 0;
}

export function eligible(req) {
	const url = new URL(req.url);
	return req.method === 'GET' && !url.search && /^\/(?:wp-json\/(?:wp\/v2\/posts(?:\/[0-9]+)?|wc\/store\/v1\/products\/[0-9]+)\/?)?$/.test(url.pathname) &&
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

// A trigger shares the writer's transaction. A rollback either undoes the
// marker or marks the restored row again. No SQL text parsing is involved.
// Slot numbers are stable until the catalog changes. A missing trigger or
// marker invalidates the baseline, even for DROP + CREATE with identical SQL.
const journal = '_wp_replica_dirty';
function watch(db, schema) {
	const triggers = [...db.exec("SELECT name FROM sqlite_master WHERE type='trigger' AND name GLOB '_wp_replica_watch_*'").raw()];
	for (const [name] of triggers) db.exec('DROP TRIGGER ' + quote(name));
	db.exec('CREATE TABLE IF NOT EXISTS _wp_replica_dirty(slot INTEGER PRIMARY KEY, dirty INTEGER NOT NULL, rid INTEGER)');
	db.exec('DELETE FROM _wp_replica_dirty');
	let slot = 0;
	for (const [type,name] of schema) {
		if (type !== 'table') continue;
		const t = quote(name);
		db.exec('INSERT INTO _wp_replica_dirty VALUES(?,0,NULL)',slot);
		// REPLACE can delete a conflicting row without firing DELETE. Refresh
		// the affected table for structural edits and secondary unique keys.
		const unique = [...db.exec('PRAGMA index_list('+t+')').raw()].some(r => r[2]);
		for (const op of ['INSERT','UPDATE','DELETE']) {
			const rid = op === 'UPDATE' && !unique ?
				'CASE WHEN OLD._rowid_=NEW._rowid_ AND (dirty=0 OR rid=NEW._rowid_) THEN NEW._rowid_ END' : 'NULL';
			db.exec('CREATE TRIGGER _wp_replica_watch_'+slot+'_'+op+' AFTER '+op+' ON '+t+
				' BEGIN UPDATE _wp_replica_dirty SET dirty=1,rid='+rid+' WHERE slot='+slot+'; END');
		}
		slot++;
	}
}

function size(row) {
	let bytes = 0;
	for (const v of row) {
		if (typeof v === 'number' && Number.isInteger(v) && !Number.isSafeInteger(v)) throw new Error('unsafe integer');
		bytes += typeof v === 'string' ? 3*v.length : (v?.byteLength || 8);
	}
	return bytes;
}
function budget(bytes,count) {
	if (bytes > 4*1024*1024 || count > 20000) throw new Error('reader budget');
}

export function capture(db, previous) {
	if (db.exec("SELECT 1 FROM sqlite_master WHERE name='_wp_undo_state'").toArray().length &&
		db.exec('SELECT 1 FROM _wp_undo_state WHERE active<>0').toArray().length) throw new Error('active transaction');
	if (db.exec("SELECT 1 FROM sqlite_master WHERE name='_wp_plugin_hold'").toArray().length &&
		db.exec('SELECT 1 FROM _wp_plugin_hold LIMIT 1').toArray().length) throw new Error('active hold');
	const schema = catalog(db);
	let same = previous && equal(schema, previous.schema);
	const tables = [];
	const id = crypto.randomUUID();
	let changed = false;
	let bytes = 0, count = 0;
	if (same) {
		const n = db.exec("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='trigger' AND name GLOB '_wp_replica_watch_*'").one();
		same = (n.n ?? n[0]) === 3*previous.tables.length;
	}
	const marks = same ? [...db.exec('SELECT slot,dirty,rid FROM _wp_replica_dirty ORDER BY slot').raw()] : [];
	if (same && (marks.length!==previous.tables.length || marks.some(([s],i)=>s!==i))) same=false;
	for (const [type,name,sql] of schema) {
		if (type === 'index') continue;
		if (type !== 'table' || /^CREATE\s+VIRTUAL\s+TABLE|\b(?:GENERATED\s+ALWAYS|REFERENCES\s+|WITHOUT\s+ROWID)\b/i.test(sql)) throw new Error('unsupported schema');
		const slot = tables.length;
		const old = same && previous.tables[slot];
		const cols = old ? old.cols : [...db.exec('PRAGMA table_info(' + quote(name) + ')').raw()].map(row => row[1]);
		if (cols.some(c => c.toLowerCase() === '_rowid_')) throw new Error('shadowed rowid');
		let table = old;
		if (!old || marks[slot][1]) {
			const rid = old ? marks[slot][2] : null;
			const index = rid === null ? undefined : old.positions.get(rid);
			const select = 'SELECT _rowid_,* FROM ' + quote(name);
			if (index !== undefined) {
				const row = db.exec(select+' WHERE _rowid_=?',rid).raw()[Symbol.iterator]().next().value;
				if (!row) throw new Error('missing tracked row');
				if (!equal(row,old.rows[index])) {
					const rows = old.rows.slice();
					rows[index] = row;
					const history = [...old.history.slice(-31),{from:old.generation,index}];
					table = {...old,rows,generation:id,history,bytes:old.bytes-size(old.rows[index])+size(row)};
				}
			} else {
				const rows = [], positions = new Map();
				let total = 0;
				for (const row of db.exec(select+' ORDER BY _rowid_').raw()) {
					total += size(row);
					positions.set(row[0],rows.length);
					rows.push(row);
					budget(bytes+total,count+rows.length);
				}
				if (!old || !equal(rows,old.rows)) table = {name,cols,rows,positions,history:[],bytes:total,generation:id};
			}
		}
		bytes += table.bytes;
		count += table.rows.length;
		budget(bytes,count);
		tables.push(table);
		if (table !== old) changed = true;
	}
	if (!same) watch(db,schema);
	else if (marks.some(r=>r[1])) db.exec('UPDATE _wp_replica_dirty SET dirty=0,rid=NULL WHERE dirty=1');
	if (same && !changed) return previous;
	const version = { id, schemaId:same ? previous.version.schemaId : id, revisions:tables.map(t => t.generation) };
	return { version, schema, tables };
}

export function delta(image, version) {
	const current = image.version;
	const full = version?.schemaId !== current.schemaId || !Array.isArray(version?.revisions) ||
		version.revisions.length !== current.revisions.length;
	const tables = [];
	for (const [i,t] of image.tables.entries()) {
		if (!full && t.generation === version.revisions[i]) continue;
		const start = full ? -1 : t.history.findIndex(h=>h.from===version.revisions[i]);
		const partial = start >= 0;
		const rows = partial ? [...new Set(t.history.slice(start).map(h=>h.index))].map(j=>t.rows[j]) : t.rows;
		tables.push({name:t.name,cols:t.cols,rows,partial});
	}
	return { version:current, full, schema:full ? image.schema : [], tables };
}

export function install(storage, patch) {
	const db = storage.sql;
	storage.transactionSync(() => {
		if (patch.full) {
			for (const [type,name] of catalog(db)) if (type === 'table') db.exec('DROP TABLE ' + quote(name));
			for (const [type,,sql] of patch.schema) if (type === 'table') db.exec(sql);
		}
		for (const {name,cols,rows,partial} of patch.tables) {
			const table = quote(name);
			if (partial) {
				for (const row of rows) db.exec('DELETE FROM '+table+' WHERE _rowid_=?',row[0]);
			} else if (!patch.full) db.exec('DELETE FROM ' + table);
			const insert = 'INSERT INTO ' + table + '(_rowid_,' + cols.map(quote).join(',') + ') VALUES(?' + ',?'.repeat(cols.length) + ')';
			for (const row of rows) db.exec(insert,...row);
		}
		if (patch.full) for (const [type,,sql] of patch.schema) if (type === 'index') db.exec(sql);
		storage.kv.put('pf-reader-version',patch.version);
	});
}

// Requests from different replicas can wait behind the same writer. Close
// admission before observing SQLite. Each caller still gets its own delta.
export async function observe(object, version, schedule, snapshot) {
	const arrived = Date.now();
	let batch = object.pendingSnapshot;
	const joined = !!batch;
	if (!batch) {
		batch = {};
		object.pendingSnapshot = batch;
		// One event-loop turn admits other replicas even when the previous
		// PHP turn had no I/O. Do not hold the primary lock during this wait.
		const ready = object.env?.DOSQL_OBSERVE_YIELD === 'on'
			? new Promise(resolve => setTimeout(resolve,0)) : Promise.resolve();
		batch.pending = ready.then(() => schedule(() => {
			object.pendingSnapshot = null;
			batch.start = Date.now();
			const image = snapshot();
			batch.captureMs = Date.now() - batch.start;
			return image;
		}));
	}
	try {
		const image = await batch.pending;
		if (!image) return null;
		return {...delta(image,version), joined, waitMs:batch.start-arrived, captureMs:batch.captureMs};
	} finally {
		if (object.pendingSnapshot === batch) object.pendingSnapshot = null;
	}
}

// Single-site core autoloaded options come from wp_options. Only retain
// that exact key across post-only patches, and only from their exact base.
// Never retain product data, plugin groups, transients or query results.
export function nextCache(object, base, patch) {
	const old = object.readerCache;
	if (old && object.cachedImage === patch.version.id && !patch.full) return old;
	const cache = {objectCache:new Map(), objectCacheBytes:0};
	if (old && base && object.cachedImage === base.id && !patch.full &&
		patch.tables.length === 1 && patch.tables[0].name === 'wp_posts') {
		const key = 'options\0alloptions';
		const entry = old.objectCache.get(key);
		if (entry && entry.n > 0 && (!entry.exp || entry.exp > Date.now())) {
			cache.objectCache.set(key,entry);
			cache.objectCacheBytes = entry.n;
		}
	}
	return cache;
}

// Only a reader's own PHP turn may use this guard. Never trust a request header.
export const rendering = new WeakMap();

// A reader can do local work only. Refuse the whole response if WordPress
// needs a write, network access, mail, cache mutation or other external effect.
export function allowMessage(m) {
	if (m.oc) return Object.keys(m).length === 1 && ['get','set','del','flush','cap','flush_group'].includes(m.oc.op);
	if (m.sql !== undefined) return Object.keys(m).every(k => k === 'sql' || k === 'params') && readerQuery(m.sql);
	return Object.keys(m).every(k => ['qtraceOn','optionPrime','probeMem','heapRead','memTrace','memMark','r2Trace','dbSize'].includes(k));
}

export async function serveReader(object, request, handle) {
	const {env,ctx} = object;
	const count = readerCount(env);
	if (!count || !eligible(request) || ctx.id.equals(env.PHP_RUNTIME.idFromName('php-0'))) return null;
	// Don't start a second sync while the previous turn can still read the old image.
	const arrival = Date.now();
	// Only requests already waiting when synchronization starts may share
	// its committed image. They overlap that observation, even if a writer
	// finishes during PHP. A later arrival always joins a fresh cohort.
	const batch = object.waitingReaders ??= {};
	const prior = object.readerTail;
	let release;
	object.readerTail = new Promise(resolve => { release = resolve; });
	try {
		await prior;
		const begin = Date.now();
		if (object.waitingReaders === batch) object.waitingReaders = null;
		const shared = !!batch.version;
		let patch, version;
		if (shared) {
			patch = {version:batch.version, tables:[]};
		} else {
			version = ctx.storage.kv.get('pf-reader-version');
			const primary = env.PHP_RUNTIME.get(env.PHP_RUNTIME.idFromName('php-0'), env.PHP_LOCATION ? {locationHint:env.PHP_LOCATION} : undefined);
			patch = await primary.committedImage(version);
			if (!patch) return null;
			if (patch.full || patch.tables.length || patch.version.id !== version?.id) install(ctx.storage,patch);
			// The FIFO queue prevents another batch from changing storage
			// before the last member renders. Never reuse a failed install.
			batch.version = patch.version;
		}
		const ready = Date.now();
		// A reader never shares the primary's L1 or publishes into a shared L2.
		// Detach the cache until the entire response succeeds.
		const cache = nextCache(object,version,patch);
		const retained = version && version.id !== patch.version.id ? cache.objectCache.size : 0;
		object.readerCache = null;
		const guard = { cache, refused:false, queries:0, calls:0, hits:0, version:patch.version.id };
		rendering.set(ctx.storage.sql,guard);
		const response = await handle({ctx, env:{...env, OBJECT_CACHE:env.OBJECT_CACHE === 'on' ? 'on' : 'off',
			OBJECT_CACHE_L2:'off', REAL_TRANSACTIONS:'off', REQUEST_FRAMES:'off'}});
		if (guard.refused || !(guard.queries || guard.hits) || response.status !== 200 || response.headers.has('set-cookie')) {
			await response.body?.cancel();
			return null;
		}
		object.readerCache = cache;
		object.cachedImage = patch.version.id;
		return {response, version:patch.version.id, tables:patch.tables.length, queries:guard.queries,
			metrics:{shared,retained,joined:!!patch.joined,primaryWait:patch.waitMs ?? 0,capture:patch.captureMs ?? 0,queue:begin-arrival,sync:ready-begin,render:Date.now()-ready,calls:guard.calls,hits:guard.hits,
				rows:patch.tables.reduce((n,t)=>n+t.rows.length,0),partial:patch.tables.filter(t=>t.partial).length}};
	} finally {
		rendering.delete(ctx.storage.sql);
		release();
	}
}

// Per gateway isolate. Rotate tie breaks so a burst uses the whole pool.
const pending = new Uint32Array(16);
let next = Math.floor(Math.random()*16);
export function takeReader(count) {
	let index = next % count;
	for (let i=1;i<count;i++) {
		const candidate = (next+i)%count;
		if (pending[candidate] < pending[index]) index=candidate;
	}
	next = index+1;
	pending[index]++;
	return {index, release:()=>{ pending[index]--; }};
}
