import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import test from 'node:test';
import { capture, delta, install, readerCount, eligible, readerQuery } from '../replica.mjs';

function store() {
 const db = new DatabaseSync(':memory:');
 return {sql:{exec(sql,...p) {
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
 assert.equal(capture(a.sql,v).id,v.id);
 q('DELETE FROM t WHERE id=1'); q("UPDATE t SET data=x'0011'"); q("INSERT INTO t VALUES(3,'aa')");
 const next=capture(a.sql,v);
 const patch=delta(next,v.id);
 assert.equal(patch.tables.length,1);
 assert.throws(()=>install(b,{...patch,tables:[...patch.tables,{name:'missing',rows:[]}]}));
 assert.equal(b.sql.exec('SELECT id FROM t').raw()[0][0],1);
 install(b,patch);
 assert.deepEqual(b.sql.exec('SELECT * FROM t').raw(),q('SELECT * FROM t').raw());
 q('ALTER TABLE t ADD COLUMN c TEXT'); q('DROP TABLE other');
 const newer=capture(a.sql,next);
 assert(delta(newer,v.id).full);
 install(b,delta(newer,v.id));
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
