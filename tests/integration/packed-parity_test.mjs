// Run with Deno against an installed package and the merged management executor.
import assert from 'node:assert/strict';
import { isAbsolute } from 'node:path';
const entry = Deno.env.get('PF_PACKED_ENTRY');
const node = Deno.env.get('PF_TEST_NODE');
const cwd = Deno.env.get('PF_PACKED_CWD');
if (![entry, node, cwd].every(p => p && isAbsolute(p))) {
  throw new Error('Set absolute PF_PACKED_ENTRY, PF_TEST_NODE and PF_PACKED_CWD');
}
const executor = Deno.env.get('PF_EXECUTOR') || new URL('../../management/execution.mjs', import.meta.url).pathname;
const { execute } = await import(executor);
const cases = [
  { args: ['unknown', '--json'], code: 2, command: null, error: 'refused' },
  { args: ['site', 'status', '--json'], code: 2, command: 'site status', error: 'usage' },
  { args: ['site', 'list', '--edge', 'bunny', '--json', '--state', cwd], code: 0, command: 'site list', error: null },
];
for (const test of cases) {
  Deno.test('packed CLI / Deno executor: ' + test.args.slice(0, 2).join(' '), async () => {
    const env = { HOME: cwd };
    const direct = await new Deno.Command(node, {
      args: [entry, ...test.args], cwd, clearEnv: true, env,
      stdin: 'null', stdout: 'piped', stderr: 'piped',
    }).output();
    const expected = JSON.parse(new TextDecoder().decode(direct.stdout));
    assert.equal(direct.code, test.code);
    assert.equal(expected.code, test.code);
    assert.equal(expected.schema, 1);
    assert.equal(expected.command, test.command);
    assert.equal(expected.error?.kind ?? null, test.error);
    const actual = await execute({ node, entry, args: test.args, cwd, env, allowedEnv: ['HOME'] });
    assert.equal(actual.kind, 'result');
    // No fields are normalized. These offline cases have deterministic results.
    assert.deepEqual(actual.result, expected);
  });
}
