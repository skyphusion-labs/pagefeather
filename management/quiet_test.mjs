import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Socket } from 'node:net';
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
    return !old(started, reads) && new Socket();
  }, { sleep: async ms => { time += ms; }, inTime: () => time < hard, clock: () => time });
  return { good, time, reads };
}

// Live, one read with its gap took about 1.4 seconds (#4003).
test('quiet wait: slow reads end good by the clock', async () => {
  const run = await wait({ cost: 1400 - QUIET_GAP_MS });
  assert.ok(run.good);
  assert.ok(run.time >= 30_000 && run.time < 45_000, String(run.time));
});

test('quiet wait: an old reply at 14 s starts the 30 s again', async () => {
  let at = 0;
  const run = await wait({ cost: 900, old: started => {
    if (at || started < 14_000) return false;
    at = started;
    return true;
  } });
  assert.ok(run.good);
  assert.ok(run.time >= at + 30_000 && run.time < at + 45_000, `${at} ${run.time}`);
});

test('quiet wait: 30 s with too few good reads is not good', async () => {
  const run = await wait({ cost: 3000 });
  assert.ok(run.good);
  assert.equal(run.reads, 20);
  assert.ok(run.time > 60_000, String(run.time));
});

test('quiet wait: the hard end is not confirmed', async () => {
  assert.equal((await wait({ cost: 900, old: (started, reads) => reads % 15 === 0 })).good, false);
  assert.equal((await wait({ cost: 8000 })).good, false);
});

const run = async read => quiet(read, { sleep: async () => {}, clock: (time => () => time += 2000)(0) });
const socket = () => new Socket();

// Each read that counts needs a connection of its own (#4045).
test('quiet wait: reads that share a connection are not confirmed', async () => {
  assert.deepEqual(await run(async () => socket()), { reads: 20, connections: 20 });
  assert.deepEqual(await run(async () => [socket(), socket()]), { reads: 40, connections: 40 });
  const one = socket();
  assert.equal(await run(async () => one), false);
  assert.equal(await run(async () => [socket(), one]), false);
});

// A value that is new for each read is not a connection.
test('quiet wait: only a socket counts', async () => {
  let number = 0;
  for (const value of [() => true, () => ({}), () => ++number, () => 'connection ' + ++number, () => [],
    () => [socket(), undefined], () => [socket(), {}]]) {
    assert.equal(await run(async () => value()), false, String(value));
  }
  const one = socket();
  // A list in a list would be a new value for each read, with one socket in it.
  assert.equal(await run(async () => [[one]]), false);
  assert.equal(await run(async () => [[socket()]]), false);
});
