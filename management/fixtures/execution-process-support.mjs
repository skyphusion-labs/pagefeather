import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import process from 'node:process';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

export function fixturePid(path) {
  const pid = Number(readFileSync(path, 'utf8'));
  assert.ok(Number.isSafeInteger(pid) && pid > 1, 'invalid fixture pid');
  return pid;
}

export async function assertFixtureGone(pid) {
  const deadline = Date.now() + 2000;
  for (;;) {
    try { process.kill(pid, 0); }
    catch (error) {
      if (error.code === 'ESRCH') return;
      throw error;
    }
    if (Date.now() >= deadline) assert.fail('fixture grandchild still alive');
    await delay(25);
  }
}

// Stop only a surviving process whose command still names this unique fixture path.
export async function stopOwnedFixture(path) {
  let pid;
  try { pid = fixturePid(path); } catch { return; }
  const result = await new Deno.Command('/bin/ps', {
    args: ['-ww', '-p', String(pid), '-o', 'args='],
  }).output();
  if (!result.success || !new TextDecoder().decode(result.stdout).includes(path)) return;
  try { process.kill(pid, 'SIGKILL'); }
  catch (error) { if (error.code !== 'ESRCH') throw error; }
}
