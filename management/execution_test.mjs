import test from 'node:test';
import assert from 'node:assert/strict';
import { validateResult } from './execution.mjs';

test('preserve all CLI result codes and reject inconsistent results', () => {
  for (const code of [0, 1, 2, 3]) {
    const result = { schema: 1, code, ok: code === 0, command: 'example', result: {},
      ...(code ? { error: { kind: code === 2 ? 'refused' : 'provider' } } : {}) };
    assert.deepEqual(validateResult(JSON.stringify(result), code), { kind: 'result', result });
    assert.equal(validateResult(JSON.stringify(result), (code + 1) % 4).kind, 'invalid_result');
  }
  assert.equal(validateResult('human output', 0).kind, 'invalid_result');
  assert.equal(validateResult('{"schema":2,"code":0,"ok":true,"command":"x"}', 0).kind, 'invalid_result');
});

test('preserve parser refusal without a command identifier', () => {
  const refusal = { schema: 1, code: 2, ok: false, command: null, error: { kind: 'refused' } };
  assert.deepEqual(validateResult(JSON.stringify(refusal), 2), { kind: 'result', result: refusal });
  assert.equal(validateResult(JSON.stringify({ ...refusal, code: 1 }), 1).kind, 'invalid_result');
  assert.equal(validateResult(JSON.stringify({ ...refusal, error: { kind: 'provider' } }), 2).kind, 'invalid_result');
});

import { execute } from './execution.mjs';
import { join } from 'node:path';

test('execution stops on abort, timeout and output overflow', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'pf-execution-test-' });
  try {
    const node = new TextDecoder().decode((await new Deno.Command('node', {
      args: ['-p', 'process.execPath'],
    }).output()).stdout).trim();
    const entry = join(dir, 'fixture.mjs');
    const config = { node, entry, cwd: dir, args: [], env: {}, timeout: 2000, maxBytes: 1024 };
    await Deno.writeTextFile(entry, "console.log('x'.repeat(100000));");
    assert.equal((await execute(config)).kind, 'unknown');
    await Deno.writeTextFile(entry, 'setInterval(() => {}, 1000);');
    assert.equal((await execute({ ...config, timeout: 100 })).kind, 'unknown');
    const controller = new AbortController();
    const running = execute({ ...config, signal: controller.signal });
    controller.abort();
    assert.equal((await running).kind, 'unknown');
    assert.equal((await execute({ ...config, signal: controller.signal })).kind, 'unknown');
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
