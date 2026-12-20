import { parentPort, workerData } from 'node:worker_threads';
import { sqliteStore } from '../../../management/sqlite.mjs';
import { approvalStore } from '../../../management/approvals.mjs';

const store = sqliteStore(workerData.path);
try {
  const approvals = approvalStore(store.db);
  parentPort.postMessage('ready');
  Atomics.wait(new Int32Array(workerData.gate), 0, 0);
  parentPort.postMessage(approvals.claim(workerData.input, 200).kind);
} finally { store.close(); }
