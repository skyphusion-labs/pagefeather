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
