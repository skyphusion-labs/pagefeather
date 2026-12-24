import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { checkBudget } from '../../lib/mysql-stage.mjs';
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

// #4444: checkBudget reads the cron object and the pool from the rendered configuration.
const CRON = 'A_CRON = "on"';
const POOL = 'PHP_OVERFLOW = "on"\nPHP_OVERFLOW_POOL = "16"';
const check = (config, siteCap) => checkBudget(config,
  JSON.stringify({ maximum: siteCap + 10, reserve: 10, siteCap, otherCaps: [] }), () => {});
for (const [config, need] of [['', 2], [CRON, 6], [POOL, 18], [CRON + '\n' + POOL, 22]]) {
  check(config, need);
  assert.throws(() => check(config, need - 1), /site user limit is below what the site needs/, 'need ' + need);
}
assert.throws(() => check('PHP_OVERFLOW = "on"', 100), /connection limits could not be read/);

// The lines the render writes must be lines that checkBudget reads as on.
const settings = fileURLToPath(new URL('../../a-settings.sh', import.meta.url));
const render = env => execFileSync('bash', ['-c', '. "$1" && a_cron_vars && a_overflow_vars', '_', settings],
  { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' });
for (const [env, need] of [[{}, 6], [{ PHP_OVERFLOW: '1' }, 38], [{ PHP_OVERFLOW: 'always', PHP_OVERFLOW_POOL: '16' }, 22]]) {
  check(render(env), need);
  assert.throws(() => check(render(env), need - 1), /site user limit is below/, 'rendered, need ' + need);
}
const committed = readFileSync(new URL('../../../runtime/wrangler.toml', import.meta.url), 'utf8').match(/^A_CRON = .*$/m)?.[0];
assert.ok(committed, 'runtime/wrangler.toml holds an A_CRON line');
assert.throws(() => check(committed, 5), /site user limit is below/, 'the A_CRON line of runtime/wrangler.toml reads as on');
