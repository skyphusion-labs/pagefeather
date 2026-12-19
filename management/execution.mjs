// Internal executor. Only a server-owned command compiler may supply args.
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

export async function execute({ node, entry, args, cwd, env, timeout = 30000, maxBytes = 1048576 }) {
  // These values must come from the service configuration and command compiler.
  const child = new Deno.Command(node, {
    args: [entry, ...args], cwd, clearEnv: true, env,
    stdin: 'null', stdout: 'piped', stderr: 'piped',
  }).spawn();
  let stopped = false;
  const stop = () => {
    stopped = true;
    try { child.kill('SIGKILL'); } catch { /* already exited */ }
  };
  const timer = setTimeout(stop, timeout);
  async function capture(stream, retain) {
    const reader = stream.getReader();
    const chunks = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBytes) { stop(); continue; }
      if (retain) chunks.push(value);
    }
    if (!retain || stopped) return '';
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    return new TextDecoder().decode(bytes);
  }
  try {
    const [stdout, , status] = await Promise.all([
      capture(child.stdout, true), capture(child.stderr, false), child.status,
    ]);
    if (stopped || status.signal) return { kind: 'unknown' };
    const result = validateResult(stdout, status.code);
    return result.kind === 'result' ? result : { kind: 'unknown' };
  } catch {
    stop();
    return { kind: 'unknown' };
  } finally {
    clearTimeout(timer);
  }
}
