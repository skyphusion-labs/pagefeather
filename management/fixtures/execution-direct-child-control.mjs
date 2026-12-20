import test from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertFixtureGone, fixturePid, stopOwnedFixture } from './execution-process-support.mjs';

test('direct-child-only cleanup must fail the grandchild check', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pf-process-control-'));
  const path = join(dir, 'grandchild.pid');
  const entry = fileURLToPath(new URL('../execution-fixture.mjs', import.meta.url));
  const node = new TextDecoder().decode(
    (await new Deno.Command('/usr/bin/which', { args: ['node'] }).output()).stdout,
  ).trim();
  const child = spawn(node, [entry, 'tracked-timeout', path], { stdio: 'ignore' });
  const exited = once(child, 'exit');
  try {
    const deadline = Date.now() + 5000;
    while (!existsSync(path) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    const pid = fixturePid(path);
    // This control deliberately stops only the direct child.
    child.kill('SIGKILL');
    await exited;
    await assertFixtureGone(pid);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await stopOwnedFixture(path);
    rmSync(dir, { recursive: true, force: true });
  }
});
