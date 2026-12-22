// The race clients: separate processes that start their requests at one time.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

export const LEAD_TIME = 40;
const TASK_TIMEOUT = 60000;
export const clock = () => performance.timeOrigin + performance.now();

export async function openPool(target, size) {
  const file = fileURLToPath(new URL('./client.mjs', import.meta.url));
  const waiting = new Map();
  const usage = Array.from({ length: size }, () => ({ written: 0, requests: 0 }));
  let next = 0, closed = false;
  const children = [], ready = [];
  const fail = error => { for (const { reject } of waiting.values()) reject(error); waiting.clear(); };
  for (let i = 0; i < size; i++) {
    const child = spawn(process.execPath, globalThis.Deno ? ['run', '-A', '--quiet', file] : [file],
      // A client gets its keys by stdin. It gets no other secret of this process.
      { stdio: ['pipe', 'pipe', 'inherit'], env: Object.fromEntries(['PATH', 'HOME', 'TMPDIR'].flatMap(name =>
        process.env[name] ? [[name, process.env[name]]] : [])) });
    children.push(child);
    ready.push(new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('exit', () => { if (!closed) { const error = new Error('A race client stopped'); reject(error); fail(error); } });
      createInterface({ input: child.stdout }).on('line', line => {
        const message = JSON.parse(line);
        if (message.ready) return resolve();
        usage[i] = message.usage;
        waiting.get(message.n)?.resolve({ ...message, client: i });
        waiting.delete(message.n);
      });
    }));
    child.stdin.write(JSON.stringify(target) + '\n');
  }
  const close = async () => {
    closed = true;
    await Promise.all(children.map(child => child.exitCode !== null || child.signalCode ? null
      : new Promise(done => { child.on('exit', done); child.stdin.end(); setTimeout(() => child.kill(), 3000).unref?.(); })));
  };
  try { await Promise.all(ready); } catch (error) { await close(); throw error; }
  return {
    size, close,
    pids: children.map(child => child.pid),
    usage: () => usage.reduce((sum, u) => ({ written: sum.written + u.written, requests: sum.requests + u.requests }), { written: 0, requests: 0 }),
    // tasks: [{ client, delay, body | plain }]. All start at one time plus their delay.
    async run(tasks, lead = LEAD_TIME) {
      const at = clock() + lead;
      let timer;
      const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('A race client gave no reply')), TASK_TIMEOUT); });
      const replies = Promise.all(tasks.map(({ client, delay = 0, body, plain }) => new Promise((resolve, reject) => {
        const n = next++;
        waiting.set(n, { resolve, reject });
        children[client].stdin.write(JSON.stringify({ n, at: at + delay, body, plain }) + '\n');
      })));
      try { return await Promise.race([replies, late]); } finally { clearTimeout(timer); }
    },
  };
}
