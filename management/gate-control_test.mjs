import test from 'node:test';
import assert from 'node:assert/strict';
test('intentional CI gate negative control', () => assert.fail('Expected failure for #3273'));
