// node --test runtime/tests/a-move-hold.test.mjs (#2594)
// A client load (deploy/import/mysql.sh) into a live approach A store failed ROWS DIFFER: the cron object's Action
// Scheduler wrote rows during the load (#1748 live run). The cron object's alarm already honours the move hold, but the
// Worker sent /_hold to WordPress. Now the Worker forwards /_hold to the cron object (A_CRON on), answers cron off
// (A_CRON off), and leaves every other tier as before. The spike token gate runs first.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { moveHoldRoute } from '../a-cron.mjs';
import { MOVE_HOLD_PATH } from '../move-hold.mjs';

const rt = { idFromName() {}, get() {} };

test('#2594 approach A with the cron on forwards /_hold to the cron object', () => {
	assert.equal(moveHoldRoute({ A_CRON: 'on', PHP_RUNTIME: rt }), 'forward');
});

test('#2594 approach A with the cron off answers off (nothing runs, nothing to hold)', () => {
	assert.equal(moveHoldRoute({ A_CRON: 'off' }), 'off');
	assert.equal(moveHoldRoute({}), 'off');
});

test('#2594 the DO tiers are left as before: the site object answers /_hold', () => {
	assert.equal(moveHoldRoute({ PHP_IN_DO: 'on', A_CRON: 'on', PHP_RUNTIME: rt }), 'object');
	assert.equal(moveHoldRoute({ DB_IN_DO: 'on' }), 'object');
	assert.equal(moveHoldRoute({ A_CRON: 'on' }), 'object');
});

test('#2594 index.js: the forward sits after the spike token gate and goes to the cron object', () => {
	const src = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
	assert.equal(MOVE_HOLD_PATH, '/_hold');
	const gate = src.indexOf("if (url.pathname.startsWith('/_') && !spikeOk) return new Response('forbidden', { status: 403 });");
	const hold = src.indexOf('if (url.pathname === MOVE_HOLD_PATH) {');
	assert.ok(gate > 0 && hold > gate, 'the /_hold block must come after the spike gate');
	const block = src.slice(hold, src.indexOf('\n\t\t}\n', hold));
	assert.match(block, /moveHoldRoute\(env\)/);
	assert.match(block, /idFromName\(CRON_OBJECT_NAME\)/);
	assert.match(block, /'x-spike-token': env\.SPIKE_TOKEN/);
	assert.match(block, /cron: 'off'/);
});
