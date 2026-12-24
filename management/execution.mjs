import { fileURLToPath } from 'node:url';
import { isAbsolute } from 'node:path';

const providerEnv = new Set(['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID']);

function validEnvironment(env, cwd) {
  // Offline packed CLI parity uses the working directory as its only home.
  if (Object.hasOwn(env, 'HOME')) {
    return Object.keys(env).length === 1 && env.HOME === cwd && !cwd.includes('\0');
  }
  return Object.entries(env).every(([key, value]) =>
    providerEnv.has(key) && typeof value === 'string' && !value.includes('\0'));
}

// The number of CLI processes this module has started. Deno.Command is called in this module only.
let started = 0;
export const spawnCount = () => started;

// Internal executor. Only commands.mjs may import this module (#3232).
export function validateResult(text, exitCode) {
  let result;
  try { result = JSON.parse(text); } catch { return { kind: 'invalid_result' }; }
  if (!result || result.schema !== 1 || ![0, 1, 2, 3].includes(exitCode) ||
      result.code !== exitCode || result.ok !== (exitCode === 0) ||
      (typeof result.command !== 'string' && !(result.command === null && exitCode === 2 && result.error?.kind === 'refused')) ||
      (exitCode !== 0 && typeof result.error?.kind !== 'string')) {
    return { kind: 'invalid_result' };
  }
  return { kind: 'result', result };
}

// The version of the Node executable (#4248). The host reads it one time at its start.
// No argument comes from a caller. Undefined when the answer is not a version, and when
// the file does not end inside the limit. SIGKILL ends it, so a file that traps SIGTERM
// cannot hold the start. A process that it left can hold the pipe, so the read is cancelled.
const VERSION_BYTES = 64;
export async function nodeVersion(node, limit = 5000) {
  let child, reader, timer;
  try {
    child = new Deno.Command(node, {
      args: ['--version'], clearEnv: true, stdin: 'null', stdout: 'piped', stderr: 'null',
    }).spawn();
    reader = child.stdout.getReader();
    const late = new Promise(resolve => { timer = setTimeout(resolve, limit); });
    const answer = async () => {
      let text = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        text += new TextDecoder().decode(value);
        if (text.length > VERSION_BYTES) return undefined;
      }
      const { success } = await child.status;
      return success ? /^v([0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4})\n$/.exec(text)?.[1] : undefined;
    };
    return await Promise.race([answer(), late]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
    if (child) {
      try { child.kill('SIGKILL'); } catch { /* already exited */ }
      await reader?.cancel().catch(() => {});
      await child.status;
    }
  }
}

export async function execute(config) {
  const { node, entry, args, cwd, env: inputEnv, timeout = 30000, maxBytes = 1048576, signal, keep } = config ?? {};
  if (!inputEnv || typeof inputEnv !== 'object' || Array.isArray(inputEnv)) {
    return { kind: 'invalid_configuration' };
  }
  const env = { ...inputEnv };
  if (![node, entry, cwd].every(path => typeof path === 'string' && isAbsolute(path)) ||
      !Array.isArray(args) || args.some(arg => typeof arg !== 'string' || arg.includes('\0')) ||
      !validEnvironment(env, cwd) ||
      keep !== undefined && !(typeof keep === 'string' && isAbsolute(keep) && !keep.includes('\0')) ||
      !Number.isSafeInteger(timeout) || timeout < 1 || timeout > 3600000 ||
      !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 16777216) {
    return { kind: 'invalid_configuration' };
  }
  if (signal?.aborted) return { kind: 'unknown' };
  let child;
  try {
    if (!(await Deno.stat(entry)).isFile) return { kind: 'spawn_failed' };
    if (signal?.aborted) return { kind: 'unknown' };
    const runner = fileURLToPath(new URL('./node-runner.mjs', import.meta.url));
    started++;
    child = new Deno.Command(node, {
      // With keep, the supervisor writes the reply of the CLI to that new file, also when this process is gone.
      args: [runner, ...(keep === undefined ? [] : ['--keep', keep]), String(timeout), entry, ...args], cwd, clearEnv: true, env,
      stdin: 'null', stdout: 'piped', stderr: 'piped',
    }).spawn();
  } catch {
    return { kind: 'spawn_failed' };
  }
  const readers = [];
  let stopped = false;
  let deadline;
  let interrupt;
  const interruption = new Promise(resolve => {
    const stop = () => {
      if (stopped) return;
      stopped = true;
      try { child.kill('SIGTERM'); } catch { /* already exited */ }
      for (const reader of readers) void reader.cancel().catch(() => {});
      // Keep the execution slot until the supervisor has exited.
      const force = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* already exited */ }
      }, 1000);
      void child.status.then(() => {
        clearTimeout(force);
        resolve({ kind: 'unknown' });
      }, () => {
        clearTimeout(force);
        resolve({ kind: 'unknown' });
      });
    };
    deadline = setTimeout(stop, timeout + 1000);
    interrupt = stop;
  });
  const onAbort = () => interrupt();
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) onAbort();
  async function capture(stream, retain) {
    const reader = stream.getReader();
    readers.push(reader);
    const chunks = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBytes) { interrupt(); return ''; }
      if (retain) chunks.push(value);
    }
    if (!retain || stopped) return '';
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    return new TextDecoder().decode(bytes);
  }
  async function collect() {
    try {
      const [stdout, , status] = await Promise.all([
        capture(child.stdout, true), capture(child.stderr, false), child.status,
      ]);
      if (stopped || !status.success && status.code >= 124 || status.signal) return { kind: 'unknown' };
      const result = validateResult(stdout, status.code);
      return result.kind === 'result' ? result : { kind: 'unknown' };
    } catch {
      interrupt();
      return await interruption;
    }
  }
  try { return await Promise.race([collect(), interruption]); }
  finally {
    clearTimeout(deadline);
    signal?.removeEventListener('abort', onAbort);
  }
}
