import assert from 'node:assert/strict';
import { mysqlTransport, connectionBudget, siteConnections } from '../mysql-transport.mjs';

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

import { DIRECT_CONNECTIONS } from '../mysql-transport.mjs';
// #4445: `worker update` and `worker rollback` do not check the connection limit, so a new number must be said.
assert.deepEqual({ ...DIRECT_CONNECTIONS }, { isolate: 2, cronObject: 4, poolObject: 1 },
  'DIRECT_CONNECTIONS changed: put a line in the release notes that tells the operator of a direct site to run '
  + 'the stage check of the new release before `worker update`');

// #4438: what one site needs, the number the stage command prints.
assert.equal(siteConnections({ isolates: 1, cronObject: false, poolObjects: 0 }), 2);
assert.equal(siteConnections({ isolates: 1, cronObject: true, poolObjects: 32 }), 38);
// #4428: 40 isolates, the cron object and 16 pool objects fill the site limit of 100 exactly.
const budget = { maximum: 683, reserve: 10, otherCaps: [500, 73], siteCap: 100, isolates: 40, cronObject: true, poolObjects: 16 };
assert.equal(connectionBudget(budget), true);
for (const patch of [{ maximum: 682 }, { reserve: 0 }, { otherCaps: [0] }, { otherCaps: [null] },
  { otherCaps: Array(1) }, { siteCap: 99 }, { isolates: 41 }, { isolates: '40' }, { poolObjects: 17 },
  { poolObjects: -1 }, { poolObjects: '16' }, { cronObject: 'on' },
  ...Object.keys(budget).map(key => ({ [key]: undefined })),
]) assert.equal(connectionBudget({ ...budget, ...patch }), false);
// The cron object counts once for the site, and only when it is on.
const one = { ...budget, isolates: 1, poolObjects: 0 };
assert.equal(connectionBudget({ ...one, siteCap: 6 }), true);
assert.equal(connectionBudget({ ...one, siteCap: 5 }), false);
assert.equal(connectionBudget({ ...one, siteCap: 2, cronObject: false }), true);
assert.equal(connectionBudget({ ...one, siteCap: 1, cronObject: false }), false);
