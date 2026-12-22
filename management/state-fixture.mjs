// Synthetic local data for snapshot and handoff tests. No provider access.
// The transfer format supports schema version 1 only, so these stores use it.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { operationStore } from './operations.mjs';
import { approvalStore } from './approvals.mjs';
import { initializeAuthority, initializeStoreIdentity, sqliteAuthority, sqliteStateAdapter } from './state-sqlite.mjs';

export const FIXTURE_AT = 1000;
export const FIXTURE_BINDINGS = [{ tenant: 'tenant-a', site: 'site-a', ready: true }];
export function createStateFixture() {
  const control = new DatabaseSync(':memory:');
  const databases = [];
  function store(storeId) {
    const db = new DatabaseSync(':memory:');
    databases.push(db);
    db.exec(readFileSync(new URL('./fixtures/schema-v1.sql', import.meta.url), 'utf8'));
    operationStore(db);
    approvalStore(db);
    initializeStoreIdentity(db, storeId);
    return { db, storeId };
  }
  const a = store('store-a');
  const b = store('store-b');
  const c = store('store-c');
  a.db.exec(`
    INSERT INTO tenants VALUES ('tenant-a');
    INSERT INTO principals VALUES ('tenant-a', 'requester'), ('tenant-a', 'approver');
    INSERT INTO sites VALUES ('tenant-a', 'site-a');
    INSERT INTO grants VALUES ('tenant-a', 'requester', 'site-a', 'sites.write'),
      ('tenant-a', 'approver', 'site-a', 'operations.approve');
  `);
  const token = a.db.prepare('INSERT INTO tokens VALUES (?, ?, ?, ?, ?)');
  token.run('a'.repeat(64), 'tenant-a', 'requester', 999999, null);
  token.run('b'.repeat(64), 'tenant-a', 'approver', 900, 800);
  const operation = a.db.prepare('INSERT INTO operations VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const states = ['queued', 'completed', 'partial', 'unknown'];
  for (let i = 0; i < states.length; i++) {
    operation.run('op-' + i, 'tenant-a', 'requester', 'site-a', 'key-' + i, String(i).repeat(64),
      states[i], 10 + i, 20 + i, '{"command":"write"}', null, 'sites.write', 'a'.repeat(64));
  }
  a.db.prepare('INSERT INTO approvals VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'approval-a', 'approver', 'requester', 'tenant-a', 'site-a', 'op-0', 950, 700,
    'c'.repeat(64), 'revision-a', 'sites.write', 'a'.repeat(64), 'b'.repeat(64));
  const lease = initializeAuthority(control, { storeId: a.storeId, controllerId: 'local-a' });
  const authority = sqliteAuthority(control, { fixtureActivation: true });
  const adapt = (item, controllerId) => sqliteStateAdapter(item.db, { storeId: item.storeId, controllerId, authority });
  return { authority, lease, source: adapt(a, 'local-a'), destination: adapt(b, 'container-b'), third: adapt(c, 'local-a'), shared: adapt(a, 'container-b'),
    sourceDb: a.db, destinationDb: b.db, thirdDb: c.db,
    close() { for (const db of databases) db.close(); control.close(); } };
}
