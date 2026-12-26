// The provider rules that the store needs, one check for each. They run in
// this order before any race, and the first failure stops the run.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SCHEMA_DIGEST, SCHEMA_VERSION, migrateStore, schemaDigest, schemaStatements } from '../schema.mjs';
import { checkedCopy } from '../fixtures/checked-copy.mjs';
import { NOW, StoreError } from '../store-driver.mjs';

const version1 = readFileSync(new URL('../fixtures/schema-v1.sql', import.meta.url), 'utf8');
const version3 = readFileSync(new URL('../fixtures/schema-v3.sql', import.meta.url), 'utf8');
const s = (sql, ...params) => ({ sql, params });

// Remove each table. Tables that refer to others are newer, so they go first.
export async function emptyStore(driver) {
  const { rows } = await driver.read(s("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite!_%' ESCAPE '!' AND name NOT LIKE '!_%' ESCAPE '!' AND name NOT LIKE 'libsql!_%' ESCAPE '!' ORDER BY rowid DESC"));
  if (rows.length) await driver.atomic(rows.map(({ name }) => s('DROP TABLE "' + name + '"')));
}

// A third value of true marks a check that starts with an empty store. A check
// can use what the checks before it made, back to the last one with that mark.
export function assumptions(schemaText) {
  const rows = async (d, sql, ...params) => (await d.read(s(sql, ...params))).rows;
  const count = async (d, table) => (await rows(d, 'SELECT count(*) AS n FROM ' + table))[0].n;
  const refused = async (promise, what) => {
    const error = await promise.then(() => null, e => e);
    assert.ok(error instanceof StoreError, what + ' was accepted');
    assert.equal(error.kind, 'unavailable', what + ': ' + error.cause?.message);
  };
  return [
    ['changes() gives the count of the previous statement in a transaction', async d => {
      await d.atomic([s('CREATE TABLE probe_a (id INTEGER PRIMARY KEY, n INTEGER UNIQUE)'), s('CREATE TABLE probe_guard (ok INTEGER CHECK (ok = 1))')]);
      const result = await d.atomic([
        s('INSERT INTO probe_a (id, n) VALUES (1, 1), (2, 2), (3, 3)'), s('SELECT changes() AS n'),
        s('UPDATE probe_a SET n = n + 10 WHERE id > 1'), s('SELECT changes() AS n'),
        s('UPDATE probe_a SET n = 0 WHERE id = 99'), s('SELECT changes() AS n'),
        s('INSERT INTO probe_a (id, n) SELECT 9, 9 WHERE 1 = 0'), s('SELECT changes() AS n')]);
      assert.deepEqual([1, 3, 5, 7].map(i => result[i].rows[0].n), [3, 2, 0, 0]);
      // The form that the store uses, both ways.
      await d.atomic([s('UPDATE probe_a SET n = 5 WHERE id = 1'), s('INSERT INTO probe_guard SELECT 0 WHERE changes() = 0')]);
      await refused(d.atomic([s('UPDATE probe_a SET n = 6 WHERE id = 1'), s('UPDATE probe_a SET n = 7 WHERE id = 99'),
        s('INSERT INTO probe_guard SELECT 0 WHERE changes() = 0')]), 'an effect with no row');
      assert.equal((await rows(d, 'SELECT n FROM probe_a WHERE id = 1'))[0].n, 5);
    }],
    ['a failed CHECK or RAISE(ABORT) cancels the whole transaction', async d => {
      await d.atomic([s("CREATE TRIGGER probe_stop BEFORE DELETE ON probe_a BEGIN SELECT RAISE(ABORT, 'probe'); END")]);
      await refused(d.atomic([s('INSERT INTO probe_a VALUES (20, 20)'), s('INSERT INTO probe_guard VALUES (0)'), s('INSERT INTO probe_a VALUES (21, 21)')]), 'a failed CHECK');
      await refused(d.atomic([s('INSERT INTO probe_a VALUES (22, 22)'), s('DELETE FROM probe_a WHERE id = 1')]), 'RAISE(ABORT)');
      assert.equal(await count(d, 'probe_a'), 3);
      assert.equal(await count(d, 'probe_guard'), 0);
    }],
    ['INSERT ... SELECT ... WHERE works with no FROM and with ON CONFLICT DO UPDATE', async d => {
      const upsert = on => s('INSERT INTO probe_a (id, n) SELECT ?, ? WHERE 1 = ? ON CONFLICT (id) DO UPDATE SET n = excluded.n + probe_a.id', 4, 40, on);
      const result = await d.atomic([upsert(0), upsert(1), upsert(1)]);
      assert.deepEqual(result.map(r => r.changes), [0, 1, 1]);
      assert.equal((await rows(d, 'SELECT n FROM probe_a WHERE id = 4'))[0].n, 44);
    }],
    ['a partial unique index and a RAISE trigger refuse a row', async d => {
      await d.atomic([s('CREATE TABLE probe_p (id INTEGER PRIMARY KEY, site TEXT, state TEXT)'),
        s("CREATE UNIQUE INDEX probe_active ON probe_p(site) WHERE state = 'running'"),
        s("CREATE TRIGGER probe_word BEFORE INSERT ON probe_p WHEN NEW.state = 'bad' BEGIN SELECT RAISE(ABORT, 'probe'); END"),
        s("INSERT INTO probe_p VALUES (1, 's', 'running'), (2, 's', 'done'), (3, 's', 'done')")]);
      await refused(d.atomic([s("INSERT INTO probe_p VALUES (4, 's', 'running')")]), 'a second running row');
      await refused(d.atomic([s("INSERT INTO probe_p VALUES (5, 's', 'bad')")]), 'a bad word');
      assert.equal(await count(d, 'probe_p'), 3);
    }],
    ['the database clock has milliseconds and one value in each statement', async d => {
      const seen = [];
      for (let i = 0; i < 5; i++) {
        const [row] = await rows(d, `WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 20000)
          SELECT min(${NOW.sql}) AS low, max(${NOW.sql}) AS high, count(*) AS n FROM c`);
        assert.equal(row.n, 20000);
        assert.equal(row.low, row.high, 'the clock moved in one statement');
        seen.push(row.low);
      }
      assert.ok(seen.some(ms => ms % 1000 !== 0) && new Set(seen).size > 1, 'no milliseconds');
      assert.ok(seen.every((ms, i) => !i || ms >= seen[i - 1]), 'the clock went back');
      const skew = Math.abs(seen[4] - Date.now());
      assert.ok(skew < 60000, 'the database clock is wrong');
      return 'difference from this computer: ' + skew + ' ms, request time included';
    }],
    ['the reply has the count of each statement', async d => {
      await d.atomic([s('CREATE TABLE probe_log (n INTEGER)'),
        s('CREATE TRIGGER probe_copy AFTER INSERT ON probe_p BEGIN INSERT INTO probe_log VALUES (1), (2); END')]);
      const result = await d.atomic([s('UPDATE probe_a SET n = n + 100'), s('UPDATE probe_a SET n = 1 WHERE id = 99'),
        s('INSERT INTO probe_a (id, n) SELECT 5, 5 WHERE 1 = 1'), s("INSERT INTO probe_p VALUES (6, 't', 'done')")]);
      assert.deepEqual(result.slice(0, 3).map(r => r.changes), [4, 0, 1]);
      // The store reads only the count of the audit insert, and no trigger writes there.
      return 'rows that a trigger writes are ' + (result[3].changes === 1 ? 'not counted' : 'counted (1 row gave ' + result[3].changes + ')');
    }],
    ['sqlite_master and PRAGMA table_info can be read', async d => {
      assert.equal((await rows(d, "SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'probe_p' ORDER BY name")).length, 2);
      assert.deepEqual((await rows(d, 'PRAGMA table_info(probe_p)')).map(r => r.name), ['id', 'site', 'state']);
    }],
    ['the migration renames and drops tables in one transaction, and the schema digest is equal', async d => {
      await emptyStore(d);
      await d.atomic(schemaStatements(version1));
      await d.atomic([s("INSERT INTO tenants VALUES ('t')"), s("INSERT INTO principals VALUES ('t', 'p')"),
        s("INSERT INTO sites VALUES ('t', 's')"), s(`INSERT INTO operations VALUES ('a', 't', 'p', 's', 'k', 'd', 'unknown', 1, 2, '{}', NULL, 'sites.write', 'd')`)]);
      assert.deepEqual(await migrateStore(d, schemaText, await checkedCopy(d)), { from: 1, to: SCHEMA_VERSION });
      assert.equal((await rows(d, 'SELECT state FROM operations'))[0].state, 'unknown');
      assert.equal(await schemaDigest(d), SCHEMA_DIGEST, 'migrated store');
      await emptyStore(d);
      await d.atomic(schemaStatements(version3));
      await d.atomic([s("INSERT INTO tenants VALUES ('t')"), s("INSERT INTO sites VALUES ('t', 'a', 'active'), ('t', 'b', 'pending')")]);
      const copy = await checkedCopy(d);
      await refused(migrateStore(d, schemaText, await checkedCopy(d, { head: '[1,"x","[]"]' })), 'a head that is not that of the copy');
      assert.deepEqual(await migrateStore(d, schemaText, copy), { from: 3, to: SCHEMA_VERSION });
      assert.deepEqual((await rows(d, 'SELECT state FROM sites ORDER BY id')).map(r => r.state), ['active', 'pending']);
      assert.equal(await schemaDigest(d), SCHEMA_DIGEST, 'migrated version 3 store');
      await emptyStore(d);
      assert.deepEqual(await migrateStore(d, schemaText), { from: 0, to: SCHEMA_VERSION });
      assert.equal(await schemaDigest(d), SCHEMA_DIGEST, 'new store');
    }, true],
    ['foreign keys are enforced', async d => {
      await refused(d.atomic([s("INSERT INTO sites (tenant, id) VALUES ('none', 's')")]), 'a site of no tenant');
      assert.equal(await count(d, 'sites'), 0);
    }],
    ['a bound null matches IS, and a bound integer acts as an integer', async d => {
      await d.atomic([s("INSERT INTO tenants VALUES ('t')"), s("INSERT INTO principals VALUES ('t', 'p')"), s("INSERT INTO sites (tenant, id) VALUES ('t', 's')"),
        s('INSERT INTO grants VALUES (?, ?, ?, ?), (?, ?, ?, ?)', 't', 'p', null, 'sites.read', 't', 'p', 's', 'sites.read'),
        s('INSERT INTO tokens VALUES (?, ?, ?, ?, ?)', 'd', 't', 'p', 1780000000123, null)]);
      const grants = site => rows(d, 'SELECT count(*) AS n FROM grants WHERE site IS ?', site);
      assert.deepEqual([(await grants(null))[0].n, (await grants('s'))[0].n, (await grants('x'))[0].n], [1, 1, 0]);
      const [row] = await rows(d, 'SELECT typeof(expires_at) AS stored, typeof(revoked_at) AS missing, expires_at AS value, expires_at = ? AS same, 1 = ? AS one, typeof(?) AS bound FROM tokens',
        1780000000123, 1, 1);
      const { bound, ...rest } = row;
      assert.deepEqual(rest, { stored: 'integer', missing: 'null', value: 1780000000123, same: 1, one: 1 });
      return 'SQLite type of a bound integer: ' + bound;
    }],
    ['no other write commits between the statements of one transaction', async d => {
      await d.atomic([s('CREATE TABLE probe_iso (n INTEGER)'), s('INSERT INTO probe_iso VALUES (0)')]);
      const add = s('UPDATE probe_iso SET n = n + 1'), see = s('SELECT n FROM probe_iso');
      // Work between the two reads, so that another transaction has time to enter.
      const work = s('WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 50000) SELECT max(i) AS n FROM c');
      const all = await Promise.all(Array.from({ length: 8 }, () => d.atomic([see, add, see, work, add, see])));
      const seen = all.map(result => [0, 2, 5].map(i => result[i].rows[0].n));
      for (const [first, second, third] of seen) assert.deepEqual([second, third], [first + 1, first + 2], 'another write is visible');
      assert.deepEqual(seen.map(([first]) => first).sort((a, b) => a - b), [0, 2, 4, 6, 8, 10, 12, 14]);
    }],
    ['an error reply has the right meaning', async d => {
      const kindOf = promise => promise.then(() => 'stored', error => error.kind);
      const audit = (claim, digest) => s('INSERT INTO audit (claim_id, event, subject, actor, at, digest) VALUES (?, ?, ?, ?, 1, ?)', claim, 'probe', 'x', 'x', digest);
      await d.atomic([audit('probe-1', 'one')]);
      assert.equal(await kindOf(d.atomic([audit('probe-1', 'two')])), 'unavailable', 'the same claim');
      assert.equal(await kindOf(d.atomic([audit('probe-2', 'two'), s("INSERT INTO tenants VALUES ('t')")])), 'unavailable', 'a constraint');
      // Both answers are true here, because nothing is stored. 'stored' is not.
      assert.notEqual(await kindOf(d.atomic([audit('probe-3', 'three'), s('INSERT INTO no_such_table VALUES (1)')])), 'stored', 'another error');
      assert.deepEqual((await rows(d, "SELECT claim_id FROM audit WHERE event = 'probe'")).map(r => r.claim_id), ['probe-1']);
    }],
    ['counts and integers in a reply are numbers', async d => {
      const result = await d.atomic([s('UPDATE probe_iso SET n = 0'), s('SELECT changes() AS n, ? AS most, ? AS least', Number.MAX_SAFE_INTEGER, -5)]);
      assert.strictEqual(result[0].changes, 1);
      assert.deepStrictEqual({ ...result[1].rows[0] }, { n: 1, most: Number.MAX_SAFE_INTEGER, least: -5 });
      assert.strictEqual((await rows(d, 'SELECT version FROM schema_version'))[0].version, SCHEMA_VERSION);
    }],
    ['a transaction can be larger than any that the store sends', async d => {
      // The store sends at most 26 parameters, 5 statements, 2298 characters of
      // SQL in one statement, and a request text of 65536 characters.
      const text = 'x'.repeat(65536), many = Array.from({ length: 60 }, (_, i) => i);
      const result = await d.atomic([s('CREATE TABLE probe_big (n INTEGER, body TEXT)'),
        s('INSERT INTO probe_big VALUES (?, ?)', 1, text),
        s('SELECT ' + many.map(() => '?').join(' + ') + ' AS n', ...many),
        s('SELECT 1 AS n /* ' + 'y'.repeat(10000) + ' */'),
        ...many.slice(0, 16).map(n => s('UPDATE probe_big SET n = ?', n))]);
      assert.deepEqual([result.length, result[2].rows[0].n], [20, 1770]);
      assert.equal((await rows(d, 'SELECT body FROM probe_big'))[0].body, text);
    }],
    ['a read and a write see the same database clock', async d => {
      const clock = s('SELECT ' + NOW.sql + ' AS at'), seen = [];
      for (let i = 0; i < 4; i++) {
        seen.push((await d.read(clock)).rows[0].at);
        seen.push((await d.atomic([s('UPDATE probe_iso SET n = 1'), clock]))[1].rows[0].at);
      }
      assert.ok(seen.every((at, i) => !i || at >= seen[i - 1]), 'the clock went back');
      return 'the clock after a failover is not tested';
    }],
    ['a changed version 1 store is refused and stays version 1', async d => {
      await emptyStore(d);
      await d.atomic([...schemaStatements(version1), s('CREATE TABLE probe_extra (x)')]);
      const before = await schemaDigest(d);
      await refused(migrateStore(d, schemaText, await checkedCopy(d)), 'a store with an extra table');
      assert.equal(await schemaDigest(d), before);
      assert.deepEqual((await rows(d, 'SELECT version FROM schema_version')).map(r => r.version), [1]);
    }, true],
  ];
}
