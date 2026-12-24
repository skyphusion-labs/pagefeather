import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkAnchors, anchorsPassed, reportAnchors } from './mutants-anchors.mjs';

function fixture(run) {
  const dir = mkdtempSync(join(tmpdir(), 'pf-anchor-control-'));
  try {
    writeFileSync(join(dir, 'sample.mjs'), 'throw new Error("must not execute");\nconst value = 1;\n');
    return run(dir);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
const mutant = (label, edits) => ({ label, edits });

test('static mode applies all edits before parsing without executing the module', () => fixture(root => {
  const result = checkAnchors([mutant('two edits', [
    ['sample.mjs', 'const value = 1;', 'const value = 2;'],
    ['sample.mjs', 'const value = 2;', 'const value = 3;'],
  ])], root);
  assert.deepEqual([result.matched, result.missed, result.total, result.loads, result.failed], [2, 0, 2, 1, 0]);
  assert.equal(anchorsPassed(result), true);
}));

test('missing anchors and an empty inventory fail', () => fixture(root => {
  const result = checkAnchors([mutant('missing', [['sample.mjs', 'absent', '']]),
    mutant('missing file', [['absent.mjs', 'x', '']])], root);
  assert.equal(result.missed, 2);
  assert.equal(result.loads, 0);
  assert.match(result.problems[0], /missing/);
  assert.equal(anchorsPassed(result), false);
  assert.equal(anchorsPassed(checkAnchors([], root)), false);
}));

test('a matched edit that produces invalid JavaScript fails parsing', () => fixture(root => {
  const result = checkAnchors([mutant('duplicate declaration', [
    ['sample.mjs', 'const value = 1;', 'const value = 1; const value = 2;'],
  ])], root);
  assert.deepEqual([result.matched, result.missed, result.loads, result.failed], [1, 0, 0, 1]);
  assert.match(result.problems[0], /duplicate declaration/);
  assert.equal(anchorsPassed(result), false);
}));

test('a JSON edit is parsed, and a file of another type is named as not parsed', () => fixture(root => {
  writeFileSync(join(root, 'sample.json'), '{"a": 1}');
  writeFileSync(join(root, 'sample.txt'), 'a');
  const result = checkAnchors([mutant('good JSON', [['sample.json', '1', '2']]), mutant('bad JSON', [['sample.json', '1}', '1']]),
    mutant('text', [['sample.txt', 'a', 'b']])], root);
  assert.deepEqual([result.loads, result.failed, result.unchecked], [1, 1, ['text | sample.txt']]);
  assert.match(result.problems[0], /bad JSON/);
  assert.equal(anchorsPassed(result), false);
}));
