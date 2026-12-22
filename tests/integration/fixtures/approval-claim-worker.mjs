import { parentPort, workerData } from 'node:worker_threads';
import { sqliteStore } from '../../../management/sqlite.mjs';
import { openStore } from '../../../management/fixtures/store-v2.mjs';

const store = sqliteStore(workerData.path);
try {
  const { operations } = openStore(store.db);
  parentPort.postMessage('ready');
  Atomics.wait(new Int32Array(workerData.gate), 0, 0);
  parentPort.postMessage((await operations.claim(workerData.input)).kind);
} finally { store.close(); }
