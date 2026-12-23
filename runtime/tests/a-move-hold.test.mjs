// node --test runtime/tests/a-move-hold.test.mjs (#2594)
// A client load (deploy/import/mysql.sh) into a live approach A store failed ROWS DIFFER: the cron object's Action
// Scheduler wrote rows during the load (#1748 live run). The cron object's alarm already honours the move hold, but the
// Worker sent /_hold to WordPress. Now the Worker forwards /_hold to the cron object (A_CRON on), answers cron off
// (A_CRON off), and leaves every other tier as before. The spike token gate runs first.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engineSrc } from './engine-src.mjs';
import { moveHoldRoute } from '../a-cron.mjs';
import { tokensEqual } from '../token-equal.mjs';
import { START_BY_HEADER, CALL_HEADER } from '../start-by.mjs';
import { SNAPSHOT_PATH } from '../db-snapshot.mjs';
import { CRON_BUILD_PATH, CRON_WAKE_PATH, CRON_OBJECT_NAME } from '../a-cron.mjs';
import { operatorNoStore, perfHeadersAllowed, scrubPerfHeaders } from '../perf-headers.mjs';
import { busyAnswerFor } from '../page-copy.mjs';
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
	const src = engineSrc();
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

// Run the shipped fetch and serve methods without loading the PHP WASM bundle in Node.
test('#2596 /_hold requires the spike token before contacting the cron object', async () => {
	const source = engineSrc();
	const site = source.match(/^const site = \{[\s\S]*?^\};/m)[0];
	const bindings = {
		tokensEqual, START_BY_HEADER, CALL_HEADER, SNAPSHOT_PATH, MOVE_HOLD_PATH, moveHoldRoute,
		CRON_BUILD_PATH, CRON_WAKE_PATH, CRON_OBJECT_NAME, operatorNoStore, perfHeadersAllowed,
		scrubPerfHeaders, busyAnswerFor, siteOrigin: (_, url) => url.origin,
	};
	const worker = new Function(...Object.keys(bindings), `let ENV; ${site} return site;`)(...Object.values(bindings));
	const calls = [];
	const env = {
		SPIKE_TOKEN: 'fixture', A_CRON: 'on',
		PHP_RUNTIME: {
			idFromName: name => name,
			get: id => ({ fetch(req) { calls.push({ id, req }); return new Response('held'); } }),
		},
	};
	const send = token => worker.fetch(new Request('https://example.org/_hold', {
		method: 'POST', headers: { 'x-extra': 'drop', ...(token && { 'x-spike-token': token }) },
	}), env, {});
	for (const token of [null, 'wrong']) {
		assert.equal((await send(token)).status, 403);
		assert.equal(calls.length, 0);
	}
	assert.equal(await (await send('fixture')).text(), 'held');
	assert.equal(calls.length, 1);
	assert.equal(calls[0].id, CRON_OBJECT_NAME);
	assert.equal(calls[0].req.url, 'https://do.internal/_hold');
	assert.deepEqual(Object.fromEntries(calls[0].req.headers), {
		'x-spike-token': 'fixture', 'x-wp-public-origin': 'https://example.org',
	});
});
