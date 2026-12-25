import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sqliteStore } from './sqlite.mjs';
import { actions, reservedActions } from './actions.mjs';

const schema = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');

test('store restricts grant actions to the declared vocabulary', () => {
  const { db, close } = sqliteStore(':memory:');
  try {
    db.exec(schema);
    db.exec("INSERT INTO tenants VALUES ('t'); INSERT INTO principals VALUES ('t','p'); INSERT INTO sites (tenant, id) VALUES ('t','s')");
    const insert = db.prepare('INSERT INTO grants VALUES (?, ?, ?, ?)');
    for (const action of Object.values(actions)) insert.run('t', 'p', 's', action);
    assert.throws(() => insert.run('t', 'p', 's', 'sites.raed'));
    assert.throws(() => db.exec("UPDATE grants SET action = 'sites.raed'"));
    assert.deepEqual(db.prepare('SELECT action FROM grant_actions ORDER BY action').all().map(x => x.action),
      [...Object.values(actions), ...reservedActions].sort());
    assert.deepEqual(reservedActions.filter(word => Object.values(actions).includes(word)), []);
  } finally { close(); }
});

test('schema upgrade preserves legacy grants and blocks new unknown actions', () => {
  const { db, close } = sqliteStore(':memory:');
  try {
    db.exec("CREATE TABLE grants (tenant TEXT NOT NULL, principal TEXT NOT NULL, site TEXT, action TEXT NOT NULL); INSERT INTO grants VALUES ('t','p','s','legacy.action')");
    db.exec(schema);
    db.exec(schema);
    assert.equal(db.prepare('SELECT action FROM grants').get().action, 'legacy.action');
    assert.throws(() => db.exec("INSERT INTO grants VALUES ('t','p','s','new.action')"));
    assert.throws(() => db.exec("UPDATE grants SET action = 'new.action'"));
  } finally { close(); }
});
