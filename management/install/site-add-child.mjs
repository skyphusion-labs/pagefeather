// Whether a CLI child of one site add can still run (#4331). The supervisor of the child
// outlives the service on purpose, so a dead service says nothing. A process id alone is
// not proof: the system gives an old id to a new process.
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import process from 'node:process';
import { startOf } from '../../deploy/provision/site-state.mjs';
import { SITE_ADD_TIMEOUT } from '../site-add.mjs';

// ps gives a start time in whole seconds.
export const SAME_START_MS = 3000;
export const LIMIT_MARGIN_MS = 60000;

export const running = pid => {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
};

async function stat(path) {
  try { return await lstat(path); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function lock(path) {
  const info = await stat(path);
  return info && { text: await readFile(path, 'utf8'), written: info.mtimeMs };
}

const pidOf = value => Number.isSafeInteger(value) && value > 0 ? value : null;

// The lock of the CLI on a site: the pid, the start time of that process, and a token.
function siteHolder(text) {
  const [pid, start = ''] = text.split('\n');
  return { pid: pidOf(Number(pid)), start: Date.parse(start) };
}
// The lock of the CLI on a retry file: {"pid":N}. It holds no start time.
function retryHolder(text) {
  try { return pidOf(JSON.parse(text).pid); }
  catch { return null; }
}

// { alive: false, how } only when something shows that no child of this add runs.
export async function childState({ stateDir, site, folder, now = Date.now(), startTime = startOf }) {
  const marker = await stat(join(folder, 'started'));
  // A lock or a reply from before this time is not of the last child. Finish sets the time again.
  const since = marker && marker.mtimeMs - SAME_START_MS;
  let proof = null;

  // A refusal names the lock, so that the operator can find it.
  const siteLock = join(stateDir, 'sites', `${site}.lock`), retryLock = join(folder, 'retry.json.lock');
  const held = await lock(siteLock);
  if (held) {
    const { pid, start } = siteHolder(held.text);
    if (!pid) return { alive: true, why: `the site lock ${siteLock} cannot be read` };
    const actual = running(pid) ? startTime(pid) : null;
    if (actual !== null && (Number.isNaN(start) || Number.isNaN(actual) || Math.abs(actual - start) <= SAME_START_MS)) {
      return { alive: true, why: `process ${pid} holds the site lock ${siteLock}` };
    }
    if (marker && start >= since) proof = `process ${pid} of the site lock is gone`;
  }
  const retry = await lock(retryLock);
  const end = marker && marker.mtimeMs + SITE_ADD_TIMEOUT + LIMIT_MARGIN_MS;
  if (retry) {
    const pid = retryHolder(retry.text);
    // A lock with no readable pid can come from a stop between the create and the write of
    // the lock. It names no process, so it counts only until the time limit of the add.
    if (!pid) {
      if (!marker || now <= end) return { alive: true, why: `the retry lock ${retryLock} cannot be read` };
    } else if (running(pid)) {
      const actual = startTime(pid);
      // A process that started before the add was started is not a child of it.
      if (!marker || Number.isNaN(actual) || actual >= since) return { alive: true, why: `process ${pid} is in the retry lock ${retryLock}` };
    } else if (marker && retry.written >= since) proof = `process ${pid} of the retry lock is gone`;
  }

  if (!marker) return { alive: false, how: 'no child was started' };
  const reply = await stat(join(folder, 'envelope.json'));
  if (reply && reply.mtimeMs >= marker.mtimeMs) return { alive: false, how: 'its supervisor saved the reply' };
  if (proof) return { alive: false, how: proof };
  if (now > end) return { alive: false, how: 'the time limit of the add is past' };
  return { alive: true, why: `nothing shows that it ended. Its time limit ends at ${new Date(end).toISOString()}` };
}
