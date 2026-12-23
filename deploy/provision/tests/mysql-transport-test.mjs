import assert from 'node:assert/strict';
import { mysqlTransport, connectionBudget } from '../mysql-transport.mjs';

const hd = { name: 'HYPERDRIVE', type: 'hyperdrive' };
const select = text => ({ name: 'MYSQL_TRANSPORT', type: 'plain_text', text });
const secrets = ['HOST', 'DATABASE', 'USER', 'PASSWORD'].map(field => ({
  name: 'MYSQL_DIRECT_' + field, type: 'secret_text',
}));
const direct = [select('direct'), ...secrets];
const extra = { name: 'REPORTING', type: 'hyperdrive' };
assert.equal(mysqlTransport([hd]), 'hyperdrive');
assert.equal(mysqlTransport([extra, hd]), 'hyperdrive');
assert.equal(mysqlTransport([select('hyperdrive'), hd, extra]), 'hyperdrive');
assert.equal(mysqlTransport([select('hyperdrive'), hd]), 'hyperdrive');
assert.equal(mysqlTransport(direct), 'direct');
for (const bad of [
  [], [extra], [extra, select('hyperdrive')], [extra, { name: 'HYPERDRIVE', type: 'plain_text' }],
  [hd, { name: 'HYPERDRIVE', type: 'plain_text' }], [hd, hd], [hd, ...direct], [hd, select('direct')], [hd, select('other')],
  [hd, select('hyperdrive'), select('hyperdrive')], [hd, secrets[0]], secrets,
  [...direct, secrets[0]], [...direct, { type: 'secret_text', name: 'MYSQL_DIRECT_OTHER' }],
  [...direct, { name: 'HYPERDRIVE', type: 'plain_text' }],
  [...direct, { name: 'OTHER', type: 'hyperdrive' }],
  ...direct.map((_, i) => direct.filter((_, j) => i !== j)),
  ...direct.map((_, i) => direct.map((b, j) => i === j ? { ...b, type: 'json' } : b)),
]) assert.equal(mysqlTransport(bad), null);

const budget = { maximum: 683, reserve: 10, otherCaps: [500, 73], siteCap: 100, isolates: 100 };
assert.equal(connectionBudget(budget), true);
for (const patch of [{ maximum: 682 }, { reserve: 0 }, { otherCaps: [0] }, { otherCaps: [null] },
  { otherCaps: Array(1) }, { siteCap: 99 }, { isolates: 101 }, { isolates: '100' },
  ...Object.keys(budget).map(key => ({ [key]: undefined })),
]) assert.equal(connectionBudget({ ...budget, ...patch }), false);
