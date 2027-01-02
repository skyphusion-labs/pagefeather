import test from 'node:test';
import assert from 'node:assert/strict';
import { retryIsolateBusyCron } from '../index/alarm-driver.mjs';
import { EMAIL_DUE_KEY, EMAIL_RETRY_MS, ALARM_SET_KEY } from '../alarm-arm.mjs';
import { CRON_BACKLOG_KEY } from '../index/cron.mjs';
import { cronBacklogDue, cronBacklogGapMs } from '../cron-bound.mjs';

function storage(initialAlarm) {
	const values = new Map();
	let alarm = initialAlarm;
	return {
		values,
		getAlarm: async () => alarm,
		setAlarm: async at => { alarm = at; },
		put: async (key, value) => { values.set(key, value); },
	};
}

test('a refused cron leg restores due email and backlog, and retries promptly', async () => {
	const now = 100000;
	const dueAt = now - 1000;
	const s = storage(now + 60000);
	await retryIsolateBusyCron(s, { begun: true, emailRush: true, emailDueAt: dueAt, env: {}, now });
	assert.equal(s.values.get(EMAIL_DUE_KEY), dueAt);
	assert.equal(cronBacklogDue(s.values.get(CRON_BACKLOG_KEY), now + EMAIL_RETRY_MS, cronBacklogGapMs({})), true);
	assert.equal(await s.getAlarm(), now + EMAIL_RETRY_MS);
	assert.deepEqual(s.values.get(ALARM_SET_KEY), { at: now + EMAIL_RETRY_MS, setAt: now, by: 'isolate-busy' });
});

test('a refusal before a cron leg starts preserves due marks and an earlier alarm', async () => {
	const now = 100000;
	const s = storage(now + 500);
	await retryIsolateBusyCron(s, { begun: false, emailRush: true, emailDueAt: now - 1000, env: {}, now });
	assert.equal(await s.getAlarm(), now + 500);
	assert.equal(s.values.has(EMAIL_DUE_KEY), false);
	assert.equal(s.values.has(CRON_BACKLOG_KEY), false);
	assert.equal(s.values.has(ALARM_SET_KEY), false);
});
