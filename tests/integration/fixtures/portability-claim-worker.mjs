import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { sqliteAuthority, sqliteStateAdapter } from '../../../management/state-sqlite.mjs';
import { approvalStore } from '../../../management/fixtures/store-v1.mjs';

const db = new DatabaseSync(workerData.store);
const control = new DatabaseSync(workerData.control);
try {
  control.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA busy_timeout = 5000');
  const authority = sqliteAuthority(control);
  const adapter = sqliteStateAdapter(db, { storeId: 'original', controllerId: 'local', authority });
  parentPort.postMessage('ready');
  if (Atomics.wait(new Int32Array(workerData.gate), 0, 0, 10000) === 'timed-out') throw Error('Fixture gate timed out');
  const result = adapter.runWrite(workerData.lease, () => approvalStore(db).claim(workerData.claim, 230));
  parentPort.postMessage(result.kind);
} finally { db.close(); control.close(); }
