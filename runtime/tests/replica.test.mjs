import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import test from 'node:test';
import { capture, delta, install, catalog, discardReplicaJournalIfPresent, readerCount, readerIndex, createReaderPool, previousRetirement, eligible, readerQuery } from '../replica.mjs';

test('retirement registry keeps the primary alongside all sixteen readers', () => {
	if (typeof WeakRef !== 'function') return;
	const pool = {};
	const primary = () => {};
	previousRetirement(pool, 'php-0', primary);
	for (let i = 0; i < 16; i++) previousRetirement(pool, 'pf-reader-' + i, () => {});
	assert.equal(previousRetirement(pool, 'php-0', () => {}), primary);
});

test('reader index identifies only configured reader object IDs', () => {
	const env = { DB_IN_DO:'on', PHP_IN_DO:'on', REQUEST_FRAMES:'on', DOSQL_READERS:'4',
		PHP_RUNTIME:{ idFromName:name => name } };
	const id = name => ({ equals:other => name === other });
	assert.equal(readerIndex(env, id('pf-reader-0')), 0);
	assert.equal(readerIndex(env, id('pf-reader-3')), 3);
	assert.equal(readerIndex(env, id('pf-reader-4')), -1);
	assert.equal(readerIndex(env, id('php-0')), -1);
	assert.equal(readerIndex({...env, DOSQL_READERS:'0'}, id('pf-reader-0')), -1);
});

class MapStorage extends Map { put(k,v) { this.set(k,v); } }
function store() {
 const db = new DatabaseSync(':memory:');
 return {kv:new MapStorage(),sql:{exec(sql,...p) {
  const stmt=db.prepare(sql);
  stmt.setReturnArrays(true);
  const rows=stmt.all(...p);
  // Main's bridge consumes raw() as an iterator for count queries.
  let cursor=0;
  Object.defineProperty(rows,'next',{value:()=>cursor<rows.length ? {value:rows[cursor++],done:false} : {value:undefined,done:true}});
  return { columnNames:stmt.columns().map(c=>c.name), raw:()=>rows, toArray:()=>rows, one:()=>rows[0] };
 }}, transactionSync(fn) {
  db.exec('BEGIN');
  try { fn(); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; }
 }};
}

test('committed rows, blobs, deletes, schema and stale base', () => {
 const a=store(), b=store();
 const q=(sql,...p)=>a.sql.exec(sql,...p);
 q('CREATE TABLE t(id INTEGER PRIMARY KEY, data BLOB)');
 q('CREATE TABLE other(v TEXT)');
 q('CREATE UNIQUE INDEX idx ON other(v)');
 q("INSERT INTO other(rowid,v) VALUES(8,'x')");
 q("INSERT INTO t VALUES(1,x'ff00'),(2,NULL)");
 let v=capture(a.sql);
 install(b,delta(v,null));
 assert.deepEqual(b.sql.exec('SELECT rowid,v FROM other').raw(),[[8,'x']]);
 assert.deepEqual(b.sql.exec('SELECT * FROM t').raw(),q('SELECT * FROM t').raw());
 q('BEGIN'); q('DELETE FROM t'); q('ROLLBACK');
 assert.equal(capture(a.sql,v).version,v.version);
 q('DELETE FROM t WHERE id=1'); q("UPDATE t SET data=x'0011'"); q("INSERT INTO t VALUES(3,'aa')");
 const next=capture(a.sql,v);
 const patch=delta(next,v.version);
 assert.equal(patch.tables.length,1);
 assert.throws(()=>install(b,{...patch,tables:[...patch.tables,{name:'missing',rows:[]}]}));
 assert.deepEqual(b.kv.get('pf-reader-version'),v.version);
 assert.equal(b.sql.exec('SELECT id FROM t').raw()[0][0],1);
 install(b,patch);
 assert.deepEqual(b.sql.exec('SELECT * FROM t').raw(),q('SELECT * FROM t').raw());
 q('ALTER TABLE t ADD COLUMN c TEXT'); q('DROP TABLE other');
 const newer=capture(a.sql,next);
 assert(delta(newer,v.version).full);
 assert.throws(()=>install(b,delta(newer,v.version)),/base/);
 install(b,delta(newer,next.version));
 assert.throws(()=>b.sql.exec('SELECT * FROM other'));
 assert.deepEqual(b.sql.exec('SELECT * FROM t').raw(),q('SELECT * FROM t').raw());
 q('CREATE TABLE _wp_undo_state(id INTEGER PRIMARY KEY, active INTEGER)');
 q('INSERT INTO _wp_undo_state VALUES(1,1)');
 assert.throws(()=>capture(a.sql,newer),/active/);
});
test('anonymous reads only, never execute ambiguous SQL',()=>{
 const env={DB_IN_DO:'on',PHP_IN_DO:'on',REQUEST_FRAMES:'on',DOSQL_READERS:'4'};
 assert.equal(readerCount(env),4);
 for(const n of ['0','-1','2.2','17','4oops']) assert.equal(readerCount({...env,DOSQL_READERS:n}),0);
 const req=(path,headers={},method='GET')=>new Request('https://example.org'+path,{headers,method});
 assert(eligible(req('/')));
 assert(eligible(req('/'),false));
 assert(!eligible(req('/'),true));
 assert(eligible(req('/wp-json/wp/v2/posts'),true));
 assert(eligible(req('/wp-json/wc/store/v1/products/7'),true));
 for(const r of [req('/wp-admin/'),req('/?preview=1'),req('/',{cookie:'a=b'}),req('/',{authorization:'test'}),req('/',{},'POST')]) assert(!eligible(r));
 assert(readerQuery('SELECT * FROM t'));
 for(const sql of ['DELETE FROM t','SELECT 1; DELETE FROM t','PRAGMA writable_schema=1','WITH t AS (SELECT 1) DELETE FROM x']) assert(!readerQuery(sql));
});

test('lagged and restarted readers recover even if a full rebuild failed after dropping tables',()=>{
 const a=store(),b=store();
 a.sql.exec('CREATE TABLE t(v TEXT)');
 a.sql.exec("INSERT INTO t VALUES('first')");
 const first=capture(a.sql);
 install(b,delta(first,null));
 a.sql.exec("UPDATE t SET v='second'");
 const second=capture(a.sql,first);
 a.sql.exec("UPDATE t SET v='third'");
 const third=capture(a.sql,second);
 const gap=delta(third,first.version);
 assert.equal(gap.full,false);
 assert.equal(gap.tables.length,1);
 assert(delta(third,'old-format').full);
 const rebuild=delta(third,{...first.version,schemaId:'outdated'});
 assert.throws(()=>install(b,{...rebuild,schema:[...rebuild.schema,['index','broken','CREATE INDEX broken ON missing(v)']]}));
 assert.deepEqual(b.sql.exec('SELECT v FROM t').raw(),[['first']]);
 install(b,gap);
 assert.deepEqual(b.sql.exec('SELECT v FROM t').raw(),[['third']]);
 const restart=capture(a.sql);
 assert.notEqual(restart.version,third.version);
 assert(delta(restart,third.version).full);
 assert.deepEqual(delta(restart,restart.version).tables,[]);
});
test('unsafe sources refuse publication and recover after the hold clears',()=>{
 for(const [sql,why] of [
  ['CREATE TABLE t(_rowid_ TEXT)',/shadowed/],
  ['CREATE TABLE t(i PRIMARY KEY) WITHOUT ROWID',/unsupported/],
  ['CREATE VIEW v AS SELECT 1',/unsupported/],
  ['CREATE TABLE t(v INTEGER);INSERT INTO t VALUES(9007199254740992)',/integer|too large|range/i],
  ['CREATE TABLE t(v);INSERT INTO t VALUES(zeroblob(4194305))',/budget/],
  ['CREATE TABLE t(v);WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<20001) INSERT INTO t SELECT i FROM n',/budget/]
 ]){
  const a=store();
  for(const statement of sql.split(';'))a.sql.exec(statement);
  assert.throws(()=>capture(a.sql),why);
 }
 const a=store();
 a.sql.exec('CREATE TABLE _wp_plugin_hold(v)');
 a.sql.exec('INSERT INTO _wp_plugin_hold VALUES(1)');
 assert.throws(()=>capture(a.sql),/hold/);
 a.sql.exec('DELETE FROM _wp_plugin_hold');
 assert.deepEqual(capture(a.sql).tables,[]);
});

test('main undo indexes are excluded from the reader catalog and image', () => {
	const a=store(), b=store();
	a.sql.exec('CREATE TABLE _wp_undo_state(id INTEGER PRIMARY KEY,active INTEGER)');
	a.sql.exec('INSERT INTO _wp_undo_state VALUES(1,0)');
	a.sql.exec('CREATE TABLE _wp_undo(slot INTEGER)');
	a.sql.exec('CREATE INDEX _wp_undo_slot ON _wp_undo(slot)');
	a.sql.exec('CREATE TABLE wp_posts(ID INTEGER PRIMARY KEY,title TEXT)');
	a.sql.exec("INSERT INTO wp_posts VALUES(1,'post')");
	assert.deepEqual(catalog(a.sql).map(([,name])=>name),['wp_posts']);
	install(b,delta(capture(a.sql),null));
	assert.deepEqual(b.sql.exec('SELECT * FROM wp_posts').raw(),[[1,'post']]);
});

test('quoted foreign keys and short generated columns refuse reader capture', () => {
	for (const reference of ['REFERENCES p(id)','REFERENCES `p`(id)','REFERENCES "p"(id)','REFERENCES"p"(id)']) {
		const a=store();
		a.sql.exec('CREATE TABLE p(id INTEGER PRIMARY KEY)');
		a.sql.exec('CREATE TABLE c(id INTEGER PRIMARY KEY,pid INTEGER '+reference+')');
		assert.throws(()=>capture(a.sql),UnsupportedReaderSchemaError,reference);
	}
	for (const column of ['b AS (a+1)','b INTEGER GENERATED ALWAYS AS (a+1) STORED']) {
		const a=store();
		a.sql.exec('CREATE TABLE t(a INTEGER,'+column+')');
		assert.throws(()=>capture(a.sql),UnsupportedReaderSchemaError,column);
	}
});

test('unsupported schema backs off without scanning and gives a fixed primary fallback', async () => {
	const state={image:{id:'old'}}, calls=[];
	let time=100;
	const now=()=>time;
	const unsupported=()=>{ calls.push(time); throw new UnsupportedReaderSchemaError(); };
	assert.equal(new UnsupportedReaderSchemaError().code,'unsupported-schema');
	assert.throws(()=>refreshImage(state,unsupported,now),UnsupportedReaderSchemaError);
	assert.equal(state.image,null);
	for (time of [100,101,30099])
		assert.deepEqual(refreshImage(state,unsupported,now),{fallback:'unsupported-schema'});
	assert.deepEqual(calls,[100]);
	time=30100;
	assert.deepEqual(refreshImage(state,()=>({id:'repaired'}),now),{id:'repaired'});
	assert.equal(state.unsupportedAt,undefined);
	const {serveReader}=await import('../replica.mjs');
	const b=store();
	const primary={committedImage:()=>({fallback:'unsupported-schema'})};
	const object={env:{DB_IN_DO:'on',PHP_IN_DO:'on',REQUEST_FRAMES:'on',DOSQL_READERS:'1',
		PHP_RUNTIME:{idFromName:n=>n,get:()=>primary}},ctx:{storage:b,id:{equals:()=>false}}};
	const result=await serveReader(object,new Request('https://example.org/'),()=>{throw Error('should not render');});
	assert.deepEqual(result,{fallback:'unsupported-schema'});
	const a=store();
	a.sql.exec('CREATE TABLE wp_posts(ID INTEGER PRIMARY KEY)');
	capture(a.sql);
	assert.equal(a.sql.exec("SELECT count(*) FROM sqlite_master WHERE name='_wp_replica_dirty'").one()[0],1);
	a.sql.exec('CREATE TABLE p(id INTEGER PRIMARY KEY)');
	a.sql.exec('CREATE TABLE c(pid INTEGER REFERENCES "p"(id))');
	assert.throws(()=>capture(a.sql),UnsupportedReaderSchemaError);
	const transactionSync=a.transactionSync.bind(a);
	let cleanups=0;
	a.transactionSync=fn=>{ cleanups++; return transactionSync(fn); };
	assert.equal(discardReplicaJournalIfPresent(a),true);
	assert.equal(discardReplicaJournalIfPresent(a),false);
	assert.equal(cleanups,1);
	assert.equal(a.sql.exec("SELECT count(*) FROM sqlite_master WHERE name GLOB '_wp_replica_watch_*' OR name='_wp_replica_dirty'").one()[0],0);
});

test('a colliding journal is preserved while reader capture backs off', () => {
	const a=store();
	a.sql.exec('CREATE TABLE wp_posts(id INTEGER)');
	a.sql.exec('CREATE TABLE _wp_replica_dirty(owner TEXT)');
	a.sql.exec("INSERT INTO _wp_replica_dirty VALUES('site-data')");
	const state={};
	let scans=0;
	const snapshot=()=>{ scans++; return capture(a.sql); };
	assert.throws(()=>refreshImage(state,snapshot,()=>100),UnsupportedReaderSchemaError);
	assert.deepEqual(refreshImage(state,snapshot,()=>101),{fallback:'unsupported-schema'});
	assert.equal(scans,1);
	assert.throws(()=>discardReplicaJournalIfPresent(a),UnsupportedReaderSchemaError);
	assert.deepEqual(a.sql.exec('SELECT owner FROM _wp_replica_dirty').raw(),[['site-data']]);
});

test('fixed reader value faults back off for thirty seconds', () => {
	function expectBackoff(a, expected, previous, compact=false) {
		const state={};
		let time=100, scans=0;
		const snapshot=()=>{ scans++; return capture(a.sql,previous,compact); };
		const now=()=>time;
		assert.throws(()=>refreshImage(state,snapshot,now), error =>
			error instanceof UnsupportedReaderSchemaError && error.message === expected);
		for (time of [101,30099])
			assert.deepEqual(refreshImage(state,snapshot,now),{fallback:'unsupported-schema'});
		assert.equal(scans,1);
		time=30100;
		assert.throws(()=>refreshImage(state,snapshot,now),UnsupportedReaderSchemaError);
		assert.equal(scans,2);
	}
	const integer=store();
	integer.sql.exec('CREATE TABLE t(v INTEGER)');
	integer.sql.exec('INSERT INTO t VALUES(1)');
	// SQLite adapters differ in whether they reject this value before scan.
	// Make the scan receive the unsafe JS number to exercise our own guard.
	const execute=integer.sql.exec;
	integer.sql.exec=(sql,...args)=>sql === 'SELECT _rowid_,* FROM "t" ORDER BY _rowid_' ?
		{raw:()=>[[1,9007199254740992]]} : execute(sql,...args);
	expectBackoff(integer,'unsafe integer');
	const block=store();
	block.sql.exec('CREATE TABLE t(v)');
	block.sql.exec("WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<513) INSERT INTO t SELECT n FROM seq");
	block.sql.exec("INSERT INTO t VALUES(x'01')");
	expectBackoff(block,'unsupported block value',null,true);
	const text=store();
	text.sql.exec('CREATE TABLE t(id INTEGER PRIMARY KEY,v TEXT)');
	text.sql.exec("INSERT INTO t VALUES(1,'valid �')");
	const first=capture(text.sql);
	text.sql.exec("UPDATE t SET v=CAST(x'80' AS TEXT)");
	expectBackoff(text,'lossy reader text',first);
});

test('open imports and transactions retry instead of entering schema backoff', () => {
	for (const setup of [
		"CREATE TABLE _wp_undo_import(loaded INTEGER)",
		"CREATE TABLE _wp_undo_state(id INTEGER,active INTEGER);INSERT INTO _wp_undo_state VALUES(1,1)"
	]) {
		const a=store(),state={};
		for (const statement of setup.split(';')) a.sql.exec(statement);
		let scans=0;
		const snapshot=()=>{ scans++; return capture(a.sql); };
		assert.throws(()=>refreshImage(state,snapshot,()=>100),/active/);
		assert.throws(()=>refreshImage(state,snapshot,()=>101),/active/);
		assert.equal(scans,2);
		assert.equal(state.unsupportedAt,undefined);
	}
});

test('an open multi-part import cannot publish a partial reader image',()=>{
 const a=store(),b=store();
 a.sql.exec('CREATE TABLE wp_wc_orders(id INTEGER PRIMARY KEY)');
 a.sql.exec('INSERT INTO wp_wc_orders VALUES(9)');
 const first=capture(a.sql);
 install(b,delta(first,null));
 // The first committed import part has replaced the table but has not loaded
 // the remaining rows. The import marker and those rows share its transaction.
 a.transactionSync(()=>{
  a.sql.exec('DROP TABLE wp_wc_orders');
  a.sql.exec('CREATE TABLE wp_wc_orders(id INTEGER PRIMARY KEY)');
  a.sql.exec('INSERT INTO wp_wc_orders VALUES(1)');
  a.sql.exec('CREATE TABLE _wp_undo_import(loaded INTEGER NOT NULL)');
  a.sql.exec('INSERT INTO _wp_undo_import VALUES(1)');
 });
 assert.equal(catalog(a.sql).some(([,name])=>name==='_wp_undo_import'),false);
 assert.throws(()=>a.transactionSync(()=>capture(a.sql,first)),/import/i);
 assert.deepEqual(b.sql.exec('SELECT id FROM wp_wc_orders').raw(),[[9]]);
 a.transactionSync(()=>{
  a.sql.exec('INSERT INTO wp_wc_orders VALUES(2),(3)');
  a.sql.exec('DROP TABLE _wp_undo_import');
 });
 install(b,delta(capture(a.sql,first),first.version));
 assert.deepEqual(b.sql.exec('SELECT id FROM wp_wc_orders ORDER BY id').raw(),[[1],[2],[3]]);
});

test('serial reader queue releases after failed sync, refused PHP and a cancelled response', async()=>{
 const {serveReader,rendering,allowMessage}=await import('../replica.mjs');
 const a=store(),b=store();
 a.sql.exec('CREATE TABLE t(v)');
 a.sql.exec('INSERT INTO t VALUES(1)');
 let image=capture(a.sql),fail=true,active=0;
 const primary={committedImage(version){
  assert.equal(active,0);
  if(fail){fail=false;throw Error('offline');}
  return delta(image,version);
 }};
 const object={env:{DB_IN_DO:'on',PHP_IN_DO:'on',REQUEST_FRAMES:'on',DOSQL_READERS:'4',
  PHP_RUNTIME:{idFromName:n=>n,get:()=>primary}},ctx:{storage:b,id:{equals:()=>false}}};
 const render=fn=>serveReader(object,new Request('https://example.org/'),fn);
 const normal=async ({env})=>{
  assert.equal(env.OBJECT_CACHE,'off');
  assert.equal(env.REQUEST_FRAMES,'off');
  assert.equal(active++,0);
  rendering.get(b.sql).queries++;
  await new Promise(resolve=>setTimeout(resolve,2));
  active--;
  return new Response('ok');
 };
 const offline=render(normal);
 const denied=render(()=>{rendering.get(b.sql).refused=true;return new Response('private');});
 const ok=render(normal);
 await assert.rejects(offline,/offline/);
 assert.equal(await denied,null);
 assert.equal(await (await ok).response.text(),'ok');
 for(const headers of [{'set-cookie':'test=1'},{}]){
  assert.equal(await render(()=>{
   if(headers['set-cookie'])rendering.get(b.sql).queries++;
   return new Response('discard',{headers});
  }),null);
 }
 await assert.rejects(render(()=>{throw Error('cancelled');}),/cancelled/);
 assert.equal(rendering.has(b.sql),false);
 a.sql.exec('UPDATE t SET v=2');image=capture(a.sql,image);
 assert.equal((await render(normal)).tables,1);
 assert.equal(b.sql.exec('SELECT v FROM t').one()[0],2);
 for(const m of [{http:{}},{pluginSmtp:{}},{txn:{}},{oc:{}},{sql:'SELECT 1',http:{}},{sql:'DELETE FROM t'}])assert(!allowMessage(m));
 assert(allowMessage({sql:'SELECT ?',params:[1]}));
});

test('point updates never scan other tables and a slow reader gets the changed rows only',()=>{
 const a=store(),b=store(),queries=[];
 const q=a.sql.exec;
 a.sql.exec=(sql,...args)=>{queries.push(sql);return q(sql,...args);};
 q('CREATE TABLE products(id INTEGER PRIMARY KEY, price INTEGER)');
 q('INSERT INTO products VALUES (1,10),(2,20),(3,30)');
 q('CREATE TABLE orders(id INTEGER PRIMARY KEY)');
 const first=capture(a.sql);install(b,delta(first,null));
 queries.length=0;
 q('UPDATE products SET price=15 WHERE id=1');
 const v=capture(a.sql,first);
 q('UPDATE products SET price=25 WHERE id=2');
 const w=capture(a.sql,v);
 assert.deepEqual(queries.filter(s=>s.startsWith('SELECT _rowid_')),Array(2).fill('SELECT _rowid_,* FROM "products" WHERE _rowid_=?'));
 const patch=delta(w,first.version);
 assert.equal(patch.tables.length,1);
 assert.equal(patch.tables[0].partial,true);
 assert.equal(patch.tables[0].rows.length,2);
 install(b,patch);
 assert.deepEqual(b.sql.exec('SELECT * FROM products').raw(),q('SELECT * FROM products').raw());
 q('BEGIN');q('UPDATE products SET price=99');q('ROLLBACK');
 assert.equal(capture(a.sql,w),w);
 q('DROP TABLE products');q('CREATE TABLE products(id INTEGER PRIMARY KEY, price INTEGER)');
 assert(delta(capture(a.sql,w),w.version).full);
});
test('replacement with a secondary unique key cannot leave an implicitly deleted row',()=>{
 const a=store(),b=store(),q=a.sql.exec;
 q('CREATE TABLE p(id INTEGER PRIMARY KEY, sku TEXT UNIQUE)');
 q("INSERT INTO p VALUES(1,'x'),(2,'y')");
 const v=capture(a.sql);install(b,delta(v,null));
 q("UPDATE OR REPLACE p SET sku='x' WHERE id=2");
 install(b,delta(capture(a.sql,v),v.version));
 assert.deepEqual(b.sql.exec('SELECT * FROM p').raw(),[[2,'x']]);
});

test('overlapping reads fill the pool and then prefer the slot that drains',async()=>{
 const {takeReader}=await import('../replica.mjs');
 const busy=Array.from({length:16},()=>takeReader(16));
 assert.equal(new Set(busy.map(t=>t.index)).size,16);
 const spare=busy.splice(5,1)[0];
 spare.release();
 const next=takeReader(16);
 assert.equal(next.index,spare.index);
 next.release();
 for(const t of busy)t.release();
});

test('sequential pages keep a successful reader warm while concurrent pages spread', () => {
	const pool = createReaderPool();
	const first = pool.take(16, 'quiet-shop');
	first.release('success');
	for (let i = 0; i < 32; i++) {
		const next = pool.take(16, 'quiet-shop');
		assert.equal(next.index, first.index, 'a lone visitor should reuse the successful reader');
		next.release('success');
	}
	const wave = Array.from({ length: 16 }, () => pool.take(16, 'quiet-shop'));
	assert.equal(new Set(wave.map(lease => lease.index)).size, 16, 'each busy reader sends the next page to an idle one');
	for (const lease of wave) lease.release('success');
});

test('a reset removes warm affinity until that reader recovers', () => {
	let time = 0;
	const pool = createReaderPool(() => time);
	const first = pool.take(2, 'shop');
	first.release('success');
	pool.take(2, 'shop').release('memory-reset');
	const other = pool.take(2, 'shop');
	assert.notEqual(other.index, first.index);
	other.release('success');
	time = 30000;
	const selected = pool.take(2, 'shop');
	assert.equal(selected.index, other.index, 'the healthy warm reader remains preferred');
	selected.release('success');
});

test('a refused page does not send the next visitor to a cold reader', () => {
	const pool = createReaderPool();
	const first = pool.take(16, 'quiet-shop');
	first.release('success');
	for (const outcome of ['refused', 'pattern-refresh', 'write', 'cold-primary']) {
		const declined = pool.take(16, 'quiet-shop');
		assert.equal(declined.index, first.index);
		declined.release(outcome);
		const next = pool.take(16, 'quiet-shop');
		assert.equal(next.index, first.index, outcome + ' left the PHP warm');
		next.release('success');
	}
});

test('memory reset cools one reader without affecting another site or a queue overload', () => {
	let time = 1000;
	const pool = createReaderPool(() => time);
	const first = pool.take(2, 'site-a');
	first.release('memory-reset');
	const other = pool.take(2, 'site-a');
	assert.notEqual(other.index, first.index);
	other.release('overloaded');
	const again = pool.take(2, 'site-a');
	assert.equal(again.index, other.index);
	again.release();
	const independent = pool.take(2, 'site-b');
	assert.equal(independent.index, first.index);
	independent.release();
});

test('a boot-refused reader cools down but an ordinary status refusal does not', () => {
	let time = 0;
	const pool = createReaderPool(() => time);
	const first = pool.take(1, 'site');
	first.release('boot-refused');
	assert.equal(pool.take(1, 'site'), null);
	time = 30000;
	const probe = pool.take(1, 'site');
	probe.release('status');
	assert.equal(pool.take(1, 'site'), null, 'a failed probe stays cooled');
	time = 90000;
	const recovery = pool.take(1, 'site');
	recovery.release('success');
	const ready = pool.take(1, 'site');
	assert.equal(ready.index, 0);
	ready.release();
	const ordinary = pool.take(1, 'other-site');
	ordinary.release('status');
	const ordinaryAgain = pool.take(1, 'other-site');
	assert.ok(ordinaryAgain, 'ordinary status alone does not cool a reader');
	ordinaryAgain.release();
});

test('unknown probe outcomes keep cooling with a capped backoff', () => {
	for (const outcome of ['overloaded','retryable','exception','storage-reset','status','refused']) {
		let time = 0;
		const pool = createReaderPool(() => time);
		pool.take(1, outcome).release('memory-reset');
		time = 30000;
		pool.take(1, outcome).release(outcome);
		assert.equal(pool.take(1, outcome), null, outcome + ' cleared cooldown');
		time = 90000;
		pool.take(1, outcome).release(outcome);
		assert.equal(pool.take(1, outcome), null, outcome + ' cleared the second cooldown');
		time = 210000;
		pool.take(1, outcome).release('success');
		const recovered = pool.take(1, outcome);
		assert.ok(recovered, outcome + ' did not recover after a good page');
		recovered.release();
	}
});

test('reader distinguishes a boot gate refusal from a general failed page', async () => {
	const { serveReader, rendering } = await import('../replica.mjs');
	const a=store(), b=store();
	a.sql.exec('CREATE TABLE t(v)'); a.sql.exec('INSERT INTO t VALUES(1)');
	const image=capture(a.sql);
	const object={env:{DB_IN_DO:'on',PHP_IN_DO:'on',REQUEST_FRAMES:'on',DOSQL_READERS:'1',
		PHP_RUNTIME:{idFromName:n=>n,get:()=>({committedImage:v=>delta(image,v)})}},
		ctx:{storage:b,id:{equals:()=>false}}};
	const run=headers=>serveReader(object,new Request('https://example.org/'),()=>{
		rendering.get(b.sql).queries++;
		return new Response('busy',{status:503,headers});
	},'isolate-abc');
	assert.deepEqual(await run({'x-runtime-wait':'retired-resident'}),{fallback:'boot-refused',isolate:'isolate-abc'});
	assert.deepEqual(await run({'x-runtime-wait':'isolate-busy'}),
		{fallback:'isolate-busy',isolate:'isolate-abc'});
	assert.equal(await run({}),null);
});

test('a deliberate reader refusal remains visible to the pool with metrics off', async () => {
	const { serveReader, rendering } = await import('../replica.mjs');
	const a=store(), b=store();
	a.sql.exec('CREATE TABLE t(v)'); a.sql.exec('INSERT INTO t VALUES(1)');
	const image=capture(a.sql);
	const object={env:{DB_IN_DO:'on',PHP_IN_DO:'on',REQUEST_FRAMES:'on',DOSQL_READERS:'1',
		PHP_RUNTIME:{idFromName:n=>n,get:()=>({committedImage:v=>delta(image,v)})}},
		ctx:{storage:b,id:{equals:()=>false}}};
	for (const why of ['write','pattern-refresh']) {
		const result=await serveReader(object,new Request('https://example.org/'),()=>{
			rendering.get(b.sql).refused=why;
			return new Response('not served');
		});
		assert.deepEqual(result,{fallback:why});
	}
});

test('a busy primary fallback reaches the gateway with metrics off', async () => {
	const {serveReader}=await import('../replica.mjs');
	const b=store();
	const primary={committedImage:()=>({fallback:'primary-busy'})};
	const object={env:{DB_IN_DO:'on',PHP_IN_DO:'on',REQUEST_FRAMES:'on',DOSQL_READERS:'1',
		PHP_RUNTIME:{idFromName:name=>name,get:()=>primary}},ctx:{storage:b,id:{equals:()=>false}}};
	const result=await serveReader(object,new Request('https://example.org/'),()=>{throw Error('should not render');});
	assert.deepEqual(result,{fallback:'primary-busy'});
});

test('all cooled readers use primary until one bounded recovery probe succeeds', () => {
	let time = 0;
	const pool = createReaderPool(() => time);
	const a = pool.take(1, 'site');
	a.release('memory-reset');
	assert.equal(pool.take(1, 'site'), null);
	time = 30000;
	const probe = pool.take(1, 'site');
	assert.equal(probe.index, a.index);
	assert.equal(pool.take(1, 'site'), null, 'one probe at a time');
	probe.release('success');
	const recovered = pool.take(1, 'site');
	assert.equal(recovered.index, a.index);
	recovered.release();
});

test('a late healthy reply cannot clear a reset and a failed probe restarts cooldown', () => {
	let time = 0;
	const pool = createReaderPool(() => time);
	const first = pool.take(1, 'site');
	const inFlight = pool.take(1, 'site');
	first.release('memory-reset');
	inFlight.release('success');
	assert.equal(pool.take(1, 'site'), null);
	time = 30000;
	const probe = pool.take(1, 'site');
	probe.release('memory-reset');
	assert.equal(pool.take(1, 'site'), null);
	time = 90000;
	const retry = pool.take(1, 'site');
	assert.equal(retry.index, 0);
	retry.release('success');
});

test('one wave of concurrent reset replies counts as one failed attempt', () => {
	let time = 0;
	const pool = createReaderPool(() => time);
	const wave = Array.from({length:8}, () => pool.take(1, 'site'));
	wave[0].release('memory-reset');
	for (const lease of wave.slice(1)) lease.release('memory-reset');
	time = 30000;
	const probe = pool.take(1, 'site');
	assert.ok(probe, 'the first wave must cool for only 30 seconds');
	probe.release('memory-reset');
	time = 90000;
	const recovery = pool.take(1, 'site');
	assert.ok(recovery, 'one failed probe must cool for 60 seconds');
	recovery.release('success');
});

test('an ordinary slow reader lease expires without treating a late success as a reset', () => {
	let time = 0;
	const pool = createReaderPool(() => time, 30000, 64, 100);
	const lost = pool.take(2, 'site');
	const ordinary = pool.take(2, 'site');
	assert.notEqual(lost.index, ordinary.index);
	ordinary.release('success');
	const beforeExpiry = pool.take(2, 'site');
	assert.equal(beforeExpiry.index, ordinary.index, 'the lost lease still counts before expiry');
	beforeExpiry.release('success');
	time = 100;
	const afterExpiry = pool.take(2, 'site');
	assert.equal(afterExpiry.index, ordinary.index, 'the successful reader remains preferred');
	const freeSlot = pool.take(2, 'site');
	assert.equal(freeSlot.index, lost.index, 'the expired lease no longer distorts load balancing');
	freeSlot.release('success');
	afterExpiry.release('success');
	lost.release('success');
	const later = pool.take(1, 'site');
	assert.ok(later, 'a healthy slow reader did not enter cooldown');
	later.release('success');
});

test('a late healthy page clears a failure streak after a cold-primary probe', () => {
	let time = 0;
	const pool = createReaderPool(() => time, 30000, 64, 100);
	pool.take(1, 'site').release('memory-reset');
	time = 30000;
	pool.take(1, 'site').release('cold-primary');
	const slow = pool.take(1, 'site');
	time = 30100;
	const next = pool.take(1, 'site');
	next.release('refused');
	slow.release('success');
	pool.take(1, 'site').release('memory-reset');
	time = 60100;
	const recovery = pool.take(1, 'site');
	assert.ok(recovery, 'a later reset should begin with the first 30 second cooldown');
	recovery.release('success');
});

test('an expired ordinary lease still reports a real late reset once', () => {
	let time = 0;
	const pool = createReaderPool(() => time, 30000, 64, 100);
	const slow = pool.take(1, 'site');
	time = 100;
	const newer = pool.take(1, 'site');
	slow.release('memory-reset');
	newer.release('success');
	assert.equal(pool.take(1, 'site'), null, 'the newer success cannot erase a late real reset');
	time = 30100;
	const probe = pool.take(1, 'site');
	assert.ok(probe);
	probe.release('success');
});

test('an expired lease is reclaimed even when its diagnostic log fails', () => {
	let time = 0;
	const pool = createReaderPool(() => time, 30000, 64, 100);
	const lost = pool.take(2, 'site');
	pool.take(2, 'site').release('success');
	time = 100;
	const prior = console.log;
	let next;
	try {
		console.log = () => { throw new Error('logger unavailable'); };
		next = pool.take(2, 'site');
	} finally {
		console.log = prior;
	}
	assert.notEqual(next.index, lost.index, 'the successful reader remains preferred');
	const reclaimed = pool.take(2, 'site');
	assert.equal(reclaimed.index, lost.index, 'the failed logger did not block expiry');
	reclaimed.release('success');
	next.release('success');
	lost.release('success');
});

test('an expired recovery probe rests once, then allows a bounded retry', () => {
	let time = 0;
	const pool = createReaderPool(() => time, 30000, 64, 100);
	pool.take(1, 'site').release('memory-reset');
	time = 30000;
	const probe = pool.take(1, 'site');
	assert.equal(pool.take(1, 'site'), null, 'only one recovery probe can run');
	time = 30100;
	assert.equal(pool.take(1, 'site'), null, 'expiry starts the next cooldown');
	time = 90099;
	assert.equal(pool.take(1, 'site'), null, 'the failed probe rests for 60 seconds');
	time = 90100;
	const retry = pool.take(1, 'site');
	assert.ok(retry, 'a canceled probe cannot exclude its reader forever');
	probe.release('success');
	assert.equal(pool.take(1, 'site'), null, 'the old reply cannot clear the active retry');
	retry.release('success');
	const recovered = pool.take(1, 'site');
	assert.ok(recovered);
	recovered.release('success');
});

test('an idle gateway counts probe rest from the lease deadline', () => {
	let time = 0;
	const pool = createReaderPool(() => time, 30000, 64, 100);
	pool.take(1, 'site').release('memory-reset');
	time = 30000;
	const abandoned = pool.take(1, 'site');
	time = 630100;
	const retry = pool.take(1, 'site');
	assert.ok(retry, 'a late sweep must not start another 60 seconds of rest');
	assert.equal(pool.take(1, 'site'), null, 'only the fresh recovery probe can run');
	abandoned.release('success');
	assert.equal(pool.take(1, 'site'), null, 'old reply cannot clear the fresh probe');
	retry.release('success');
	pool.take(1, 'site').release('success');
});

test('repeated abandoned probes use the capped cooldown without counting late replies', () => {
	let time = 0;
	const pool = createReaderPool(() => time, 30000, 64, 100);
	pool.take(1, 'site').release('memory-reset');
	for (const [start, next] of [[30000,90100],[90100,210200],[210200,330300]]) {
		time = start;
		const abandoned = pool.take(1, 'site');
		assert.ok(abandoned);
		time = start + 100;
		assert.equal(pool.take(1, 'site'), null);
		abandoned.release('success');
		time = next - 1;
		assert.equal(pool.take(1, 'site'), null);
	}
	time = 330300;
	const recovered = pool.take(1, 'site');
	assert.ok(recovered);
	recovered.release('success');
});

test('a cold primary ends a reader probe without extending reader cooldown', () => {
	let time = 0;
	const pool = createReaderPool(() => time);
	pool.take(1, 'site').release('boot-refused');
	time = 30000;
	const probe = pool.take(1, 'site');
	probe.release('cold-primary');
	const retry = pool.take(1, 'site');
	assert.ok(retry, 'primary image unavailability says nothing about reader health');
	retry.release('success');
});

test('a good page after a cold-primary probe resets the failure streak', () => {
	let time = 0;
	const pool = createReaderPool(() => time);
	pool.take(1, 'site').release('memory-reset');
	time = 30000;
	pool.take(1, 'site').release('cold-primary');
	pool.take(1, 'site').release('success');
	pool.take(1, 'site').release('memory-reset');
	time = 60000;
	const next = pool.take(1, 'site');
	assert.ok(next, 'a new reset after a good page should cool for 30 seconds');
	next.release('success');
});

test('a late reset from the first wave cannot undo a successful probe', () => {
	let time = 0;
	const pool = createReaderPool(() => time);
	const first = pool.take(1, 'site');
	const late = pool.take(1, 'site');
	first.release('memory-reset');
	time = 30000;
	const probe = pool.take(1, 'site');
	probe.release('success');
	late.release('memory-reset');
	const ready = pool.take(1, 'site');
	assert.ok(ready);
	ready.release();
});

test('a reader past the history window refreshes only the changed table',()=>{
 const a=store(),b=store(),q=a.sql.exec;
 q('CREATE TABLE t(v)');q('INSERT INTO t VALUES(1),(2)');
 q('CREATE TABLE other(v)');
 const first=capture(a.sql);install(b,delta(first,null));
 let current=first;
 for(let i=0;i<33;i++){
  q('UPDATE t SET v=v+1 WHERE rowid=1');
  current=capture(a.sql,current);
 }
 const patch=delta(current,first.version);
 assert(!patch.full && patch.tables.length===1 && !patch.tables[0].partial);
 install(b,patch);
 assert.deepEqual(b.sql.exec('SELECT v FROM t').raw(),[[34],[2]]);
});

test('cache survives only successful requests on the same committed image',async()=>{
 const {serveReader,rendering}=await import('../replica.mjs');
 const a=store(),b=store();
 a.sql.exec('CREATE TABLE t(v)');a.sql.exec('INSERT INTO t VALUES(1)');
 let image=capture(a.sql);
 const object={env:{DB_IN_DO:'on',PHP_IN_DO:'on',REQUEST_FRAMES:'on',DOSQL_READERS:'4',
  OBJECT_CACHE:'on',OBJECT_CACHE_L2:'on',PHP_RUNTIME:{idFromName:n=>n,get:()=>({committedImage:v=>delta(image,v)})}},
  ctx:{storage:b,id:{equals:()=>false}}};
 const run=(expected,status=200)=>serveReader(object,new Request('https://example.org/'),({env})=>{
  assert.equal(env.OBJECT_CACHE,'on');assert.equal(env.OBJECT_CACHE_L2,'off');
  const guard=rendering.get(b.sql);
  assert.equal(guard.cache.objectCache.has('product'),expected);
  guard.cache.objectCache.set('product',1);
  guard.queries++;
  return new Response('body',{status});
 },'reader-isolate');
 assert.equal((await run(false)).isolate,'reader-isolate');await run(true);
 a.sql.exec('UPDATE t SET v=2');image=capture(a.sql,image);
 await run(false);assert.equal(await run(true,500),null);await run(false);
});

test('only readers queued before a snapshot share it across a concurrent commit',async()=>{
 const {serveReader,rendering}=await import('../replica.mjs');
 const a=store(),b=store();
 a.sql.exec('CREATE TABLE t(v)');a.sql.exec('INSERT INTO t VALUES(1)');
 let image=capture(a.sql),calls=0,release,started;
 const blocked=new Promise(resolve=>{release=resolve;});
 const syncing=new Promise(resolve=>{started=resolve;});
 const primary={async committedImage(version){
  calls++;
  const patch=delta(image,version);
  if(calls===1){started();await blocked;}
  return patch;
 }};
 const object={env:{DB_IN_DO:'on',PHP_IN_DO:'on',REQUEST_FRAMES:'on',DOSQL_READERS:'4',
  PHP_RUNTIME:{idFromName:n=>n,get:()=>primary}},ctx:{storage:b,id:{equals:()=>false}}};
 const read=()=>serveReader(object,new Request('https://example.org/'),()=>{
  rendering.get(b.sql).queries++;
  return new Response(String(b.sql.exec('SELECT v FROM t').one()[0]));
 });
 const first=read(),second=read();
 await syncing;
 a.sql.exec('UPDATE t SET v=2');image=capture(a.sql,image);
 const late=read(),alsoLate=read();
 release();
 const results=await Promise.all([first,second,late,alsoLate]);
 assert.deepEqual(await Promise.all(results.map(r=>r.response.text())),['1','1','2','2']);
 assert.deepEqual(results.map(r=>r.metrics.shared),[false,true,false,true]);
 assert.equal(calls,2);
});

test('replicas queued before a lock grant share one observation but receive distinct patches',async()=>{
 const {observe}=await import('../replica.mjs');
 const a=store(),object={},q=a.sql.exec;
 q('CREATE TABLE p(v)');q('INSERT INTO p VALUES(1)');
 const first=capture(a.sql);
 q('UPDATE p SET v=2');
 const next=capture(a.sql,first);
 let grant,calls=0;
 const wait=new Promise(resolve=>{grant=resolve;});
 const schedule=async fn=>{await wait;return fn();};
 const snapshot=()=>{calls++;return next;};
 const cold=observe(object,null,schedule,snapshot);
 const warm=observe(object,first.version,schedule,snapshot);
 grant();
 const [full,partial]=await Promise.all([cold,warm]);
 assert(full.full && !full.joined && partial.joined && partial.tables[0].partial);
 assert.equal(calls,1);
 q('UPDATE p SET v=3');
 const late=await observe(object,next.version,schedule,()=>capture(a.sql,next));
 assert(!late.joined);
 assert.equal(late.tables[0].rows[0][1],3);
 await assert.rejects(observe(object,null,()=>Promise.reject(Error('shed')),snapshot),/shed/);
 assert.equal(object.pendingSnapshot,null);
 assert.equal(await observe(object,null,schedule,()=>null),null);
 assert((await observe(object,null,schedule,snapshot)).full);
});

test('only exact single-site autoloaded options survive a posts-only patch from the cached base',async()=>{
 const {nextCache}=await import('../replica.mjs');
 const key='options\0alloptions';
 const entry={v:'a',n:19,exp:0};
 const object={cachedImage:'a',readerCache:{objectCache:new Map([key,'options\0notoptions','options\0transient',
  'posts\0k','post_meta\0k','options\0salt\0alloptions'].map(k=>[k,entry]))}};
 const patch={version:{id:'b'},tables:[{name:'wp_posts'}]};
 const carry=nextCache(object,{id:'a'},patch);
 assert.deepEqual([...carry.objectCache.keys()],[key]);
 assert.equal(carry.objectCacheBytes,19);
 assert.notEqual(carry,object.readerCache);
 for(const tables of [[],[{name:'wp_options'}],[...patch.tables,{name:'wp_options'}],[{name:'blog_posts'}]]){
  assert.equal(nextCache(object,{id:'a'},{...patch,tables}).objectCache.size,0);
 }
 assert.equal(nextCache(object,{id:'a'},{...patch,full:true}).objectCache.size,0);
 assert.equal(nextCache(object,{id:'stale'},patch).objectCache.size,0);
 entry.exp=1;
 assert.equal(nextCache(object,{id:'a'},patch).objectCache.size,0);
});

test('optional yield admits another observer before acquiring the lock',async()=>{
 const {observe}=await import('../replica.mjs');
 const a=store(),object={env:{DOSQL_OBSERVE_YIELD:'on'}};
 a.sql.exec('CREATE TABLE t(v)');
 const image=capture(a.sql);
 let grants=0;
 const read=()=>observe(object,null,fn=>{grants++;return fn();},()=>image);
 const first=read();
 await Promise.resolve();
 assert.equal(grants,0);
 const other=read();
 assert.deepEqual((await Promise.all([first,other])).map(r=>r.joined),[false,true]);
 assert.equal(grants,1);
 assert.equal((await read()).joined,false);
 assert.equal(grants,2);
});

test('capture never clears an unrelated table or drops a foreign trigger', () => {
 for (const ddl of [
  'CREATE TABLE _wp_replica_dirty(payload TEXT)',
  'CREATE TRIGGER _wp_replica_watch_0_UPDATE AFTER UPDATE ON t BEGIN SELECT 1; END'
 ]) {
  const q=store().sql.exec;
  q('CREATE TABLE t(v)');
  q(ddl);
  if (ddl.includes('TABLE')) q("INSERT INTO _wp_replica_dirty VALUES('keep')");
  assert.throws(()=>capture({exec:q}), /collision/);
  assert.equal(q('SELECT sql FROM sqlite_master WHERE sql=?',ddl).raw().length,1);
  if (ddl.includes('TABLE')) assert.deepEqual(q('SELECT * FROM _wp_replica_dirty').raw(),[['keep']]);
 }
});

test('same trigger count cannot conceal a missed write', () => {
 const a=store(),q=a.sql.exec;
 q('CREATE TABLE t(v)');
 q('INSERT INTO t VALUES(1)');
 const first=capture(a.sql);
 q('DROP TRIGGER _wp_replica_watch_0_UPDATE');
 q('CREATE TRIGGER _wp_replica_watch_0_UPDATE AFTER UPDATE ON t BEGIN SELECT 1; END');
 q('UPDATE t SET v=2');
 assert.throws(()=>capture(a.sql,first),/collision/);
});

test('table rebuild without watch triggers refreshes the reader and restores tracking', () => {
 const a=store(),b=store(),q=a.sql.exec;
 q('CREATE TABLE wp_posts(id INTEGER PRIMARY KEY, title TEXT)');
 q("INSERT INTO wp_posts VALUES(1,'before')");
 const first=capture(a.sql);
 install(b,delta(first,null));
 q('CREATE TABLE wp_posts_new(id INTEGER PRIMARY KEY, title TEXT)');
 q("INSERT INTO wp_posts_new VALUES(1,'after')");
 q('DROP TABLE wp_posts');
 q('ALTER TABLE wp_posts_new RENAME TO wp_posts');
 assert.equal(q("SELECT count(*) FROM sqlite_master WHERE type='trigger' AND tbl_name='wp_posts' AND name GLOB '_wp_replica_watch_*'").raw()[0][0],0);
 const rebuilt=capture(a.sql,first);
 install(b,delta(rebuilt,first.version));
 assert.deepEqual(b.sql.exec('SELECT * FROM wp_posts').raw(),[[1,'after']]);
 assert.equal(q("SELECT count(*) FROM sqlite_master WHERE type='trigger' AND tbl_name='wp_posts' AND name GLOB '_wp_replica_watch_*'").raw()[0][0],3);
 q("UPDATE wp_posts SET title='tracked' WHERE id=1");
 const tracked=capture(a.sql,rebuilt);
 install(b,delta(tracked,rebuilt.version));
 assert.deepEqual(b.sql.exec('SELECT * FROM wp_posts').raw(),[[1,'tracked']]);
});

test('a missing undo marker cannot publish uncommitted rows', () => {
 const a=store();
 a.sql.exec('CREATE TABLE _wp_undo_state(id INTEGER PRIMARY KEY,active INTEGER)');
 assert.throws(()=>capture(a.sql),/transaction/);
});

test('main frame mark stays out of a reader image and its watch triggers', () => {
 const a=store(),b=store(),q=a.sql.exec;
 q('CREATE TABLE wp_posts(id INTEGER PRIMARY KEY, title TEXT)');
 q("INSERT INTO wp_posts VALUES(1,'post')");
 q('CREATE TABLE _wp_frame_mark(id INTEGER PRIMARY KEY, mark TEXT)');
 q("INSERT INTO _wp_frame_mark VALUES(1,'internal')");
 const first=capture(a.sql);
 assert.equal(catalog(a.sql).some(([,name])=>name==='_wp_frame_mark'),false);
 assert.equal(first.tables.some(t=>t.name==='_wp_frame_mark'),false);
 assert.equal(q("SELECT count(*) FROM sqlite_master WHERE type='trigger' AND tbl_name='_wp_frame_mark'").raw()[0][0],0);
 install(b,delta(first,null));
 assert.deepEqual(b.sql.exec('SELECT * FROM wp_posts').raw(),[[1,'post']]);
 assert.throws(()=>b.sql.exec('SELECT * FROM _wp_frame_mark'),/no such table/);
 q('DROP TABLE _wp_frame_mark');
 q('CREATE TABLE _wp_frame_mark(id INTEGER PRIMARY KEY, newer TEXT)');
 q("INSERT INTO _wp_frame_mark VALUES(2,'after capture')");
 const next=capture(a.sql,first);
 assert.equal(next.version,first.version);
 assert.equal(next.tables.some(t=>t.name==='_wp_frame_mark'),false);
 assert.equal(q("SELECT count(*) FROM sqlite_master WHERE type='trigger' AND tbl_name='_wp_frame_mark'").raw()[0][0],0);
});

test('several updates in one observation transfer only changed rows across generations', () => {
 const a=store(),b=store(),q=a.sql.exec;
 q('CREATE TABLE t(id INTEGER PRIMARY KEY,v TEXT)');
 q("INSERT INTO t VALUES(-1,'x'),(0,'y'),(1,'z'),(2,'w')");
 const first=capture(a.sql);
 install(b,delta(first,null));
 q("UPDATE t SET v='a' WHERE id<=0");
 q("UPDATE t SET v='b' WHERE id=0");
 const second=capture(a.sql,first);
 assert.equal(delta(second,first.version).tables[0].rows.length,2);
 q("UPDATE t SET v='c' WHERE id IN (0,1)");
 const patch=delta(capture(a.sql,second),first.version);
 assert.equal(patch.tables[0].rows.length,3);
 install(b,patch);
 assert.deepEqual(b.sql.exec('SELECT * FROM t').raw(),q('SELECT * FROM t').raw());
});

test('bounded row tracking falls back after overflow or a structural change',()=>{
 const a=store(),q=a.sql.exec;
 q('CREATE TABLE t(id INTEGER PRIMARY KEY,v INTEGER)');
 q('WITH RECURSIVE x(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM x WHERE i<40) INSERT INTO t SELECT i,0 FROM x');
 let image=capture(a.sql);
 for (const sql of ['UPDATE t SET v=1', 'DELETE FROM t WHERE id=7', 'UPDATE t SET id=42 WHERE id=3']) {
  q(sql);
  q('UPDATE t SET v=v+1 WHERE id=1');
  const next=capture(a.sql,image);
  const patch=delta(next,image.version);
  assert.equal(patch.tables[0].partial,false);
  assert.deepEqual(patch.tables[0].rows,q('SELECT rowid,* FROM t ORDER BY rowid').raw());
  image=next;
 }
});

test('mixed committed and aborted batches agree with independent rows on four lagging readers',()=>{
 const primary=store(),q=primary.sql.exec;
 const readers=Array.from({length:4},()=>store());
 q('CREATE TABLE t(id INTEGER PRIMARY KEY, title TEXT, paired TEXT)');
 const expected=Array.from({length:64},(_,id)=>[id,'initial','initial']);
 for (const row of expected) q('INSERT INTO t VALUES(?,?,?)',...row);
 let image=capture(primary.sql);
 function verify(reader) {
  install(reader,delta(image,reader.kv.get('pf-reader-version')));
  for (const db of [reader.sql,primary.sql])
   assert.deepEqual(db.exec('SELECT * FROM t ORDER BY id').raw(),expected);
 }
 for (const reader of readers) verify(reader);
 let seed=3793;
 for (let batch=1;batch<=1024;batch++) {
  q('BEGIN');
  const abort=batch%5===0;
  for (let i=0;i<8;i++) {
   seed=(Math.imul(seed,1664525)+1013904223)>>>0;
   const id=seed>>>26, title='Version'+seed, paired='Pair'+seed;
   q('UPDATE t SET title=? WHERE id=?',title,id);
   q('UPDATE t SET paired=? WHERE id=?',paired,id);
   if (!abort) expected[id]=[id,title,paired];
  }
  q(abort?'ROLLBACK':'COMMIT');
  image=capture(primary.sql,batch%127===0?null:image);
  verify(readers[batch%4]);
 }
 for (const reader of readers) verify(reader);
});

test('option hits and misses require matching wp_options revisions across a posts delta', async()=>{
 const {nextCache}=await import('../replica.mjs');
 const db=store().sql, q=db.exec;
 q('CREATE TABLE wp_options(option_name TEXT PRIMARY KEY,option_value TEXT)');
 q("INSERT INTO wp_options VALUES('color','red')");
 q('CREATE TABLE wp_posts(ID INTEGER PRIMARY KEY,title TEXT)');
 q("INSERT INTO wp_posts VALUES(1,'old')");
 const first=capture(db);
 const keys=['options\0notoptions','options\0color','options\0_transient_color','options\0_site_transient_x',
  'options\0other\0blog','products\0color','posts\0one','options\0expired'];
 const reader={cachedImage:first.version.id,readerCache:{objectCache:new Map(keys.map(k=>[k,{n:5,exp:k.endsWith('expired')?1:0}]))}};
 q("UPDATE wp_posts SET title='new'");
 const second=capture(db,first);
 const patch=delta(second,first.version);
 const retained=nextCache(reader,first.version,patch);
 assert.deepEqual([...retained.objectCache.keys()],keys.slice(0,2));
 assert.equal(retained.objectCacheBytes,10);
 q("INSERT INTO wp_options VALUES('missing','present')");
 const added=capture(db,second);
 assert.equal(nextCache(reader,first.version,delta(added,first.version)).objectCache.size,0);
 q("UPDATE wp_options SET option_value='blue'");
 q("DELETE FROM wp_options WHERE option_name='missing'");
 const changed=capture(db,added);
 assert.equal(nextCache(reader,first.version,delta(changed,first.version)).objectCache.size,0);
 assert.equal(nextCache(reader,first.version,delta(capture(db),first.version)).objectCache.size,0);
});

test('reader refusal metrics expose a fixed reason and never SQL or parameters',async()=>{
 const {refusalReason}=await import('../replica.mjs');
 const key='_site_transient_timeout_wp_theme_files_patterns-'+'a'.repeat(32);
 assert.equal(refusalReason({sql:"REPLACE INTO `wp_options` (option_name) VALUES ('"+key+"')"}),'pattern-refresh');
 assert.equal(refusalReason({sql:'DELETE FROM private WHERE token=?',params:[key]}),'write');
 assert.equal(refusalReason({sql:'SELECT secret;'}),'sql');
 assert.equal(refusalReason({http:{url:'private'}}),'network');
 assert.equal(refusalReason({private:'secret'}),'effect');
});

test('bounded blocks retain the entire table, including late edits, and install atomically',()=>{
 const a=store(), b=store();
 const q=(sql,...params)=>a.sql.exec(sql,...params);
 q('CREATE TABLE t(k INTEGER PRIMARY KEY,v TEXT,n REAL,x TEXT)');
 q("WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<22000) INSERT INTO t SELECT n,'雪🚲'||n,n*0.25,NULL FROM seq");
 assert.throws(()=>capture(a.sql),/budget/);
 const first=capture(a.sql,null,true);
 const patch=structuredClone(delta(first,null));
 assert(patch.tables[0].blocks.length>1);
 assert.equal(patch.tables[0].rows.length,0);
 install(b,patch);
 function compare(){
  const sql='SELECT rowid,* FROM t ORDER BY rowid';
  assert.deepEqual(b.sql.exec(sql).raw(),q(sql).raw());
 }
 compare();
 q("UPDATE t SET v='changed' WHERE k=21999");
 q("DELETE FROM t WHERE k=17");
 const second=capture(a.sql,first,true);
 const update=delta(second,first.version);
 const bad=structuredClone(update);
 bad.tables[0].blocks.pop();
 assert.throws(()=>install(b,bad),/incomplete/);
 assert.equal(b.kv.get('pf-reader-version').id,first.version.id);
 assert.equal(b.sql.exec('SELECT count(*) FROM t').one()[0],22000);
 install(b,update);
 compare();
 q('UPDATE t SET v=v');
 assert.equal(capture(a.sql,second,true),second);
 q('DELETE FROM t WHERE k>150');
 const third=capture(a.sql,second,true);
 install(b,delta(third,second.version));
 compare();
 assert(delta(capture(a.sql,third,false),third.version).full);
});

test('block mode rejects oversized images and unrepresentable scalar conversions',()=>{
 const a=store();
 a.sql.exec('CREATE TABLE t(v)');
 a.sql.exec("WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<513) INSERT INTO t SELECT n FROM seq");
 a.sql.exec("INSERT INTO t VALUES(x'01')");
 assert.throws(()=>capture(a.sql,null,true),/unsupported block/);
 a.sql.exec('DELETE FROM t');
 a.sql.exec('WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<384001) INSERT INTO t SELECT n FROM seq');
 assert.throws(()=>capture(a.sql,null,true),{message:'reader budget',reason:'image-rows'});
 a.sql.exec('DELETE FROM t');
 a.sql.exec("WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<12000) INSERT INTO t SELECT hex(randomblob(1024)) FROM seq");
 assert.throws(()=>capture(a.sql,null,true),{message:'reader budget',reason:'image-bytes'});
});

test('scheduler changes alone cannot invalidate a proven option generation',async()=>{
 const {nextCache}=await import('../replica.mjs');
 const a=store(), q=(...args)=>a.sql.exec(...args);
 q('CREATE TABLE wp_options(v)');
 q('CREATE TABLE wp_actionscheduler_actions(v)');
 q('CREATE TABLE wp_actionscheduler_logs(v)');
 q('CREATE TABLE wp_posts(v)');
 const first=capture(a.sql);
 const reader={cachedImage:first.version.id,readerCache:{objectCache:new Map([
  ['options\0notoptions',{n:7}],['options\0alloptions',{n:3}],['posts\0one',{n:1}]])}};
 const retained=(image)=>nextCache(reader,first.version,delta(image,first.version)).objectCacheBytes;
 q('INSERT INTO wp_actionscheduler_actions VALUES(1)');
 const tick=capture(a.sql,first);
 assert.equal(retained(tick),10);
 q('INSERT INTO wp_actionscheduler_logs VALUES(2)');
 q('INSERT INTO wp_posts VALUES(3)');
 const mixed=capture(a.sql,tick);
 assert.equal(retained(mixed),10);
 q('INSERT INTO wp_options VALUES(4)');
 assert.equal(retained(capture(a.sql,mixed)),0);
});

test('cold option hints are bounded and every absence is proved again using SQLite collation',async()=>{
 const {learnOption,primeMissing}=await import('../replica.mjs');
 const a=store();
 a.sql.exec('CREATE TABLE wp_options(option_name TEXT PRIMARY KEY COLLATE NOCASE)');
 const guard={names:new Set()};
 function learn(name) {
  learnOption(guard,"SELECT `option_value` FROM `wp_options` WHERE `option_name` = '"+name+"' LIMIT 1");
 }
 for(const n of ['one','Two','_transient_ignored','_site_transient_ignored','x"','a\0b','1','a'.repeat(97)])learn(n);
 assert.deepEqual([...guard.names],['one','Two']);
 const missing=()=>{
  const cache={objectCache:new Map(),objectCacheBytes:0};
  assert.equal(primeMissing(a,cache,guard.names),1);
  const value=cache.objectCache.get('options\0notoptions');
  if (!value) return null;
  assert.equal(primeMissing(a,cache,guard.names),0);
  assert.equal(value.n,cache.objectCacheBytes);
  return atob(value.v);
 };
 assert.equal(missing(),'a:2:{s:3:"one";b:1;s:3:"Two";b:1;}');
 a.sql.exec("INSERT INTO wp_options VALUES ('two')");
 assert.equal(missing(),'a:1:{s:3:"one";b:1;}');
 a.sql.exec("INSERT INTO wp_options VALUES ('one')");
 assert.equal(missing(),null);
 a.sql.exec("DELETE FROM wp_options WHERE option_name='two'");
 assert.equal(missing(),'a:1:{s:3:"Two";b:1;}');
 for(let i=0;i<120;i++)learn('name'+i);
 assert.equal(guard.names.size,80);
});

test('out-of-order delivery cannot roll an installed reader back to an earlier point',()=>{
 const a=store(),b=store();
 a.sql.exec('CREATE TABLE t(v TEXT)');
 a.sql.exec("INSERT INTO t VALUES('one')");
 const first=capture(a.sql);
 install(b,delta(first,null));
 a.sql.exec("UPDATE t SET v='two'");
 const second=capture(a.sql,first);
 const delayed=delta(second,first.version);
 a.sql.exec("UPDATE t SET v='three'");
 const third=capture(a.sql,second);
 install(b,delta(third,first.version));
 assert.throws(()=>install(b,delayed),/base/);
 assert.equal(b.sql.exec('SELECT v FROM t').one()[0],'three');
});

test('a missing plain row or table must not advance the installed version',()=>{
 const a=store(),b=store();
 a.sql.exec('CREATE TABLE t(id INTEGER PRIMARY KEY,v TEXT)');
 a.sql.exec("INSERT INTO t VALUES(1,'one'),(2,'two')");
 const first=capture(a.sql);
 install(b,delta(first,null));
 a.sql.exec("UPDATE t SET v='three'");
 const next=capture(a.sql,first);
 for(const mode of ['rows','tables','duplicate','column']){
  const patch=structuredClone(delta(next,first.version));
  if(mode==='rows')patch.tables[0].rows.pop();
  if(mode==='tables')patch.tables.pop();
  if(mode==='duplicate')patch.tables[0].rows[1]=patch.tables[0].rows[0];
  if(mode==='column')patch.tables[0].rows[0].pop();
  assert.throws(()=>install(b,patch));
  assert.equal(b.kv.get('pf-reader-version').id,first.version.id);
  assert.deepEqual(b.sql.exec('SELECT v FROM t ORDER BY id').raw(),[['one'],['two']]);
 }
});

test('undecodable TEXT cannot silently become a replacement character in the reader',()=>{
 const a=store();
 a.sql.exec('CREATE TABLE t(id INTEGER PRIMARY KEY,v TEXT)');
 a.sql.exec("INSERT INTO t VALUES(1,'valid �')");
 const first=capture(a.sql);
 a.sql.exec("UPDATE t SET v=CAST(x'80' AS TEXT)");
 for(const prev of [first,null])assert.throws(()=>capture(a.sql,prev),/text|utf/i);
});

// Use a second, uninstrumented SQLite database as the reference. Faults
// happen at the receiver. Never take expected results from the transfer.
test('cross product of SQL, transaction, schema, lag, restart and delivery faults',()=>{
 const operations=[
  "INSERT INTO pairs VALUES(8,'new',x'00ff')",
  "UPDATE pairs SET v='changed',b=x'00' WHERE id=1",
  "UPDATE pairs SET v='multi'||id",
  "DELETE FROM pairs WHERE id=2",
  "UPDATE pairs SET id=12 WHERE id=1",
  "REPLACE INTO pairs VALUES(2,NULL,x'')",
  "INSERT INTO pairs VALUES(1,'up',NULL) ON CONFLICT(id) DO UPDATE SET v=excluded.v",
  "UPDATE pairs SET v='雪'||char(0)||'🚲' WHERE id=1",
  "UPDATE pairs SET v='�' WHERE id=1",
  "UPDATE pairs SET b=zeroblob(300) WHERE id=2",
  "DELETE FROM pairs",
  "UPDATE pairs SET v=v WHERE id=1"
 ];
 const schemas=['','CREATE UNIQUE INDEX ix ON pairs(v)','ALTER TABLE pairs ADD COLUMN extra TEXT DEFAULT \'z\'',
  'DROP TABLE pairs;CREATE TABLE pairs(id INTEGER PRIMARY KEY,v TEXT,b BLOB);INSERT INTO pairs VALUES(9,\'reset\',NULL)'];
 const modes=['commit','rollback','savepoint','release'];
 const histories=[0,1,32,33];
 const snapshots=['continued','writer-restart','reader-reset'];
 const faults=['none','before-sql','after-insert','before-version','drop-table','replay-old'];
 let scenarios=0;
 function db(){
  const sqlite=new DatabaseSync(':memory:');
  const kv=new MapStorage();
  let fault='none';
  return {sqlite,kv,sql:{exec(sql,...p){
   if(fault==='before-sql')throw Error('injected before sql');
   const st=sqlite.prepare(sql);st.setReturnArrays(true);
   const r=st.all(...p);
   if(fault==='after-insert'&&sql.startsWith('INSERT OR ABORT INTO'))throw Error('injected after insert');
   return {raw:()=>r,toArray:()=>r};
  }},transactionSync(fn){
   const saved=new Map(kv);
   sqlite.exec('BEGIN');
   try{fn();sqlite.exec('COMMIT');}catch(e){sqlite.exec('ROLLBACK');kv.clear();for(const [k,v] of saved)kv.set(k,v);throw e;}
  },inject(f){fault=f;kv.put=(k,v)=>{if(fault==='before-version')throw Error('injected version');kv.set(k,v);};}};
 }
 function rows(d){
  return ['pairs','marker'].map(t=>d.sqlite.prepare('SELECT rowid,* FROM '+t+' ORDER BY rowid').all());
 }
 const setup="CREATE TABLE pairs(id INTEGER PRIMARY KEY,v TEXT,b BLOB);INSERT INTO pairs VALUES(1,'a',x'00'),(2,'b',NULL);CREATE TABLE marker(id INTEGER PRIMARY KEY,n INTEGER);INSERT INTO marker VALUES(1,0)";
 for(const op of operations)for(const mode of modes)for(const schema of schemas){
  const a=db(),ref=db();
  try{
   a.sqlite.exec(setup);ref.sqlite.exec(setup);
   const first=capture(a.sql);
   const baseline=rows(ref);
   const end={commit:'COMMIT',rollback:'ROLLBACK',savepoint:'ROLLBACK TO inner;RELEASE inner;COMMIT',release:'RELEASE inner;COMMIT'}[mode];
   const script=['BEGIN','UPDATE marker SET n=n+1','SAVEPOINT inner',op,schema,end,'UPDATE marker SET n=n+1'].filter(Boolean).join(';');
   a.sqlite.exec(script);ref.sqlite.exec(script);
   let image=capture(a.sql,first),lag=0;
   for(const target of histories){
    while(lag<target){
     for(const d of [a,ref])d.sqlite.exec('UPDATE marker SET n=n+1');
     image=capture(a.sql,image);
     lag++;
    }
    const expected=rows(ref);
    assert.deepEqual(rows(a),expected);
    for(const restart of snapshots){
     const current=restart==='writer-restart'?capture(a.sql):image;
     const base=restart==='reader-reset'?null:first.version;
     const patch=delta(current,base);
     for(const fault of faults){
      const b=db();
      try{
       if(base)install(b,delta(first,null));
       if(fault!=='none'&&fault!=='replay-old'){
        b.inject(fault);
        const bad=structuredClone(patch);
        if(fault==='drop-table')bad.tables.pop();
        assert.throws(()=>install(b,bad),/injected|incomplete/);
        assert.equal(b.kv.get('pf-reader-version')?.id,base?.id);
        if(base)assert.deepEqual(rows(b),baseline);
        else assert.equal(b.sqlite.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='table'").get().n,0);
        b.inject('none');
       }
       install(b,structuredClone(patch));
       if(fault==='replay-old')assert.throws(()=>install(b,delta(first,null)),/base/);
       assert.deepEqual(rows(b),expected);
       assert.equal(b.kv.get('pf-reader-version').id,current.version.id);
       scenarios++;
      }catch(e){throw Error(JSON.stringify({op,mode,schema,target,restart,fault}),{cause:e});}
      finally{b.sqlite.close();}
     }
    }
   }
  }finally{a.sqlite.close();ref.sqlite.close();}
 }
 assert.equal(scenarios,13824);
});

test('fail before and after each SQLite statement in capture and install, then resume',t=>{
 let checked=0;
 function interrupt(db,fn,index,after){
  let n=0;
  const real=db.sql.exec;
  db.sql.exec=(...args)=>{
   const stop=++n===index;
   if(stop&&!after)throw Error('cut');
   const result=real(...args);
   if(stop)throw Error('cut');
   return result;
  };
  try{fn();}finally{db.sql.exec=real;}
  return n;
 }
 for(const stage of ['capture','install'])for(const step of ['first','point','insert','drop','schema']){
  function setup(){
   const a=store(),b=store(),q=a.sql.exec;
   q('CREATE TABLE t(id INTEGER PRIMARY KEY,v TEXT)');
   q('CREATE TABLE u(b BLOB)');
   q('CREATE INDEX idx ON t(v)');
   q("INSERT INTO t VALUES(1,'old'),(2,'other')");
   q("INSERT INTO u VALUES(x'00ff')");
   let old;
   if(step!=='first'){
    old=capture(a.sql);
    install(b,delta(old,null));
    q("UPDATE t SET v='new' WHERE id=1");
   }
   if(step==='insert')q("INSERT INTO u VALUES(x'ff00')");
   if(step==='drop')q('DROP TABLE u');
   if(step==='schema')q('ALTER TABLE t ADD COLUMN extra INT DEFAULT 9');
   let next;
   function snap(){a.transactionSync(()=>{next=capture(a.sql,old);});}
   function sync(){install(b,delta(next,b.kv.get('pf-reader-version')));}
   if(stage==='install')snap();
   return {a,b,db:stage==='capture'?a:b,fn:stage==='capture'?snap:sync,sync};
  }
  const enumerate=setup();
  const length=interrupt(enumerate.db,enumerate.fn,-1,false);
  const state=d=>[d.kv.get('pf-reader-version'),d.sql.exec('SELECT type,name,sql FROM sqlite_master ORDER BY name').raw(),
   ...d.sql.exec("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").raw().map(([n])=>d.sql.exec('SELECT rowid,* FROM "'+n+'" ORDER BY rowid').raw())];
  for(let i=1;i<=length;i++)for(const after of [false,true]){
   const {a,b,db,fn,sync}=setup();
   const before=state(db);
   assert.throws(()=>interrupt(db,fn,i,after),/cut/);
   assert.deepEqual(state(db),before);
   fn();
   if(stage==='capture')sync();
   for(const table of step==='drop'?['t']:['t','u']){
    const sql='SELECT rowid,* FROM '+table+' ORDER BY rowid';
    assert.deepEqual(b.sql.exec(sql).raw(),a.sql.exec(sql).raw());
   }
   checked++;
  }
 }
 t.diagnostic('Interrupted statements verified: '+checked);
});

test('concurrent reader failures cannot leak work or strand later arrivals',async t=>{
 const {serveReader,rendering}=await import('../replica.mjs');
 let trials=0;
 for(const sync of ['ok','missing','throw','truncated'])for(const render of ['ok','cookie','effect','error','no-read','throw'])
 for(const end of ['commit','rollback','restart'])for(const cache of ['on','off']){
  const a=store(),q=a.sql.exec;
  q('CREATE TABLE t(v INTEGER)');
  q('INSERT INTO t VALUES(1)');
  let image=capture(a.sql);
  const readers=Array.from({length:4},()=>{
   const b=store();
   let first=true;
   const primary={async committedImage(version){
    const patch=delta(image,version);
    if(first){
     first=false;
     if(sync==='missing')return null;
     if(sync==='throw')throw Error('sync');
     if(sync==='truncated')patch.tables.length=0;
    }
    return patch;
   }};
   const object={env:{DB_IN_DO:'on',PHP_IN_DO:'on',REQUEST_FRAMES:'on',DOSQL_READERS:'4',OBJECT_CACHE:cache,
    PHP_RUNTIME:{idFromName:n=>n,get:()=>primary}},ctx:{storage:b,id:{equals:()=>false}}};
   return async failure=>{
    const result=await serveReader(object,new Request('https://example.org/'),async()=>{
     const g=rendering.get(b.sql);
     if(failure==='throw')throw Error('render');
     if(failure!=='no-read')g.queries++;
     if(failure==='effect')g.refused=true;
     const value=b.sql.exec('SELECT v FROM t').one()[0];
     await Promise.resolve();
     return new Response(String(value),{status:failure==='error'?500:200,headers:failure==='cookie'?{'set-cookie':'no'}:{}});
    });
    return result?await result.response.text():null;
   };
  });
  const initial=await Promise.allSettled(readers.map(read=>read(render)));
  for(const result of initial){
   const reject=sync==='throw'||sync==='truncated'||(sync==='ok'&&render==='throw');
   if(reject){
    assert.equal(result.status,'rejected');
    assert.match(result.reason.message,sync==='truncated'?/incomplete/:sync==='throw'?/^sync$/:/^render$/);
   }else assert.equal(result.value,sync==='ok'&&render==='ok'?'1':null);
  }
  q('BEGIN');q('UPDATE t SET v=2');q(end==='rollback'?'ROLLBACK':'COMMIT');
  image=capture(a.sql,end==='restart'?null:image);
  const later=await Promise.all(readers.flatMap(read=>[read(),read(),read()]));
  assert.deepEqual(later,Array(12).fill(end==='rollback'?'1':'2'));
  trials+=initial.length+later.length;
 }
 t.diagnostic('Concurrent reader calls verified: '+trials);
});

test('a product update among a thousand order placeholders sends only that row',()=>{
 const a=store(),b=store();
 a.sql.exec('CREATE TABLE wp_posts(ID INTEGER PRIMARY KEY, post_type TEXT, post_title TEXT)');
 a.sql.exec("WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<1000) INSERT INTO wp_posts SELECT i,'shop_order_placehold','' FROM n");
 a.sql.exec("INSERT INTO wp_posts VALUES(1001,'product','old')");
 const first=capture(a.sql,null,true);
 install(b,delta(first,null));
 a.sql.exec("UPDATE wp_posts SET post_title='new' WHERE ID=1001");
 const patch=delta(capture(a.sql,first,true),first.version);
 assert.equal(patch.tables[0].partial,true);
 assert.equal(patch.tables[0].count,1);
 install(b,patch);
 assert.equal(b.sql.exec('SELECT count(*) FROM wp_posts').one()[0],1001);
 assert.equal(b.sql.exec('SELECT post_title FROM wp_posts WHERE ID=1001').one()[0],'new');
});

test('a different reader object cannot erase the primary reset retirement',async()=>{
 const {previousRetirement}=await import('../replica.mjs');
 const pool={};
 const a=()=>1,b=()=>2,c=()=>3;
 assert.equal(previousRetirement(pool,'one',a),undefined);
 assert.equal(previousRetirement(pool,'two',b),undefined);
 assert.equal(previousRetirement(pool,'two',c),b);
 assert.equal(previousRetirement(pool,'two',c),undefined);
 assert.equal(previousRetirement(pool,'one',c),a);
 assert.equal(previousRetirement(pool,'one',c),undefined);
 assert.equal(previousRetirement({},'one',b),undefined);
 const many={};
 for(let i=0;i<40;i++) previousRetirement(many,String(i),a);
 assert.equal(many.retirements.size,32);
 assert.equal(previousRetirement(many,'0',b),undefined);
 assert.equal(previousRetirement(many,'39',b),a);
});

test('cold primary refuses before capture under the lock, then publishes only after a PHP boot',async()=>{
 const {observe}=await import('../replica.mjs');
 const object={},db=store();
 db.sql.exec('CREATE TABLE p(v)');
 let live=true,scans=0;
 const snapshot=()=>{scans++;return capture(db.sql);};
 const schedule=fn=>{ live=false;return fn(); };
 const pending=observe(object,null,schedule,snapshot,()=>live);
 const joined=observe(object,null,schedule,snapshot,()=>live);
 for(const result of await Promise.all([pending,joined])) assert.deepEqual(result,{fallback:'cold-primary'});
 assert.equal(scans,0);
 live=true;
 assert.equal((await observe(object,null,fn=>fn(),snapshot,()=>live)).full,true);
 assert.equal(scans,1);
});

test('cold primary never serves the previously installed image',async()=>{
 const {serveReader}=await import('../replica.mjs');
 const b=store();
 b.kv.put('pf-reader-version',{id:'yesterday'});
 const primary={committedImage:()=>({fallback:'cold-primary'})};
 const object={env:{DB_IN_DO:'on',PHP_IN_DO:'on',REQUEST_FRAMES:'on',DOSQL_READERS:'4',
  DOSQL_READER_METRICS:'on',PHP_RUNTIME:{idFromName:n=>n,get:()=>primary}},ctx:{storage:b,id:{equals:()=>false}}};
 let called=false;
 const read=()=>serveReader(object,new Request('https://example.org/'),()=>{called=true;});
 assert.deepEqual(await read(),{fallback:'cold-primary'});
 object.env.DOSQL_READER_METRICS='off';
 assert.equal(await read(),null);
 assert.equal(called,false);
 assert.deepEqual(b.kv.get('pf-reader-version'),{id:'yesterday'});
});

test('a reader denied by the isolate preflight does no image sync or rendering',async()=>{
 const {serveReader}=await import('../replica.mjs');
 let imageCalls=0, renders=0;
 const primary={committedImage:()=>{ imageCalls++; throw new Error('unexpected image sync'); }};
 const object={env:{DB_IN_DO:'on',PHP_IN_DO:'on',REQUEST_FRAMES:'on',DOSQL_READERS:'4',
  PHP_RUNTIME:{idFromName:n=>n,get:()=>primary}},ctx:{storage:{},id:{equals:()=>false}}};
	const read=()=>serveReader(object,new Request('https://example.org/'),()=>{ renders++; },'reader-isolate',()=> 'unsafe');
	assert.deepEqual(await read(),{fallback:'isolate-busy',isolate:'reader-isolate',gateReason:'unsafe'});
 assert.equal(imageCalls,0);
 assert.equal(renders,0);
 assert.equal(object.readerTail,undefined,'a known refusal does not join the reader queue');
});

test('a queued reader rechecks the preflight before image sync',async()=>{
 const {serveReader}=await import('../replica.mjs');
 const prior=Promise.withResolvers();
	let refusal=null, imageCalls=0;
 const object={env:{DB_IN_DO:'on',PHP_IN_DO:'on',REQUEST_FRAMES:'on',DOSQL_READERS:'4',
  PHP_RUNTIME:{idFromName:n=>n,get:()=>({committedImage:()=>{ imageCalls++; }})}},
  ctx:{storage:{},id:{equals:()=>false}},readerTail:prior.promise};
	const pending=serveReader(object,new Request('https://example.org/'),()=>{ throw new Error('unexpected render'); },null,()=>refusal);
	refusal='active-other';
 prior.resolve();
	assert.deepEqual(await pending,{fallback:'isolate-busy',gateReason:'active-other'});
 assert.equal(imageCalls,0);
 assert.equal(object.waitingReaders,null,'the refused queued cohort is cleared');
});

test('product caches survive only independent post edits and reject replaced dependencies',async()=>{
 const {nextCache}=await import('../replica.mjs');
 const a=store(), q=a.sql.exec;
 q('CREATE TABLE wp_options(option_name TEXT PRIMARY KEY,option_value TEXT)');
 q('CREATE TABLE wp_posts(ID INTEGER PRIMARY KEY,title TEXT)');
 q('CREATE TABLE wp_terms(id INTEGER PRIMARY KEY,term TEXT)');
 q("INSERT INTO wp_posts VALUES(5,'page'),(10,'old')");
 const first=capture(a.sql);
 const keys=['posts\x005','posts\x0010','post_meta\x0010','terms\x002','product_cat_relationships\x0010','taxes\x00tax-rate-classes','products\x0010','terms\x00last_changed','foreign_relationships\x0010'];
 const obj={cachedImage:first.version.id,readerCache:{objectCache:new Map(keys.map(k=>[k,{n:3,exp:0}]))}};
 q("UPDATE wp_posts SET title='updated' WHERE ID=10");
 const second=capture(a.sql,first);
 const keep=patch=>[...nextCache(obj,first.version,patch).objectCache.keys()];
 assert.deepEqual(keep(delta(second,first.version)),[keys[0],...keys.slice(2,6)]);
 q("INSERT INTO wp_terms VALUES(1,'new')");
 assert.deepEqual(keep(delta(capture(a.sql,second),first.version)),[]);
});

test('bounded scalar changes ship only the changed rows from the exact previous revision',()=>{
 const a=store(),b=store(),q=a.sql.exec;
 q('CREATE TABLE wp_actionscheduler_logs(id INTEGER PRIMARY KEY, entry TEXT)');
 q("WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<12282) INSERT INTO wp_actionscheduler_logs SELECT i,'log'||i FROM seq");
 const first=capture(a.sql,null,true);
 install(b,delta(first));
 q("UPDATE wp_actionscheduler_logs SET entry='changed' WHERE id=2");
 q("INSERT INTO wp_actionscheduler_logs VALUES(12283,'new')");
 const second=capture(a.sql,first,true);
 const p=delta(second,first.version);
 assert.equal(p.tables[0].count,2);
 assert.equal(p.tables[0].partial,true);
 const broken=structuredClone(p);broken.tables[0].rows.pop();
 assert.throws(()=>install(b,broken),/incomplete/);
 install(b,p);
 const rows=db=>db.exec('SELECT * FROM wp_actionscheduler_logs ORDER BY id').raw();
 assert.deepEqual(rows(a.sql),rows(b.sql));
 q("DELETE FROM wp_actionscheduler_logs WHERE id=2");
 const third=capture(a.sql,second,true);
 assert(!delta(third,first.version).tables[0].partial);
 const deletion=delta(third,second.version);
 assert(!deletion.tables[0].partial);
 install(b,deletion);
 assert.deepEqual(rows(a.sql),rows(b.sql));
});

test('changing an independent post ID to match rowid invalidates the old ID',async()=>{
 const {nextCache}=await import('../replica.mjs');
 const a=store(),q=a.sql.exec;
 q('CREATE TABLE wp_options(option_name TEXT PRIMARY KEY,option_value TEXT)');
 q('CREATE TABLE wp_posts(ID INTEGER,title TEXT)');
 q("INSERT INTO wp_posts VALUES(5,'page')");
 const first=capture(a.sql);
 const obj={cachedImage:first.version.id,readerCache:{objectCache:new Map([['posts\x005',{n:3,exp:0}]])}};
 q('UPDATE wp_posts SET ID=1');
 const patch=delta(capture(a.sql,first),first.version);
 assert.equal(nextCache(obj,first.version,patch).objectCache.size,0);
});

import { toPhpObject } from '../index/object-transport.mjs';

test('reader engine never advertises a retry when an overloaded object may still commit', async () => {
 for (const [method,path,readers,expected] of [
  ['POST','/checkout','4',500], ['PUT','/order','1',500], ['DELETE','/order','16',500],
  ['GET','/order?_method=POST','4',500], ['GET','/products','4',503],
  ['POST','/checkout','0',503],
 ]) {
  let calls=0;
  const env={DB_IN_DO:'on',PHP_IN_DO:'on',REQUEST_FRAMES:'on',DOSQL_READERS:readers,
   PHP_RUNTIME:{idFromName:n=>n,get:()=>({async fetch(){
    calls++;
    throw Object.assign(new Error('Durable Object is overloaded'),{overloaded:true});
   }})}};
  const req=new Request('https://site.example'+path,{method,headers:{accept:'application/json'}});
  const res=await toPhpObject({siteOrigin:()=> 'https://site.example',memIdOf:async()=>({})},req,env,new URL(req.url));
  assert.equal(res.status,expected,method+path);
  assert.equal(calls,1);
  if (expected===500) {
   assert.equal(res.headers.get('retry-after'),null);
   assert.equal(res.headers.get('x-write-loss'),'unknown');
   assert.equal(res.headers.get('x-isolate-reset'),null);
   assert.equal(res.headers.get('x-platform-error'),'overloaded');
   assert.equal(res.headers.get('cache-control'),'no-store');
   assert.equal((await res.json()).code,'skyphusion_write_loss');
  } else assert.equal(res.headers.get('retry-after'),'5');
 }
});

import {refreshImage, ReaderBudgetError, UnsupportedReaderSchemaError} from '../replica.mjs';

test('oversized snapshots send reads to primary until a fresh capture succeeds',()=>{
 const state={image:{id:'old'}};
 let t=0, attempts=0;
 const now=()=>t;
 const big=()=>{attempts++;throw new ReaderBudgetError('image-bytes');};
 const fresh=old=>{assert.equal(old,null);attempts++;return {id:'new'};};
 assert.throws(()=>refreshImage(state,big,now),ReaderBudgetError);
 assert.equal(state.image,null);
 for(t of [0,1,29999]) assert.equal(refreshImage(state,fresh,now),null);
 assert.equal(attempts,1);
 t=30000;
 assert.deepEqual(refreshImage(state,fresh,now),{id:'new'});
 assert.equal(attempts,2);
 assert.throws(()=>refreshImage(state,big,now),ReaderBudgetError);
 t=29999;
 assert.deepEqual(refreshImage(state,fresh,now),{id:'new'});
 assert.throws(()=>refreshImage(state,()=>{throw new Error('SQLite');},now),/SQLite/);
 assert.deepEqual(refreshImage(state,fresh,now),{id:'new'});
});

test('a compressed full transfer exceeds the former row and byte limits, damaged blocks fail closed',()=>{
 const a=store(),b=store();
 a.sql.exec('CREATE TABLE t(k INTEGER PRIMARY KEY,v TEXT)');
 a.sql.exec("WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<101000) INSERT INTO t SELECT n,printf('%0140d',n) FROM seq");
 const image=capture(a.sql,null,true);
 assert(image.tables[0].bytes<11*1024*1024);
 const patch=delta(image,null);
 const bad=structuredClone(patch);
 const block=bad.tables[0].blocks[0];
 block[block.length-1]^=1;
 assert.throws(()=>install(b,bad),/damaged reader block/);
 assert.equal(b.kv.get('pf-reader-version'),undefined);
 install(b,patch);
 assert.deepEqual(b.sql.exec('SELECT count(*),sum(k),sum(length(v)) FROM t').raw(),[[101000,5100550500,14140000]]);
});

test('compressed data cannot evade decoded work limits',()=>{
 const a=store();
 a.sql.exec('CREATE TABLE t(v TEXT)');
 a.sql.exec("WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<53000) INSERT INTO t SELECT printf('%01024d',n) FROM seq");
 assert.throws(()=>capture(a.sql,null,true),{reason:'image-decoded'});
});

test('large installs batch rows with bounded bindings and abort on a late duplicate',()=>{
 const a=store(),b=store();
 a.sql.exec('CREATE TABLE t(v INTEGER)');
 a.sql.exec('WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<500) INSERT INTO t SELECT n FROM seq');
 const patch=delta(capture(a.sql,null,true),null);
 const exec=b.sql.exec;
 let writes=0;
 b.sql.exec=(sql,...args)=>{
  if(sql.startsWith('INSERT')){writes++;assert(args.length<=96);}
  return exec(sql,...args);
 };
 const bad=structuredClone(patch);
 bad.tables[0].rows[499][0]=1;
 assert.throws(()=>install(b,bad),/UNIQUE/);
 assert.equal(b.kv.get('pf-reader-version'),undefined);
 writes=0;
 install(b,patch);
 assert.equal(writes,16);
 assert.deepEqual(exec('SELECT count(*),sum(v) FROM t').raw(),[[500,125250]]);
});

test('JSON page installs preserve exact strings and bypass lossy scalar conversions',()=>{
 const a=store(), b=store();
 a.sql.exec('CREATE TABLE t(id INTEGER PRIMARY KEY,v TEXT,n NUMERIC)');
 a.sql.exec("WITH RECURSIVE s(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM s WHERE n<1800) INSERT INTO t SELECT n,printf('%06d',n),n FROM s");
 for (const [k,v,n] of [[2,'x\0y',2],[700,'[1,"雪"]',9007199254740991],[800,'\\n',-5],[1500,'a',0.125]])a.sql.exec('UPDATE t SET v=?,n=? WHERE id=?',v,n,k);
 const exec=b.sql.exec;
 let pages=0,bound=0;
 b.sql.exec=(sql,...p)=>{
  if(sql.includes('json_each'))pages++;
  else if(sql.startsWith('INSERT'))bound++;
  return exec(sql,...p);
 };
 install(b,delta(capture(a.sql,null,true),null));
 const q='SELECT id,hex(v),n,typeof(n) FROM t ORDER BY id';
 assert.deepEqual(b.sql.exec(q).raw(),a.sql.exec(q).raw());
 assert(pages>0 && bound>0);
});

test('cold compact rescan skips only identical pages with an identical catalog',()=>{
 const a=store(), b=store();
 const q=(s)=>a.sql.exec(s);
 q('CREATE TABLE items(id INTEGER PRIMARY KEY,v TEXT)');
 q("WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<1200) INSERT INTO items SELECT n,'雪'||n FROM seq");
 q('CREATE TABLE small(x TEXT)');
 q("INSERT INTO small VALUES('one')");
 const first=capture(a.sql,null,true);
 install(b,delta(first));
 function resync(expected) {
  const cold=capture(a.sql,null,true);
  const patch=delta(cold,b.kv.get('pf-reader-version'));
  assert.deepEqual(patch.tables.map(t=>t.name),expected);
  assert(!patch.full);
  install(b,structuredClone(patch));
  for (const t of ['items','small']) {
   const s='SELECT rowid,* FROM '+t+' ORDER BY rowid';
   assert.deepEqual(b.sql.exec(s).raw(),q(s).raw());
  }
  return cold;
 }
 q("UPDATE small SET x='two'");
 resync(['small']);
 q("UPDATE items SET v='new' WHERE id=1200");
 resync(['items']);
 q("DELETE FROM items WHERE id=1");
 const next=resync(['items']);
 q('CREATE INDEX v_idx ON items(v)');
 assert(delta(capture(a.sql,null,true),next.version).full);
});
test('cold compact equality includes plain scalar tables and never conflates binary values',()=>{
 const a=store(),b=store(),q=a.sql.exec;
 q('CREATE TABLE stable(k INTEGER PRIMARY KEY,v TEXT)');
 q("INSERT INTO stable VALUES (1,'雪'), (2,NULL)");
 q('CREATE TABLE binary(v BLOB)');
 q("INSERT INTO binary VALUES(x'01')");
 const first=capture(a.sql,null,true);
 install(b,delta(first));
 q("UPDATE binary SET v=x'02'");
 const second=capture(a.sql,null,true);
 const patch=delta(second,first.version);
 assert.deepEqual(patch.tables.map(t=>t.name),['binary']);
 install(b,patch);
 assert.deepEqual(b.sql.exec('SELECT * FROM binary').raw(),q('SELECT * FROM binary').raw());
 q("UPDATE stable SET v='new' WHERE k=2");
 const third=capture(a.sql,null,true);
 const next=delta(third,second.version);
 assert.deepEqual(next.tables.map(t=>t.name),['binary','stable']);
 install(b,next);
 assert.deepEqual(b.sql.exec('SELECT * FROM stable').raw(),q('SELECT * FROM stable').raw());
});

test('compressed posts send one edit, but a changed ID, missing row or lagged base needs the whole table',()=>{
 for (const alias of [true,false]) {
  const a=store(),b=store(),q=a.sql.exec;
  q('CREATE TABLE wp_posts(ID INTEGER'+(alias?' PRIMARY KEY':'')+',post_title TEXT)');
  q("WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<3200) INSERT INTO wp_posts SELECT i,'old' FROM n");
  const first=capture(a.sql,null,true);
  assert(first.tables[0].blocks);
  install(b,delta(first));
  q("UPDATE wp_posts SET post_title='new' WHERE ID=1700");
  const second=capture(a.sql,first,true);
  const edit=delta(second,first.version);
  assert.equal(edit.tables[0].count,1);
  assert(edit.tables[0].partial);
  install(b,edit);
  assert.deepEqual(b.sql.exec('SELECT * FROM wp_posts').raw(),q('SELECT * FROM wp_posts').raw());
  q("UPDATE wp_posts SET ID=5000 WHERE ID=1700");
  const third=capture(a.sql,second,true);
  const change=delta(third,second.version);
  assert(!change.tables[0].partial);
  install(b,change);
  q("UPDATE wp_posts SET ID=1700 WHERE ID=5000");
  const fourth=capture(a.sql,third,true);
  const restore=delta(fourth,third.version);
  assert(!restore.tables[0].partial);
  install(b,restore);
  q("UPDATE wp_posts SET post_title='last' WHERE ID=1");
  const fifth=capture(a.sql,fourth,true);
  assert(!delta(fifth,first.version).tables[0].partial);
  q('DELETE FROM wp_posts WHERE ID=18');
  assert(!delta(capture(a.sql,fifth,true),fifth.version).tables[0].partial);
 }
});

test('order blocks reuse only a proven contiguous range after restart, edits and missed versions',()=>{
 const a=store(), b=store();
 const q=sql=>a.sql.exec(sql);
 q('CREATE TABLE wp_postmeta(meta_id INTEGER PRIMARY KEY, v TEXT UNIQUE)');
 q("WITH RECURSIVE s(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM s WHERE n<25000) INSERT INTO wp_postmeta SELECT 2*n,'row'||n FROM s");
 const first=capture(a.sql,null,true);
 install(b,structuredClone(delta(first,null)));
 q("UPDATE wp_postmeta SET v='stock' WHERE meta_id=10");
 q("DELETE FROM wp_postmeta WHERE meta_id>48000");
 const next=capture(a.sql,null,true);
 assert.equal(delta(next,first.version).tables[0].count,24000); // older peer
 const request={...first.version,acceptRanges:true};
 const patch=structuredClone(delta(next,request));
 const t=patch.tables[0];
 assert(t.keep && t.count<9000);
 const compare=()=>{
  const sql='SELECT * FROM wp_postmeta ORDER BY meta_id';
  assert.deepEqual(b.sql.exec(sql).raw(),q(sql).raw());
 };
 for(const damage of [
  x=>x.tables[0].keep[0]++,
  x=>x.tables[0].blocks.pop(),
  x=>x.tables[0].blocks.reverse(),
  x=>x.version.ranges[0][1][3]='bad',
  x=>delete x.tables[0].keep,
 ]){
  const bad=structuredClone(patch);
  damage(bad);
  assert.throws(()=>install(b,bad));
  assert.equal(b.kv.get('pf-reader-version').id,first.version.id);
  assert.equal(b.sql.exec('SELECT count(*) FROM wp_postmeta').one()[0],25000);
 }
 install(b,patch);
 compare();
 q("INSERT INTO wp_postmeta VALUES (50001,'new')");
 const missed=capture(a.sql,next,true);
 q("DELETE FROM wp_postmeta WHERE meta_id BETWEEN 39000 AND 39500");
 q("INSERT INTO wp_postmeta VALUES(39001,'replace')");
 const last=capture(a.sql,missed,true);
 const edit=delta(last,{...next.version,acceptRanges:true});
 assert(edit.tables[0].keep);
 install(b,edit);
 compare();
 assert.throws(()=>install(b,patch),/base/);
 q('DELETE FROM wp_postmeta WHERE meta_id<20000');
 const shifted=delta(capture(a.sql,last,true),{...last.version,acceptRanges:true});
 install(b,shifted);
 compare();
});

test('retained order ranges stay exact across sparse writes, rollbacks, delayed consumers and DDL',()=>{
 const a=store(), readers=[store(),store(),store()];
 const q=(s,...params)=>a.sql.exec(s,...params);
 q('CREATE TABLE wp_wc_orders(id INTEGER PRIMARY KEY, stamp TEXT, v REAL)');
 q("WITH RECURSIVE seq(n) AS (VALUES(-7500) UNION ALL SELECT n+1 FROM seq WHERE n<7500) INSERT INTO wp_wc_orders SELECT n,'start',n*0.125 FROM seq");
 let image=capture(a.sql,null,true), kept=0;
 const sql='SELECT _rowid_,* FROM wp_wc_orders ORDER BY _rowid_';
 for(let n=0;n<20;n++){
  q('BEGIN');
  q('UPDATE wp_wc_orders SET stamp=? WHERE id=?','新'+n,(n*337)%7000);
  if(n%3===1) q("INSERT INTO wp_wc_orders SELECT id+30000+?,'copy',v FROM wp_wc_orders WHERE id BETWEEN 1 AND 80",n*100);
  if(n%5===3) q('DELETE FROM wp_wc_orders WHERE id BETWEEN ? AND ?',7000+n*10,7040+n*10);
  q(n%6===2?'ROLLBACK':'COMMIT');
  if(n===12) q('CREATE INDEX by_stamp ON wp_wc_orders(stamp)');
  image=capture(a.sql,n%4===0?null:image,true);
  const expected=q(sql).raw();
  for(const [i,b] of readers.entries()){
   if(n%(i+1)!==0 && n!==19) continue;
   const base=b.kv.get('pf-reader-version');
   const patch=structuredClone(delta(image,base && {...base,acceptRanges:i!==1}));
   if(patch.tables.some(t=>t.keep)){
    assert(i!==1 && !patch.full);
    kept++;
   }
   if(n===12) assert(patch.full);
   install(b,patch);
   assert.deepEqual(b.sql.exec(sql).raw(),expected);
  }
 }
 assert(kept>3);
});
test('store tables retain verified interiors after restarts, never stale post cache entries',async()=>{
 const {nextCache}=await import('../replica.mjs');
 for(const name of ['wp_comments','wp_commentmeta','wp_actionscheduler_actions','wp_actionscheduler_logs','wp_woocommerce_sessions','wp_posts']){
  const a=store(), b=store(), q=a.sql.exec;
  q('CREATE TABLE wp_options(option_name TEXT PRIMARY KEY, option_value TEXT)');
  q('CREATE TABLE '+name+'(ID INTEGER PRIMARY KEY, value TEXT UNIQUE)');
  q("WITH RECURSIVE s(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM s WHERE i<7200) INSERT INTO "+name+" SELECT i,'entry'||i FROM s");
  const first=capture(a.sql,null,true);
  install(b,delta(first,null));
  q("UPDATE "+name+" SET value='changed' WHERE ID=5");
  q("BEGIN");q('DELETE FROM '+name+' WHERE ID=3040');q('ROLLBACK');
  q('DELETE FROM '+name+' WHERE ID>=7100');
  const image=capture(a.sql,null,true);
  const old={...first.version,acceptRanges:true};
  assert.equal(delta(image,old).tables[0].count,7099);
  const patch=delta(image,{...old,acceptStoreRanges:true});
  assert(patch.tables[0].keep && patch.tables[0].count<2800,name);
  const obj={cachedImage:first.version.id,readerCache:{objectCache:new Map([['posts\x005',{n:3,exp:0}]])}};
  assert.equal(nextCache(obj,first.version,patch).objectCache.size,0);
  const bad=structuredClone(patch);
  bad.tables[0].blocks[0][3]^=1;
  assert.throws(()=>install(b,bad));
  assert.equal(b.kv.get('pf-reader-version').id,first.version.id);
  install(b,patch);
  const sql='SELECT * FROM '+name+' ORDER BY ID';
  assert.deepEqual(b.sql.exec(sql).raw(),q(sql).raw());
  q("DELETE FROM "+name+" WHERE ID IN (1920,4600)");
  q("INSERT INTO "+name+" VALUES(8500,'new')");
  install(b,delta(capture(a.sql,null,true),{...image.version,acceptRanges:true,acceptStoreRanges:true}));
  assert.deepEqual(b.sql.exec(sql).raw(),q(sql).raw());
 }
});
test('an oversized store can advance a matching replica only within the decoded install budget',async()=>{
 const {observe}=await import('../replica.mjs');
 const a=store(), b=store();
 a.sql.exec('CREATE TABLE wp_comments(v TEXT)');
 const load=(start,end)=>a.sql.exec("WITH RECURSIVE seq(n) AS (VALUES(?) UNION ALL SELECT n+1 FROM seq WHERE n<?) INSERT INTO wp_comments SELECT printf('%01024d',n) FROM seq",start,end);
 load(1,32000);
 const first=capture(a.sql,null,true,true);
 install(b,delta(first,null));
 load(32001,53000);
 const second=capture(a.sql,first,true,true);
 assert.throws(()=>delta(second,null),{reason:'patch-decoded'});
 assert.throws(()=>delta(second,first.version),{reason:'patch-decoded'});
 const base={...first.version,acceptRanges:true,acceptStoreRanges:true};
 const patch=delta(second,base);
 assert.ok(patch.tables[0].keep);
 assert.equal(patch.tables[0].count,53000-first.version.ranges[0].slice(...patch.tables[0].keep).reduce((n,r)=>n+r[2],0));
 install(b,patch);
 assert.deepEqual(b.sql.exec('SELECT count(*),sum(CAST(v AS INTEGER)) FROM wp_comments').raw(),[[53000,1404526500]]);
 const missed=await observe({},null,fn=>fn(),()=>second);
 assert.equal(missed.fallback,'patch-decoded');
 assert.equal(delta(second,second.version).tables.length,0);
 load(53001,68000);
 assert.throws(()=>capture(a.sql,second,true,true),{reason:'image-decoded'});
});

test('incremental scans can exceed 384000 rows but cold installs and per-reader work stay bounded',async()=>{
 const a=store(), b=store();
 a.sql.exec('CREATE TABLE t(v INTEGER)');
 a.sql.exec('WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<10000) INSERT INTO t SELECT n FROM seq');
 const initial=capture(a.sql,null,true,true);
 install(b,delta(initial,null));
 a.sql.exec('CREATE TABLE u(v INTEGER)');
 a.sql.exec('WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<374000) INSERT INTO u SELECT n FROM seq');
 const boundary=capture(a.sql,null,true,true);
 install(b,delta(boundary,initial.version));
 a.sql.exec('INSERT INTO t VALUES(10001)');
 const next=capture(a.sql,boundary,true,true);
 assert.throws(()=>delta(next,null),{reason:'patch-rows'});
 assert.throws(()=>delta(next,initial.version),{reason:'patch-rows'});
 const patch=delta(next,boundary.version);
 assert.equal(patch.tables.length,1);
 assert.equal(patch.tables[0].count,1);
 install(b,patch);
 assert.equal(b.sql.exec('SELECT COUNT(*) FROM u').one()[0],374000);
 assert.equal(b.sql.exec('SELECT MAX(v) FROM t').one()[0],10001);
 a.sql.exec('WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<64000) INSERT INTO t SELECT n FROM seq');
 assert.throws(()=>capture(a.sql,next,true,true),{reason:'image-rows'});
});

test('restore from 74de89e5 discards clean marks and a warm image, including between parts', async () => {
 const {readFileSync}=await import('node:fs');
 const {importInto,dumpTo,createDbState}=await import('../index/db-bridge.mjs');
 const legacy=readFileSync(new URL('./replica-74de89e5.ndjson',import.meta.url),'utf8');
 for (const split of [false,true]) {
  const a=store(), b=store(), state={image:null};
  const sync=()=>{
   state.image=capture(a.sql,state.image,true,true);
   const patch=delta(state.image,b.kv.get('pf-reader-version'));
   if (patch.full || patch.tables.length) install(b,patch);
   return b.sql.exec('SELECT title FROM wp_posts').raw();
  };
  const restore=(text,append=false)=>importInto(a.sql,a,text,!append,append,state);
  restore(legacy);
  a.sql.exec("UPDATE wp_posts SET title='Version99'");
  assert.deepEqual(sync(),[['Version99']]);
  const old=state.image;
  assert.throws(()=>restore(legacy+'{"error":"stop"}'));
  assert.equal(state.image,old);
  assert.deepEqual(sync(),[['Version99']]);
  if (split) {
   const lines=legacy.split('\n');
   restore(lines.slice(0,2).join('\n'));
   assert.equal(state.image,null);
   assert.throws(()=>sync(),/active import/);
   restore(lines.slice(2).join('\n'),true);
  } else restore(legacy);
  assert.deepEqual(a.sql.exec("SELECT name FROM sqlite_master WHERE name GLOB '_wp_replica_*'").raw(),[]);
  assert.equal(state.image,null);
  assert.deepEqual(sync(),[['Version71']]);
  a.sql.exec("UPDATE wp_posts SET title='_wp_replica_dirty'");
  assert.deepEqual(sync(),[['_wp_replica_dirty']]);
  a.sql.exec('CREATE TABLE _wp_replica_notes(v TEXT)');
  a.sql.exec("INSERT INTO _wp_replica_notes VALUES('keep')");
  let text='';
  await dumpTo({write:async b=>{text+=new TextDecoder().decode(b);},close:async()=>{}},{},'object',{...createDbState(),sqlDb:a.sql});
  const records=text.trim().split('\n').map(line=>JSON.parse(line));
  assert.deepEqual(records.at(-1),{end:true,rows:2,ints:'exact'});
  assert.ok(records.every(r=>!/_wp_replica_(dirty|watch_)/.test(r.sql)));
  restore(text);
  assert.deepEqual(a.sql.exec('SELECT v FROM _wp_replica_notes').raw(),[['keep']]);
  assert.deepEqual(sync(),[['_wp_replica_dirty']]);
 }
});
