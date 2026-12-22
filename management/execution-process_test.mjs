import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertFixtureGone, fixturePid, stopOwnedFixture } from './fixtures/execution-process-support.mjs';
import { execute } from './execution.mjs';

test('isolated Node results, malformed output and timeout', async () => {
  const entry = fileURLToPath(new URL('./execution-fixture.mjs', import.meta.url));
  const node = Deno.env.get('PF_TEST_NODE') || '/usr/bin/env';
  // Resolve node through the test environment, without using a shell.
  const resolved = node === '/usr/bin/env'
    ? (await new Deno.Command('/usr/bin/which', { args: ['node'] }).output()).stdout
    : new TextEncoder().encode(node);
  const executable = new TextDecoder().decode(resolved).trim();
  const run = (mode, timeout = 5000) => execute({
    node: executable, entry, args: [mode], cwd: Deno.cwd(), env: {}, timeout,
  });
  const results = await Promise.all(['0', '1', '2', '3'].map(mode => run(mode)));
  assert.deepEqual(results.map(item => item.result.code), [0, 1, 2, 3]);
  assert.equal((await run('bad')).kind, 'unknown');
  assert.equal((await run('wait', 50)).kind, 'unknown');
});

test('timeout and output cap bound inherited pipes', async () => {
  const entry = fileURLToPath(new URL('./execution-fixture.mjs', import.meta.url));
  const executable = new TextDecoder().decode(
    (await new Deno.Command('/usr/bin/which', { args: ['node'] }).output()).stdout,
  ).trim();
  const config = { node: executable, entry, cwd: Deno.cwd(), env: {}, timeout: 300 };
  for (const mode of ['grandchild', 'volume']) {
    const start = performance.now();
    const result = await execute({ ...config, args: [mode], maxBytes: 1024 });
    assert.equal(result.kind, 'unknown');
    assert.ok(performance.now() - start < 2500, mode + ' exceeded the wall time limit');
  }
  assert.equal((await execute({ ...config, args: [], timeout: 0 })).kind, 'invalid_configuration');
  assert.equal((await execute({ ...config, args: [], env: { NODE_OPTIONS: 'x' }, allowedEnv: ['NODE_OPTIONS'] })).kind, 'invalid_configuration');
  assert.equal((await execute({ ...config, args: [], env: { PATH: '/tmp' }, allowedEnv: ['PATH'] })).kind, 'invalid_configuration');
  assert.equal((await execute({ ...config, args: [], node: '/missing/node' })).kind, 'spawn_failed');
});


test('timeout and output cap stop the owned grandchild', async () => {
  const entry = fileURLToPath(new URL('./execution-fixture.mjs', import.meta.url));
  const executable = new TextDecoder().decode(
    (await new Deno.Command('/usr/bin/which', { args: ['node'] }).output()).stdout,
  ).trim();
  const dir = mkdtempSync(join(tmpdir(), 'pf-process-'));
  try {
    for (const mode of ['tracked-timeout', 'tracked-volume']) {
      const path = join(dir, mode + '.pid');
      try {
        const start = performance.now();
        // Start the cancellation clock only after the grandchild has published its PID.
        // The independent supervisor timeout above still covers inherited pipes.
        const controller = new AbortController();
        const running = execute({
          node: executable, entry, args: [mode, path], cwd: Deno.cwd(), env: {},
          timeout: 30000, maxBytes: 1024, signal: controller.signal,
        });
        if (mode === 'tracked-timeout') {
          while (!existsSync(path + '.ready') && performance.now() - start < 15000) {
            await new Promise(resolve => setTimeout(resolve, 25));
          }
          if (!existsSync(path + '.ready')) {
            controller.abort();
            await running;
            assert.fail('grandchild did not publish its PID');
          }
        }
        const readyAt = performance.now();
        const timer = mode === 'tracked-timeout' ? setTimeout(() => controller.abort(), 3000) : undefined;
        try {
          assert.equal((await running).kind, 'unknown');
        } finally { clearTimeout(timer); }
        if (mode === 'tracked-timeout') {
          assert.ok(controller.signal.aborted, 'fixture exited before the deadline');
          assert.ok(performance.now() - readyAt < 6000, 'deadline did not stop the fixture');
        }
        if (mode === 'tracked-volume') {
          assert.ok(existsSync(path + '.volume'), 'output fixture did not start');
          assert.ok(performance.now() - start < 15000, 'output cap did not stop the fixture');
        }
        await assertFixtureGone(fixturePid(path));
      } finally { await stopOwnedFixture(path); }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
