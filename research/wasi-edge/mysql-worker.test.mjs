import assert from 'node:assert/strict';
import { timingSafeEqual } from 'node:crypto';
import worker from './mysql-worker.mjs';

crypto.subtle.timingSafeEqual ??= timingSafeEqual;
const env = { PF_DURABLE_SECRET: 'test-bridge-key' };
const send = (body, key = env.PF_DURABLE_SECRET) => worker.fetch(new Request('https://example.invalid/fixture/mysql', {
  method: 'POST', headers: { authorization: 'Bearer ' + key }, body: JSON.stringify(body),
}), env);

assert.equal((await send({ mysql: 'SELECT 1' }, 'test-probe-key')).status, 404);
for (const query of ['SET autocommit = 0', '/* comment */ SELECT 1', 'SELECT SLEEP(1)', 'SELECT 1; SELECT 2', 'SELECT 1 INTO @x']) {
  assert.equal((await send({ mysql: query })).status, 400);
  assert.equal((await send({ readBatch: [query] })).status, 400);
}
for (const query of [
  'SELECT café',
  'SELECT `café`',
  'SELECT "café"(1)',
  'SELECT 1 OR`SLEEP`(0)',
  'SELECT 1 OR"SLEEP"(0)',
  'SELECT 1 AND`BENCHMARK`(1,1)',
]) {
  assert.equal((await send({ mysql: query })).status, 400, query);
  assert.equal((await send({ readBatch: [query] })).status, 400, query);
}

const read = await send({ mysql: 'SELECT 1' });
assert.equal(read.status, 200);
assert.deepEqual(await read.json(), { ok: false, error: 'MySQL query failed', errno: 2000 });

for (const query of ["SELECT 'put into; # --'", "SELECT 'quoted ''into'' here'", 'SELECT "into; # --"', "SELECT 'café'", 'SELECT "café"']) {
  assert.equal((await send({ mysql: query })).status, 200);
}
for (const query of ['SELECT WAIT_FOR_EXECUTED_GTID_SET(1)', 'SELECT `SLEEP`(1)', "SELECT 'open"]) {
  assert.equal((await send({ mysql: query })).status, 400);
}
