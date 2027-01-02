import { createHash } from 'node:crypto';
import { deflateSync, inflateSync } from 'node:zlib';

// Opt-in b-dosql readers. A version identifies a complete committed image.
// Compare per-table generations even across missed versions. A schema
// change forces a full rebuild. A cold primary still scans every row.
const internal = new Set(['_wp_undo', '_wp_undo_state', '_wp_frame', '_wp_frame_mark', '_wp_plugin_hold', '_wp_frame_r2', '_wp_undo_import', '_wp_replica_dirty']);
const quote = s => '"' + s.replaceAll('"', '""') + '"';
export const catalog = db => [...db.exec("SELECT type,name,sql,tbl_name FROM sqlite_master WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' AND name NOT GLOB '__miniflare_*' ORDER BY type DESC,name").raw()]
	.filter(([type,name,,table]) => !internal.has(name.toLowerCase()) && !internal.has(table.toLowerCase()) &&
		!(type === 'trigger' && (name.startsWith('_wp_undo_') || name.startsWith('_wp_replica_watch_'))))
	.map(([type,name,sql]) => [type,name,sql]);

export function readerCount(env) {
	return env.DB_IN_DO === 'on' && env.PHP_IN_DO === 'on' && env.REQUEST_FRAMES === 'on' &&
		env.REAL_TRANSACTIONS !== 'off' && /^(?:[1-9]|1[0-6])$/.test(env.DOSQL_READERS) ? Number(env.DOSQL_READERS) : 0;
}

// The object ID is opaque. Compare it with the configured names only when a
// constructor needs a bounded diagnostic for reader placement.
export function readerIndex(env, id) {
	for (let index = 0, count = readerCount(env); index < count; index++) {
		if (id.equals(env.PHP_RUNTIME.idFromName('pf-reader-' + index))) return index;
	}
	return -1;
}

export function eligible(req, pageCacheOn = false) {
	const url = new URL(req.url);
	return req.method === 'GET' && !url.search && !(pageCacheOn && url.pathname === '/') &&
		/^\/(?:wp-json\/(?:wp\/v2\/posts(?:\/[0-9]+)?|wc\/store\/v1\/products\/[0-9]+)\/?)?$/.test(url.pathname) &&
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
const journalDDL = 'CREATE TABLE _wp_replica_dirty(slot INTEGER PRIMARY KEY, dirty INTEGER NOT NULL, rid INTEGER)';
// Keep a small set of affected rowids between observations. NULL on a dirty
// slot means refresh the whole table, and is sticky until capture. REPLACE
// can silently delete a conflicting row, so never narrow a unique-key edit.
const single = 'CASE WHEN OLD._rowid_=NEW._rowid_ AND (dirty=0 OR rid=NEW._rowid_) THEN NEW._rowid_ END';
const multiple = `CASE WHEN OLD._rowid_=NEW._rowid_ THEN CASE
 WHEN dirty=0 THEN NEW._rowid_
 WHEN rid=NEW._rowid_ THEN rid
 WHEN typeof(rid)='integer' THEN json_array(rid,NEW._rowid_)
 WHEN json_array_length(rid)<32 THEN json_insert(rid,'$[#]',NEW._rowid_)
 END END`;
function trigger(slot, op, table, rid, legacy=false) {
	return 'CREATE TRIGGER _wp_replica_watch_'+slot+'_'+op+' AFTER '+op+' ON '+quote(table)+
		' BEGIN UPDATE _wp_replica_dirty SET dirty=1,rid='+rid+' WHERE slot='+slot+
		(legacy ? '' : ' AND (dirty=0 OR rid IS NOT NULL)')+'; END';
}

// Validate ownership before any DROP or DELETE. A trigger count alone
// cannot distinguish an intact watcher from a replacement with a no-op.
function watchers(db) {
	const journal = db.exec("SELECT sql FROM sqlite_master WHERE name='_wp_replica_dirty' COLLATE NOCASE").toArray();
	const triggers = [...db.exec("SELECT name,tbl_name,sql FROM sqlite_master WHERE type='trigger' AND name GLOB '_wp_replica_watch_*' ORDER BY name").raw()];
	if (journal.length && (journal[0].sql ?? journal[0][0]) !== journalDDL)
		throw new UnsupportedReaderSchemaError('journal collision');
	for (const [name,table,sql] of triggers) {
		const match = /^_wp_replica_watch_([0-9]+)_(INSERT|UPDATE|DELETE)$/.exec(name);
		if (!match || !journal.length || !['NULL', single, multiple].some(rid => [true,false].some(old => trigger(match[1],match[2],table,rid,old) === sql)))
			throw new UnsupportedReaderSchemaError('trigger collision');
	}
	return triggers;
}

// A reader can install watchers between two parts of a restore. Remove
// only our own validated objects, inside the import's rollback boundary.
export function discardReplicaJournal(db) {
	const triggers = watchers(db);
	for (const [name] of triggers) db.exec('DROP TRIGGER ' + quote(name));
	db.exec('DROP TABLE IF EXISTS _wp_replica_dirty');
}

// A reader option can be turned off after watchers were installed. Avoid
// starting a storage transaction on every later primary boot once cleanup
// has finished. The caller invokes this outside a request frame.
export function discardReplicaJournalIfPresent(storage) {
	if (!storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='_wp_replica_dirty' COLLATE NOCASE").toArray().length)
		return false;
	storage.transactionSync(() => discardReplicaJournal(storage.sql));
	return true;
}

function watch(db, schema, triggers) {
	for (const [name] of triggers) db.exec('DROP TRIGGER ' + quote(name));
	db.exec(journalDDL.replace('CREATE TABLE ', 'CREATE TABLE IF NOT EXISTS '));
	db.exec('DELETE FROM _wp_replica_dirty');
	let slot = 0;
	for (const [type,name] of schema) {
		if (type !== 'table') continue;
		db.exec('INSERT INTO _wp_replica_dirty VALUES(?,0,NULL)',slot);
		const unique = [...db.exec('PRAGMA index_list('+quote(name)+')').raw()].some(r => r[2]);
		for (const op of ['INSERT','UPDATE','DELETE'])
			db.exec(trigger(slot,op,name,op === 'UPDATE' && !unique ? multiple : 'NULL'));
		slot++;
	}
}

function size(row) {
	let bytes = 0;
	for (const v of row) {
		if (typeof v === 'number' && Number.isInteger(v) && !Number.isSafeInteger(v)) throw new UnsupportedReaderSchemaError('unsafe integer');
		bytes += typeof v === 'string' ? 3*v.length : (v?.byteLength || 8);
	}
	return bytes;
}
export class ReaderBudgetError extends Error {
	constructor(reason) {
		super('reader budget');
		this.reason = reason;
	}
}
export class UnsupportedReaderSchemaError extends Error {
	constructor(message = 'unsupported schema') {
		super(message);
		this.code = 'unsupported-schema';
	}
}

// An oversized image or unsupported schema cannot be served. Avoid
// repeating the scan for every GET. A refusal stores only a time, never
// a readable version. Retry from a fresh snapshot after the cooldown.
export function refreshImage(state, snapshot, now = Date.now) {
	if (state.unsupportedAt !== undefined) {
		const age = now() - state.unsupportedAt;
		if (age >= 0 && age < 30000) return {fallback:'unsupported-schema'};
		delete state.unsupportedAt;
	}
	if (state.oversizedAt !== undefined) {
		const age = now() - state.oversizedAt;
		if (age >= 0 && age < 30000) return null;
		delete state.oversizedAt;
	}
	state.building = true;
	state.buildBytes = 0;
	state.buildDecodedBytes = 0;
	try {
		state.image = snapshot(state.image, (bytes, decoded) => { state.buildBytes = bytes; state.buildDecodedBytes = decoded; });
		delete state.unsupportedAt;
		return state.image;
	} catch (error) {
		state.image = null;
		if (error instanceof UnsupportedReaderSchemaError) state.unsupportedAt = now();
		if (error instanceof ReaderBudgetError) state.oversizedAt = now();
		throw error;
	} finally {
		state.building = false;
		state.buildBytes = 0;
		state.buildDecodedBytes = 0;
	}
}

function budget(bytes,count) {
	if (bytes > 4*1024*1024) throw new ReaderBudgetError('plain-bytes');
	if (count > 20000) throw new ReaderBudgetError('plain-rows');
}

// Keep large scalar tables in bounded UTF-8 blocks. The primary holds no
// per-row index or JS row arrays for these tables between observations.
// Only proven sparse upserts can avoid replacing a changed block table.
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8',{fatal:true});
// Some adapters decode malformed SQLite TEXT to U+FFFD. A genuine U+FFFD
// is legal. Compare bytes in SQLite before accepting the decoded string,
// including when a point update looks identical to the previous value.
function verifyText(db,name,cols,row) {
	for (let i=1; i<row.length; i++) {
		const value = row[i];
		if (typeof value !== 'string' || !value.includes('\ufffd')) continue;
		const sql = 'SELECT 1 FROM '+quote(name)+' WHERE _rowid_=? AND CAST('+quote(cols[i-1])+' AS BLOB)=CAST(? AS BLOB)';
		if (!db.exec(sql,row[0],value).toArray().length) throw new UnsupportedReaderSchemaError('lossy reader text');
	}
}
// The transport and retained-image cap remains 11 MiB. Bound work
// separately from wire size, including on very compressible input.
const maxBlock = 1024*1024;
// Row batching reduces SQL calls, but compressibility must not make
// decoding and insertion work unbounded.
const maxRows = 384000;
const maxScanRows = 448000;
const maxDecoded = 48*1024*1024;
// A scan streams one block at a time. The reader installs only the delta.
// Allow extra scan work for compact stores, never a larger installation.
const maxScan = 64*1024*1024;
function pack(raw) {
	if (raw.length > maxBlock) throw new ReaderBudgetError('row-bytes');
	if (raw.length < 4096) return raw;
	const packed = deflateSync(raw,{level:1});
	return packed.length < raw.length ? new Uint8Array(packed) : raw;
}
function unpack(block) {
	// Old primaries and incompressible pages send a JSON array.
	if (block[0] === 91) return JSON.parse(decoder.decode(block));
	if (block[0] !== 120 || block.length > maxBlock) throw new Error('invalid reader block');
	// The native decoder checks Adler-32 and caps its output while
	// inflating. Never allocate a full-size scratch block per page.
	let raw;
	try { raw = inflateSync(block,{maxOutputLength:maxBlock}); }
	catch { throw new Error('damaged reader block'); }
	if (raw.length > maxBlock) throw new Error('oversized reader block');
	return JSON.parse(decoder.decode(raw));
}
// Keep bounds on both the number of range proofs sent with a version and
// the hashing work. Only large order tables qualify. The first group often
// holds stock edits and the last one grows as new orders arrive.
// A reader with only the original range capability cannot install
// these tables. Their rows tend to be wider so use smaller proof groups.
const storeRanges = new Set(['wp_comments','wp_commentmeta','wp_actionscheduler_actions',
	'wp_actionscheduler_logs','wp_woocommerce_sessions','wp_posts']);
function groupWidth(name) { return storeRanges.has(name) ? 2 : 8; }
const rangeTables = new Set([...storeRanges,'wp_postmeta','wp_woocommerce_order_items','wp_woocommerce_order_itemmeta',
	'wp_wc_orders','wp_wc_orders_meta','wp_wc_order_addresses','wp_wc_order_operational_data']);
function scan(db,select,compact,priorBytes,priorCount,name,cols,priorDecoded,scanLimit,rowLimit,progress) {
	const blockBytes = [];
	const rows = [], positions = new Map();
	const ranges = [];
	const groupSize = groupWidth(name);
	let first, groupRows = 0;
	let blocks, bytes = 0, count = 0, buffered = 0, decoded = 0;
	function flush() {
		if (!rows.length) return;
		// The first batch came from a plain table. Split before encoding
		// since it may already contain 512 wide rows.
		if ((buffered > 384*1024 || rows.length > 512) && rows.length > 1) {
			const tail = rows.splice(rows.length >> 1);
			buffered = rows.reduce((n,row)=>n+size(row),0);
			flush();
			rows.push(...tail);
			buffered = tail.reduce((n,row)=>n+size(row),0);
			flush();
			return;
		}
		const raw = encoder.encode(JSON.stringify(rows));
		decoded += raw.length;
		if (priorDecoded + decoded > scanLimit) throw new ReaderBudgetError('image-decoded');
		const block = pack(raw);
		bytes += block.byteLength;
		progress?.(priorBytes + bytes, priorDecoded + decoded);
		if (priorBytes + bytes > 11*1024*1024) throw new ReaderBudgetError('image-bytes');
		blocks.push(block);
		blockBytes.push(raw.length);
		if (rangeTables.has(name) && ranges.length < 192) {
			if (!groupRows) first = rows[0][0];
			groupRows += rows.length;
			if (blocks.length % groupSize === 0) {
				ranges.push([first, rows.at(-1)[0], groupRows, blockRevision(blocks.slice(-groupSize))]);
				groupRows = 0;
			}
		}
		rows.length = 0;
		buffered = 0;
	}
	let scalar = compact;
	for (const row of db.exec(select+' ORDER BY _rowid_').raw()) {
		verifyText(db,name,cols,row);
		const cost = size(row);
		if (row.some(v=>v !== null && typeof v !== 'string' &&
			!(typeof v === 'number' && Number.isFinite(v) && !Object.is(v,-0)))) scalar = false;
		if (blocks && !scalar) throw new UnsupportedReaderSchemaError('unsupported block value');
		// HPOS adds one placeholder per order to wp_posts. Keep its point
		// index while bounded, so editing one product doesn't ship all orders.
		const indexedPosts = name === 'wp_posts' && count < 2048 && buffered + cost <= 1536*1024;
		if (!blocks && scalar && count >= 512 && !indexedPosts) {
			blocks = [];
			positions.clear();
			flush();
		}
		if (blocks) {
			if (priorCount + count >= rowLimit) throw new ReaderBudgetError('image-rows');
			if (cost > 256*1024) throw new ReaderBudgetError('row-bytes');
			if (buffered + cost > 128*1024 || rows.length >= 512) flush();
		} else {
			budget(buffered+cost,count+1);
			positions.set(row[0],count);
		}
		count++;
		buffered += cost;
		rows.push(row);
	}
	if (blocks) flush();
	else bytes = buffered;
	progress?.(priorBytes + bytes, priorDecoded + (blocks ? decoded : bytes));
	return {rows,blocks,bytes,count,positions,decoded,blockBytes,scalar,ranges};
}

// The installer already supports replace-by-rowid. Prove the old ordered
// sequence is a subset of the new one before using that protocol. A deletion,
// a lagged base or an oversized diff requires a full table. Keep one generation
// and a bounded number of bytes across the entire image.
function* scalarRows(table) {
	if (!table.blocks) yield* table.rows;
	else for (const block of table.blocks) yield* unpack(block);
}

function sparseUpdate(old,next,limit) {
	if (!old || old.count < 512 || next.count < old.count || next.count-old.count > 64 || limit <= 0) return;
	const previous = scalarRows(old);
	let prior = previous.next().value, bytes = 0;
	const rows = [];
	for (const row of scalarRows(next)) {
		if (prior && prior[0] < row[0]) return;
		const match = prior && prior[0] === row[0];
		// A partial post refresh drops object-cache entries by ID. Require
		// that both the previous and current logical ID are the rowid.
		if (old.name === 'wp_posts' && (old.cols[0] !== 'ID' || row[1] !== row[0] ||
			(match && prior[1] !== prior[0]))) return;
		if (!match || !equal(row,prior)) {
			bytes += size(row);
			if (bytes > limit || rows.length === 64) return;
			rows.push(row);
		}
		if (match) prior = previous.next().value;
	}
	if (!prior && rows.length) return {from:old.generation,rows,bytes};
}

// Compare only complete, ordered scalar images. Frame the wire bytes so
// block boundaries participate. A codec change can cost a redundant transfer
// but never authorizes omitting a different block. Binary rows retain UUIDs.
function blockRevision(blocks) {
	const hash = createHash('sha256').update('pf-blocks-v1:');
	for (const block of blocks) hash.update(block.byteLength+':').update(block);
	return hash.digest('hex');
}

// The scalar flag is computed by scan, using the same lossless JSON
// constraints as the wire codec. Bound scratch memory for plain tables.
// Point updates still use a UUID so a warm edit never rehashes a table.
function scannedRevision(table, id) {
	if (table.blocks) return blockRevision(table.blocks);
	if (!table.scalar || table.bytes > 512*1024) return id;
	return createHash('sha256').update('pf-rows-v1:').update(JSON.stringify(table.rows)).digest('hex');
}

export function capture(db, previous, compact=false, incremental=false, progress) {
	const scanLimit = compact && incremental ? maxScan : maxDecoded;
	const rowLimit = compact && incremental ? maxScanRows : maxRows;
	// A first import part can commit before the last one arrives. The caller
	// captures inside a storage transaction, so this marker and the scanned
	// rows are one committed view. Never publish a half-restored database.
	if (db.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name=? COLLATE NOCASE", '_wp_undo_import').toArray().length)
		throw new Error('active import');
	if (db.exec("SELECT 1 FROM sqlite_master WHERE name IN ('_wp_undo_state','_wp_undo')").toArray().length) {
		const state = [...db.exec('SELECT id,active FROM _wp_undo_state').raw()];
		if (!equal(state,[[1,0]])) throw new Error('active or unknown transaction');
	}
	if (db.exec("SELECT 1 FROM sqlite_master WHERE name='_wp_plugin_hold'").toArray().length &&
		db.exec('SELECT 1 FROM _wp_plugin_hold LIMIT 1').toArray().length) throw new Error('active hold');
	const schema = catalog(db);
	let same = previous && previous.compact === compact && equal(schema, previous.schema);
	const tables = [];
	const id = crypto.randomUUID();
	let changed = false;
	let bytes = 0, decoded = 0, count = 0, plainBytes = 0, plainCount = 0, sparseBytes = 0;
	let triggers = watchers(db);
	if (same) same = equal(triggers,previous.triggers);
	const marks = same ? [...db.exec('SELECT slot,dirty,rid FROM _wp_replica_dirty ORDER BY slot').raw()] : [];
	if (same && (marks.length!==previous.tables.length || marks.some(([s],i)=>s!==i))) same=false;
	for (const [type,name,sql] of schema) {
		if (type === 'index') continue;
		if (type !== 'table' || /^CREATE\s+VIRTUAL\s+TABLE\b|\bWITHOUT\s+ROWID\b/i.test(sql))
			throw new UnsupportedReaderSchemaError();
		// SQLite's parsed schema catches quoted foreign keys and short
		// generated-column syntax that a CREATE TABLE text search misses.
		if (db.exec('PRAGMA foreign_key_list(' + quote(name) + ')').toArray().length)
			throw new UnsupportedReaderSchemaError();
		const columns = [...db.exec('PRAGMA table_xinfo(' + quote(name) + ')').raw()];
		if (columns.some(row => row[6] === 2 || row[6] === 3))
			throw new UnsupportedReaderSchemaError();
		const slot = tables.length;
		const old = same && previous.tables[slot];
		const cols = old ? old.cols : columns.filter(row => row[6] === 0).map(row => row[1]);
		if (cols.some(c => c.toLowerCase() === '_rowid_')) throw new UnsupportedReaderSchemaError('shadowed rowid');
		let table = old;
		if (!old || marks[slot][1]) {
			const rid = old ? marks[slot][2] : null;
			const ids = typeof rid === 'string' ? [...new Set(JSON.parse(rid))] : [rid];
			const select = 'SELECT _rowid_,* FROM ' + quote(name);
			if (old && ids.length && ids.every(id => Number.isSafeInteger(id) && old.positions.has(id))) {
				const where = ids.length === 1 ? '=?' : ' IN (' + ids.map(() => '?').join(',') + ')';
				const indices = [];
				let total = old.bytes, rows, seen = 0;
				for (const row of db.exec(select+' WHERE _rowid_'+where,...ids).raw()) {
					verifyText(db,name,cols,row);
					const index = old.positions.get(row[0]);
					seen++;
					if (equal(row,old.rows[index])) continue;
					rows ??= old.rows.slice();
					rows[index] = row;
					indices.push(index);
					total += size(row)-size(old.rows[index]);
				}
				if (seen !== ids.length) throw new Error('missing tracked row');
				if (indices.length) {
					// A custom posts table may change the logical ID without
					// changing rowid. Break history so even lagged readers
					// forget the old ID when the new one matches rowid.
					const moved = name === 'wp_posts' && indices.some(i=>old.rows[i][1] !== rows[i][1]);
					const history = moved ? [] : [...old.history.slice(-31),{from:old.generation,indices}];
					table = {...old,rows,generation:id,history,bytes:total,sparse:undefined};
				}
			} else {
				const next = scan(db,select,compact,bytes,count,name,cols,decoded,scanLimit,rowLimit,progress);
				if (!old || !equal(next.blocks,old.blocks) || !equal(next.rows,old.rows)) {
					const sparse = compact ? sparseUpdate(old,next,256*1024-sparseBytes) : undefined;
					const generation = scannedRevision(next,id);
					table = {name,cols,...next,sparse,history:[],generation};
				}
			}
		}
		if (table.sparse) {
			if (sparseBytes + table.sparse.bytes > 256*1024) table = {...table,sparse:undefined};
			else sparseBytes += table.sparse.bytes;
		}
		bytes += table.bytes;
		progress?.(bytes, decoded + (table.blocks ? table.decoded : table.bytes));
		decoded += table.blocks ? table.decoded : table.bytes;
		if (decoded > scanLimit) throw new ReaderBudgetError('image-decoded');
		count += table.count;
		if (!table.blocks) budget(plainBytes += table.bytes,plainCount += table.count);
		if (bytes > 11*1024*1024) throw new ReaderBudgetError('image-bytes');
		if (count > rowLimit) throw new ReaderBudgetError('image-rows');
		tables.push(table);
		if (table !== old) changed = true;
	}
	if (!same) { watch(db,schema,triggers); triggers = watchers(db); }
	else if (marks.some(r=>r[1])) db.exec('UPDATE _wp_replica_dirty SET dirty=0,rid=NULL WHERE dirty=1');
	if (same && !changed) return previous;
	const schemaId = same ? previous.version.schemaId : compact
		? createHash('sha256').update('pf-schema-v1:').update(JSON.stringify(schema)).digest('hex') : id;
	const version = { id, schemaId, revisions:tables.map(t => t.generation) };
	let left = 192;
	for (const [i,t] of tables.entries()) {
		if (!left || !t.ranges?.length) continue;
		(version.ranges ??= {})[i] = t.ranges.slice(0,left);
		left -= version.ranges[i].length;
	}
	return { version, schema, tables, triggers, compact };
}

// Equal consecutive groups in both complete, rowid-ordered scans prove
// every row between their endpoints, including gaps. A missing group or a
// moved boundary breaks the run. Never infer a range from its endpoints.
function matchingRange(prior, current, slot) {
	const before = prior?.ranges?.[slot], after = current.ranges?.[slot];
	if (!before || !after) return;
	let start = 0, length = 0, best;
	for (let i=0; i<after.length; i++) {
		if (!equal(after[i],before[i])) start = i+1;
		else if (i+1-start > length) {
			length = i+1-start;
			best = [start,i+1];
		}
	}
	return best;
}

export function delta(image, version) {
	const current = image.version;
	let decoded = 0;
	function charge(bytes) {
		decoded += bytes;
		if (bytes < 0 || !Number.isSafeInteger(decoded) || decoded > maxDecoded) throw new ReaderBudgetError('patch-decoded');
	}
	const full = version?.schemaId !== current.schemaId || !Array.isArray(version?.revisions) ||
		version.revisions.length !== current.revisions.length;
	const tables = [];
	for (const [i,t] of image.tables.entries()) {
		if (!full && t.generation === version.revisions[i]) continue;
		if (!full && t.sparse && t.sparse.from === version.revisions[i]) {
			charge(t.sparse.bytes);
			const rows = t.sparse.rows;
			tables.push({slot:i,name:t.name,cols:t.cols,rows,partial:true,count:rows.length,sourceCount:t.count});
			continue;
		}
		// Capability is sent by the running reader, never inferred from
		// persisted versions during a rolling deployment. Older installers
		// also reject blocks combined with partial.
		const keep = !full && version?.acceptRanges === true && t.blocks &&
			(!storeRanges.has(t.name) || version.acceptStoreRanges === true) && matchingRange(version,current,i);
		if (keep) {
			const [lo,hi] = keep;
			const groupSize = groupWidth(t.name);
			const blocks = t.blocks.slice(0,lo*groupSize).concat(t.blocks.slice(hi*groupSize));
			// Charge only the blocks sent. Lengths come from the primary
			// encoder, never from the caller's version or range metadata.
			const retained = t.blockBytes.slice(lo*groupSize,hi*groupSize).reduce((sum,n)=>sum+n,0);
			charge(t.decoded-retained);
			const saved = current.ranges[i].slice(lo,hi).reduce((n,r)=>n+r[2],0);
			tables.push({slot:i,name:t.name,cols:t.cols,rows:[],blocks,keep,partial:true,
				count:t.count-saved,sourceCount:t.count,wire:blockRevision(blocks)});
			continue;
		}
		charge(t.blocks ? t.decoded : t.bytes);
		const start = full ? -1 : t.history.findIndex(h=>h.from===version.revisions[i]);
		const partial = start >= 0;
		const rows = partial ? [...new Set(t.history.slice(start).flatMap(h=>h.indices))].map(j=>t.rows[j]) : t.rows;
		tables.push({slot:i,name:t.name,cols:t.cols,rows,partial,count:t.blocks ? t.count : rows.length,...(t.blocks ? {blocks:t.blocks} : {})});
	}
	// Counts include every transferred block, but never retained rows.
	const sent = tables.reduce((n,t)=>n+t.count,0);
	if (!Number.isSafeInteger(sent) || sent > maxRows) throw new ReaderBudgetError('patch-rows');
	const optionsSlot = image.tables.findIndex(t => t.name === 'wp_options');
	return { version:current, base:version?.id, full, schema:full ? image.schema : [], tables, optionsSlot };
}

export function install(storage, patch, trace) {
	const db = storage.sql;
	storage.transactionSync(() => {
		trace?.('validate',0);
		const prior = storage.kv.get('pf-reader-version');
		if (patch.base !== prior?.id || (!patch.full && (!prior || prior.schemaId !== patch.version.schemaId ||
			prior.revisions.length !== patch.version.revisions.length))) throw new Error('wrong reader base');
		let sent = 0;
		for (const [i,rev] of patch.version.revisions.entries()) {
			if (!patch.full && prior.revisions[i] === rev) continue;
			const t = patch.tables[sent++];
			if (!t || t.slot !== i || (patch.full && t.partial) || (t.blocks && t.partial && !t.keep) ||
				(t.keep && (!t.partial || !t.blocks || !rangeTables.has(t.name) ||
					!equal(t.keep,matchingRange(prior,patch.version,i)) || blockRevision(t.blocks)!==t.wire)) ||
				(!t.blocks && t.rows.length !== t.count)) throw new Error('incomplete reader table');
		}
		if (sent !== patch.tables.length) throw new Error('unexpected reader table');
		if (patch.full) {
			trace?.('drop',0);
			for (const [type,name] of catalog(db)) if (type === 'table') db.exec('DROP TABLE ' + quote(name));
			for (const [type,,sql] of patch.schema) if (type === 'table') db.exec(sql);
		}
		for (const {slot,name,cols,rows,partial,blocks,count,keep,sourceCount} of patch.tables) {
			if (count>1000) trace?.('load',count);
			const table = quote(name);
			if (keep) {
				const group = prior.ranges[slot].slice(...keep);
				const lo = group[0][0], hi = group.at(-1)[1];
				if (!Number.isSafeInteger(lo) || !Number.isSafeInteger(hi) || lo > hi ||
					count + group.reduce((n,r)=>n+r[2],0) !== sourceCount) throw new Error('incomplete reader range');
				db.exec('DELETE FROM '+table+' WHERE _rowid_<?',lo);
				db.exec('DELETE FROM '+table+' WHERE _rowid_>?',hi);
			} else if (partial) {
				for (const row of rows) db.exec('DELETE FROM '+table+' WHERE _rowid_=?',row[0]);
			} else if (!patch.full) db.exec('DELETE FROM ' + table);
			// Keep the statement below the binding ceiling. All pages, the
			// indexes and the new reader version still share one transaction.
			const sql = 'INSERT OR ABORT INTO ' + table + '(_rowid_,' + cols.map(quote).join(',') + ') VALUES';
			// Use a single bound JSON page only for exact scalars. Floats,
			// blobs and embedded NULs stay on the direct binding path.
			const bulk = sql.slice(0,-6)+'SELECT '+Array.from({length:cols.length+1},
				(_,i)=>"json_extract(value,'$["+i+"]')").join(',')+' FROM json_each(?)';
			const tuple = '(?' + ',?'.repeat(cols.length) + ')';
			const batch = Math.max(1,Math.min(32,Math.floor(96/(cols.length+1))));
			const statement = sql + tuple + (','+tuple).repeat(batch-1);
			function insertPage(page) {
				if (!Array.isArray(page)) throw new Error('incomplete reader table');
				if (blocks && page.length >= 16 && cols.length < 32 &&
					page.every(row=>Array.isArray(row) && row.length===cols.length+1 &&
						Number.isSafeInteger(row[0]) && row.every(v=>v===null || Number.isSafeInteger(v) ||
							(typeof v==='string' && !v.includes('\0'))))) {
					db.exec(bulk,JSON.stringify(page));
					return;
				}
				for (let i=0;i<page.length;i+=batch) {
					const n = Math.min(batch,page.length-i);
					const params = [];
					for (let j=i;j<i+n;j++) {
						const row = page[j];
						if (!Array.isArray(row) || row.length !== cols.length+1 || !Number.isSafeInteger(row[0]))
							throw new Error('incomplete reader row');
						params.push(...row);
					}
					db.exec(n===batch ? statement : sql+tuple+(','+tuple).repeat(n-1),...params);
				}
			}
			if (blocks) {
				let seen = 0;
				for (const block of blocks) {
					const page = unpack(block);
					insertPage(page);
					seen += page.length;
				}
				if (seen !== count) throw new Error('incomplete reader table');
			} else insertPage(rows);
		}
		trace?.('indexes',0);
		if (patch.full) for (const [type,,sql] of patch.schema) if (type === 'index') db.exec(sql);
		trace?.('publish',0);
		storage.kv.put('pf-reader-version',patch.version);
	});
}

// Requests from different replicas can wait behind the same writer. Close
// admission before observing SQLite. Each caller still gets its own delta.
export async function observe(object, version, schedule, snapshot, live = () => true) {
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
			// After a reset, allocating a full image before PHP has booted can
			// exhaust the isolate during the first write. Check at lock grant,
			// not at admission. Let the gateway run this GET on the primary.
			if (!live()) return {fallback:'cold-primary'};
			const image = snapshot();
			batch.captureMs = Date.now() - batch.start;
			return image;
		}));
	}
	try {
		const image = await batch.pending;
		if (!image) return null;
		if (image.fallback) return image;
		try {
			return {...delta(image,version), joined, waitMs:batch.start-arrived, captureMs:batch.captureMs};
		} catch (error) {
			// A cold reader can be over budget while its peers can sync.
			if (error instanceof ReaderBudgetError) return {fallback:error.reason};
			throw error;
		}
	} finally {
		if (object.pendingSnapshot === batch) object.pendingSnapshot = null;
	}
}

// WordPress stores missing option names in notoptions. Throwing that away
// after an unrelated post edit forces one SELECT per missing name. Reuse
// option hits and misses only on the same schema and options generation.
// A scheduler tick can change several bookkeeping tables at once.
// Only retain options when their actual revision also proves them current.
function schedulerTable(name) {
	return /^wp_actionscheduler_(?:actions|claims|groups|logs)$/.test(name);
}
export function nextCache(object, base, patch) {
	const old = object.readerCache;
	if (old && object.cachedImage === patch.version.id && !patch.full) return old;
	const cache = {objectCache:new Map(), objectCacheBytes:0};
	if (!old || !base || object.cachedImage !== base.id || patch.full ||
		!patch.tables.length || patch.tables.some(t=>t.name !== 'wp_posts' && !schedulerTable(t.name))) return cache;
	const slot = patch.optionsSlot;
	const generation = base.revisions?.[slot];
	const optionsUnchanged = Number.isInteger(slot) && slot >= 0 && generation &&
		base.schemaId && base.schemaId === patch.version.schemaId && generation === patch.version.revisions?.[slot];
	if (!optionsUnchanged && (patch.tables.length !== 1 || patch.tables[0].name !== 'wp_posts')) return cache;
	// Only core row caches. Never carry computed products, query results or
	// arbitrary plugin groups across a generation. An ID alias must match
	// every touched row before retaining even an unrelated post.
	const posts = patch.tables.find(t=>t.name==='wp_posts');
	// A retained block range does not enumerate changed IDs. Drop all
	// post entries unless the patch supplies explicit replacement rows.
	const ids = posts?.partial && !posts.blocks && posts.cols?.[0]==='ID' &&
		posts.rows.every(r=>Number.isSafeInteger(r[0]) && r[0]===r[1]) ? new Set(posts.rows.map(r=>String(r[0]))) : null;
	const now = Date.now();
	for (const [key,entry] of old.objectCache) {
		if (!entry || !(entry.n > 0) || (entry.exp && entry.exp <= now)) continue;
		const raw = optionsUnchanged && (/^(?:post_meta|terms|product_(?:cat|type|brand|visibility|tag|shipping_class)_relationships|pos_product_visibility_relationships)\0[1-9][0-9]*$/.test(key) ||
			key === 'taxes\0tax-rate-classes' ||
			(ids && /^posts\0[1-9][0-9]*$/.test(key) && !ids.has(key.slice(6))));
		if (!raw && key !== 'options\0alloptions' &&
			!(optionsUnchanged && /^options\0(?!_(?:site_)?transient_)[^\0]+$/.test(key))) continue;
		cache.objectCache.set(key,entry);
		cache.objectCacheBytes += entry.n;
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

// Keep classifications bounded. SQL, bind values and request data must
// never flow through a log line or a response header.
export function refusalReason(m) {
	if (typeof m.sql !== 'string') return m.http ? 'network' : 'effect';
	if (/^\s*REPLACE\s+INTO\s+[`"]?wp_options[`"]?\s*\(/i.test(m.sql) &&
		/'_site_transient_timeout_wp_theme_files_patterns-[a-f0-9]{32}'/.test(m.sql)) return 'pattern-refresh';
	return /^\s*(?:INSERT|UPDATE|DELETE|REPLACE)\b/i.test(m.sql) ? 'write' : 'sql';
}

function refuse(env, fallback) {
	// A deliberate PHP refusal proves this reader booted and can clear a
	// recovery probe. The gateway needs that bounded reason even without the
	// trial response headers; every other fallback keeps its old contract.
	return env.DOSQL_READER_METRICS === 'on' || fallback === 'write' || fallback === 'pattern-refresh' ||
		fallback === 'unsupported-schema' || fallback === 'primary-busy' ? {fallback} : null;
}

// A hibernated reader remembers names, never option values or an absence.
// Learn only simple option lookups made by the single-site SQLite driver.
// This is a bounded performance hint, never a substitute for the installed DB.
const hintKey = 'pf-reader-option-names';
const missesKey = 'options\0notoptions';
const simpleName = /^(?!_(?:site_)?transient_)[A-Za-z_][A-Za-z_0-9-]{0,95}$/;
export function learnOption(guard,sql) {
	if (!guard.names || guard.names.size >= 80 || typeof sql !== 'string' || sql.length > 220) return;
	const name = /^SELECT `option_value` FROM `wp_options` WHERE `option_name` = '([^']+)' LIMIT 1$/.exec(sql)?.[1];
	if (name && simpleName.test(name)) guard.names.add(name);
}

export function primeMissing(storage,cache,names) {
	if (!names.size || cache.objectCache.has(missesKey)) return 0;
	// Test each name against the column itself, respecting SQLite collation.
	// An IN query returning differently cased names would be ambiguous.
	const missing = [...storage.sql.exec(
		'SELECT h.value FROM json_each(?) h WHERE NOT EXISTS (SELECT 1 FROM wp_options o WHERE o.option_name=h.value)',
		JSON.stringify([...names])).raw()];
	if (missing.length) {
		// Only ASCII identifiers and literal booleans enter PHP serialization.
		let body = '';
		for (const [name] of missing) {
			if (typeof name !== 'string' || !simpleName.test(name) || !names.has(name)) throw new Error('invalid option hint');
			body += 's:'+name.length+':"'+name+'";b:1;';
		}
		const v = btoa('a:'+missing.length+':{'+body+'}');
		const n = missesKey.length + v.length;
		cache.objectCache.set(missesKey,{v,exp:0,n});
		cache.objectCacheBytes += n;
	}
	return 1;
}

export async function serveReader(object, request, handle, isolateId = null, canAttempt = null) {
	const {env,ctx} = object;
	const count = readerCount(env);
	if (!count || !eligible(request) || ctx.id.equals(env.PHP_RUNTIME.idFromName('php-0'))) return null;
	// A co-resident warm primary wins. This read-only hint avoids an image RPC
	// and install that would end in a known gate refusal. Admission is checked
	// again at PHP start because ownership can change after this check.
	const busy = reason => ({fallback:'isolate-busy', ...(isolateId ? {isolate:isolateId} : {}),
		...(reason ? {gateReason:reason} : {})});
	const refused = reason => {
		const answer = refuse(env, reason);
		return answer && isolateId ? {...answer, isolate:isolateId} : answer;
	};
	if (canAttempt) {
		const reason = canAttempt();
		if (reason) return busy(reason);
	}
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
		if (object.waitingReaders === batch) object.waitingReaders = null;
		if (canAttempt) {
			const reason = canAttempt();
			if (reason) return busy(reason);
		}
		const begin = Date.now();
		const shared = !!batch.version;
		let patch, version;
		if (shared) {
			patch = {version:batch.version, tables:[]};
		} else {
			version = ctx.storage.kv.get('pf-reader-version');
			const primary = env.PHP_RUNTIME.get(env.PHP_RUNTIME.idFromName('php-0'), env.PHP_LOCATION ? {locationHint:env.PHP_LOCATION} : undefined);
			patch = await primary.committedImage(version?.ranges ? {...version,acceptRanges:true,acceptStoreRanges:true} : version);
			if (!patch) return refused('image-unavailable');
			if (patch.fallback) return refused(patch.fallback);
			if (patch.full || patch.tables.length || patch.version.id !== version?.id) install(ctx.storage,patch,
				env.LOCAL_FRAME_TEST === 'on' && patch.full ? (phase,depth)=>console.log(JSON.stringify({m:'replica',event:'install',phase,depth})) : undefined);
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
		let primed = 0, priorNames = 0;
		if (env.DOSQL_READER_PRIME === 'on' && env.OBJECT_CACHE === 'on') {
			const saved = object.optionNames ?? ctx.storage.kv.get(hintKey);
			guard.names = new Set(Array.isArray(saved) ? saved.slice(0,80).filter(v=>typeof v === 'string' && simpleName.test(v)) : []);
			priorNames = guard.names.size;
			primed = primeMissing(ctx.storage,cache,guard.names);
		}
		const tables = patch.tables.length;
		const metrics = {shared,retained,primed,
			postsFull:patch.tables.some(t=>t.name === 'wp_posts' && !t.partial),
			// Bounded classifications only. Never disclose plugin table names.
			changes:patch.tables.reduce((bits,t)=>bits | (t.name === 'wp_posts' ? 1 :
				t.name === 'wp_options' ? 2 : schedulerTable(t.name) ? 4 : 8),0),
			joined:!!patch.joined,primaryWait:patch.waitMs ?? 0,capture:patch.captureMs ?? 0,
			queue:begin-arrival,sync:ready-begin,rows:patch.tables.reduce((n,t)=>n+(t.count ?? t.rows.length),0),
			partial:patch.tables.filter(t=>t.partial).length,
			saved:patch.tables.reduce((n,t)=>n+(t.keep ? t.sourceCount-t.count : 0),0)};
		// SQLite now owns the rows. A cold PHP boot must not hold the RPC body.
		patch = null;
		rendering.set(ctx.storage.sql,guard);
		const response = await handle({ctx, env:{...env, DOSQL_READER_TURN:true, OBJECT_CACHE:env.OBJECT_CACHE === 'on' ? 'on' : 'off',
			OBJECT_CACHE_L2:'off', REAL_TRANSACTIONS:'off', REQUEST_FRAMES:'off'}});
		if (guard.refused || !(guard.queries || guard.hits) || response.status !== 200 || response.headers.has('set-cookie')) {
			// The boot gate says this actor could not allocate another PHP heap in
			// its isolate. Tell the gateway even when trial metrics are off, so it
			// can use another reader instead of repeating this refused boot.
			const bootRefused = response.status === 503 && response.headers.get('x-runtime-wait') === 'retired-resident';
			const isolateRefused = response.status === 503 && response.headers.get('x-runtime-wait') === 'isolate-busy';
			await response.body?.cancel();
			if (bootRefused) return {fallback:'boot-refused', ...(isolateId ? {isolate:isolateId} : {})};
			if (isolateRefused) return {fallback:'isolate-busy', ...(isolateId ? {isolate:isolateId} : {})};
			return refused(guard.refused || (response.status !== 200 ? 'status' :
				response.headers.has('set-cookie') ? 'cookie' : 'no-read'));
		}
		if (guard.names) {
			object.optionNames = [...guard.names];
			if (guard.names.size > priorNames) ctx.storage.kv.put(hintKey,object.optionNames);
		}
		object.readerCache = cache;
		object.cachedImage = guard.version;
		return {response, version:guard.version, tables, queries:guard.queries+primed,
			...(isolateId ? {isolate:isolateId} : {}),
			metrics:{...metrics,render:Date.now()-ready,calls:guard.calls,hits:guard.hits}};
	} finally {
		rendering.delete(ctx.storage.sql);
		release();
	}
}

// A reader's memory reset can recur on every request while the other reader
// objects are healthy. This is a gateway-isolate hint, never a readable image
// or a claim about Cloudflare placement. A cold or absent hint is safe because
// each selected reader observes the primary's committed image before PHP runs.
export function createReaderPool(now = Date.now, cooldownMs = 30000, maxSites = 64, leaseMs = 30000) {
	const sites = new Map();
	function stateFor(site) {
		let state = sites.get(site);
		if (state) sites.delete(site);
		else state = { pending:new Uint32Array(16), until:new Float64Array(16), probing:new Uint8Array(16), failures:new Uint8Array(16), generation:new Uint32Array(16), lastSuccess:new Float64Array(16), successOrder:0, leases:new Set(), nextExpiry:Infinity, next:0 };
		sites.set(site,state);
		if (sites.size > maxSites) sites.delete(sites.keys().next().value);
		return state;
	}
	return {
		take(count, site = '') {
			if (!Number.isSafeInteger(count) || count < 1 || count > 16) return null;
			const state = stateFor(site);
			const time = now();
			// A disconnected client can cancel a request before its finally block
			// runs. Reclaim abandoned leases when this gateway next serves traffic.
			if (time >= state.nextExpiry) {
				state.nextExpiry = Infinity;
				for (const lease of state.leases) {
					if (lease.deadline <= time) lease.expire();
					else state.nextExpiry = Math.min(state.nextExpiry, lease.deadline);
				}
			}
			let index = -1;
			for (let offset = 0; offset < count; offset++) {
				const candidate = (state.next + offset) % count;
				if (state.probing[candidate] || state.until[candidate] > time) continue;
				if (index < 0 || state.pending[candidate] < state.pending[index] ||
					(state.pending[candidate] === state.pending[index] && state.lastSuccess[candidate] > state.lastSuccess[index])) index = candidate;
			}
			if (index < 0) return null;
			state.next = index + 1;
			state.pending[index]++;
			const probe = state.until[index] !== 0;
			const generation = state.generation[index];
			if (probe) state.probing[index] = 1;
			const lease = { index, deadline:time + leaseMs, expired:false, released:false,
			expire() {
				if (lease.released || lease.expired) return;
				lease.expired = true;
				state.leases.delete(lease);
				state.pending[index]--;
				try { console.log(JSON.stringify({ m:'replica', event:'lease-expired', reader:index, probe })); } catch { /* diagnostics never block routing */ }
				// A client disconnect can cancel the RPC without running finally.
				// Treat its expired probe as one failed attempt, with a capped rest.
				// A late reply from this generation cannot undo the next probe.
				if (probe && generation === state.generation[index]) {
					state.lastSuccess[index] = 0;
					state.failures[index] = Math.min(3, state.failures[index] + 1);
					// A quiet gateway may sweep long after the deadline. Rest from
					// the deadline so its first later visitor is not penalized.
					state.until[index] = lease.deadline + cooldownMs * (2 ** (state.failures[index] - 1));
					state.probing[index] = 0;
					state.generation[index]++;
				}
			}, release(outcome) {
				if (lease.released) return;
				lease.released = true;
				if (!lease.expired) {
					state.leases.delete(lease);
					state.pending[index]--;
				}
				// A reset can return for every request that was already in flight.
				// Count the first reply once; a late reply from that attempt cannot
				// change the cooldown or the result of a later recovery probe.
				if (generation !== state.generation[index]) return;
				// An ordinary slow read says nothing about reader health merely
				// because it crossed the bookkeeping deadline. A later real reset
				// still counts; a recovered probe clears its exclusion below.
				if (lease.expired && !probe && !['memory-reset','boot-refused','storage-reset','success'].includes(outcome)) return;
				if (probe && outcome === 'cold-primary') {
					state.until[index] = 0;
					state.probing[index] = 0;
					state.generation[index]++;
					return;
				}
				if (outcome === 'memory-reset' || outcome === 'boot-refused' || outcome === 'storage-reset' ||
					(probe && !['success','write','pattern-refresh'].includes(outcome))) {
					state.lastSuccess[index] = 0;
					state.failures[index] = Math.min(3, state.failures[index] + 1);
					state.until[index] = now() + cooldownMs * (2 ** (state.failures[index] - 1));
					state.probing[index] = 0;
					state.generation[index]++;
				} else if (probe) {
					if (outcome === 'success') state.lastSuccess[index] = ++state.successOrder;
					state.failures[index] = 0;
					state.until[index] = 0;
					state.probing[index] = 0;
					state.generation[index]++;
				} else if (outcome === 'success' && state.failures[index]) {
					state.lastSuccess[index] = ++state.successOrder;
					// A cold primary can end a probe before this reader renders.
					// Once it serves a later page, the old failure streak is over.
					state.failures[index] = 0;
				} else if (outcome === 'success') {
					state.lastSuccess[index] = ++state.successOrder;
				}
			} };
			state.leases.add(lease);
			state.nextExpiry = Math.min(state.nextExpiry, lease.deadline);
			return lease;
		},
	};
}

// Per gateway isolate; a bounded site key keeps one shop's failure from
// suppressing the same reader index on another WfP shop.
const readerPool = createReaderPool();
export const takeReader = (count, site) => readerPool.take(count, site);

// An abrupt Durable Object reset may reuse an isolate without calling the
// planned eviction path. Remember only a weak, one-shot retirement callback
// for the same object. Never retain an actor, reuse a PHP instance or expose
// the previous engine to requests. Reader objects may be constructed between
// two instances of the primary, so keep a bounded weak entry per object.
export function previousRetirement(pool,id,retire) {
	if (typeof WeakRef !== 'function') return;
	const entries = pool.retirements ??= new Map();
	const previous = entries.get(id);
	entries.delete(id);
	entries.set(id, new WeakRef(retire));
	// Sixteen readers plus the primary, cron and purge objects can be live in
	// one isolate. Evicting the primary's weak callback loses its safe handoff.
	if (entries.size > 32) entries.delete(entries.keys().next().value);
	const fn = previous?.deref();
	if (fn && fn !== retire) return fn;
}
