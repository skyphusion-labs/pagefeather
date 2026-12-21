import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import test from 'node:test';
import { capture, delta, install, readerCount, eligible, readerQuery } from '../replica.mjs';

class MapStorage extends Map { put(k,v) { this.set(k,v); } }
function store() {
 const db = new DatabaseSync(':memory:');
 return {kv:new MapStorage(),sql:{exec(sql,...p) {
  const stmt=db.prepare(sql);
  stmt.setReturnArrays(true);
  const rows=stmt.all(...p);
  return { raw:()=>rows, toArray:()=>rows, one:()=>rows[0] };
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
 install(b,delta(newer,v.version));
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
 const rebuild=delta(third,null);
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
 });
 await run(false);await run(true);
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
