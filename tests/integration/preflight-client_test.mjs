// The children of the preflight client get a fixed list of variables, not those of the caller (#4294).
// The site add client uses the same function (#4332).
//   deno test --no-remote --no-lock -A tests/integration/preflight-client_test.mjs
import assert from 'node:assert/strict';
import { nodePath } from '../../management/fixtures/command-fixture.mjs';
import * as client from './preflight-client.mjs';
import * as adder from './site-add-client.mjs';

const canary = 'PF_TEST_CANARY';

// A shim first on PATH for each tool. It writes the NAMES of its variables, never a value, and
// then runs the real tool. The node shim gives its own path to "node -p", so that the client
// also starts each "pagefeather manage" call through it.
async function shims(dir, log) {
  const node = await nodePath();
  const record = "require('node:fs').appendFileSync(" + JSON.stringify(log) + ', JSON.stringify({ tool: process.argv[2],' +
    ' manage: process.argv.includes("manage"), names: Object.keys(process.env) }) + "\\n")';
  for (const tool of ['npm', 'tar', 'node']) {
    const found = await new Deno.Command('/bin/sh', { args: ['-c', 'command -v "$1"', 'sh', tool] }).output();
    const real = tool === 'node' ? node : new TextDecoder().decode(found.stdout).trim();
    await Deno.writeTextFile(dir + '/record-' + tool + '.cjs', record);
    await Deno.writeTextFile(dir + '/' + tool, '#!/bin/sh\n' +
      '"' + node + '" "' + dir + '/record-' + tool + '.cjs" ' + tool + ' "$@"\n' +
      (tool === 'node' ? 'if [ "$1" = -p ]; then echo "' + dir + '/node"; exit 0; fi\n' : '') +
      'exec "' + real + '" "$@"\n');
    await Deno.chmod(dir + '/' + tool, 0o700);
  }
}

for (const [which, run] of [['preflight', client.run], ['site add', adder.run]]) {
Deno.test('npm, tar and each manage call of the ' + which + ' client get no other variable of the caller', async () => {
  const dir = await Deno.realPath(await Deno.makeTempDir({ prefix: 'pf-preflight-env-' }));
  const path = Deno.env.get('PATH');
  try {
    const log = dir + '/calls';
    await shims(dir, log);
    Deno.env.set('PATH', dir + ':' + path);
    Deno.env.set(canary, 'not-a-secret');
    await run();
    const calls = (await Deno.readTextFile(log)).trim().split('\n').map(JSON.parse);
    // Each kind of child was seen, so the check below cannot pass on no calls.
    assert.ok(calls.some(call => call.tool === 'npm'), 'no npm call was seen');
    assert.ok(calls.some(call => call.tool === 'tar'), 'no tar call was seen');
    assert.ok(calls.some(call => call.manage), 'no manage call was seen');
    assert.deepEqual(calls.filter(call => call.names.includes(canary))
      .map(call => call.tool + (call.manage ? ' manage' : '')), []);
  } finally {
    Deno.env.set('PATH', path);
    Deno.env.delete(canary);
    await Deno.remove(dir, { recursive: true });
  }
});
}

Deno.test('a call of the preflight client with no list of variables throws', async () => {
  await assert.rejects(async () => await client.command('true', [], '.'), /list of variables/);
});
