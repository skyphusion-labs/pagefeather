import { test } from 'node:test';
import assert from 'node:assert/strict';
import { quiet, QUIET_GAP_MS } from './install/quiet.mjs';

// A run of the quiet wait on a clock of the test: each read takes cost milliseconds, and old() says which
// reads an old copy answers, by their start time.
async function wait({ cost, old = () => false }) {
  let time = 0, reads = 0;
  const hard = 120_000;
  const good = await quiet(async () => {
    const started = time;
    time += cost;
    reads++;
    return !old(started, reads);
  }, { sleep: async ms => { time += ms; }, inTime: () => time < hard, clock: () => time });
  return { good, time, reads };
}

// Live, one read with its gap took about 1.4 seconds (#4003).
test('quiet wait: slow reads end good by the clock', async () => {
  const run = await wait({ cost: 1400 - QUIET_GAP_MS });
  assert.equal(run.good, true);
  assert.ok(run.time >= 30_000 && run.time < 45_000, String(run.time));
});

test('quiet wait: an old reply at 14 s starts the 30 s again', async () => {
  let at = 0;
  const run = await wait({ cost: 900, old: started => {
    if (at || started < 14_000) return false;
    at = started;
    return true;
  } });
  assert.equal(run.good, true);
  assert.ok(run.time >= at + 30_000 && run.time < at + 45_000, `${at} ${run.time}`);
});

test('quiet wait: 30 s with too few good reads is not good', async () => {
  const run = await wait({ cost: 3000 });
  assert.equal(run.good, true);
  assert.equal(run.reads, 20);
  assert.ok(run.time > 60_000, String(run.time));
});

test('quiet wait: the hard end is not confirmed', async () => {
  assert.equal((await wait({ cost: 900, old: (started, reads) => reads % 15 === 0 })).good, false);
  assert.equal((await wait({ cost: 8000 })).good, false);
});
