// POSIX process-group supervisor. The service supplies all arguments.
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const argv = process.argv.slice(2);
// `--keep <file>` is for a run that writes (#4328). The supervisor then goes on when the
// service is gone or a terminal ends, with its own timer, and saves the reply of the CLI.
const keep = argv[0] === '--keep' ? argv.splice(0, 2)[1] : undefined;
const KEPT_BYTES = 1048576;
const [duration, entry, ...args] = argv;
const child = spawn(process.execPath, [entry, ...args],
  { detached: true, stdio: keep === undefined ? 'inherit' : ['ignore', 'pipe', 'pipe'] });
const reply = [];
let replyBytes = 0;
if (keep !== undefined) {
  process.on('SIGINT', () => {});
  process.on('SIGHUP', () => {});
  process.on('SIGQUIT', () => {});
  // The service can be gone. A write to its closed pipe must end nothing.
  for (const stream of [process.stdout, process.stderr]) stream.on('error', () => {});
  child.stdout.on('data', chunk => {
    replyBytes += chunk.length;
    if (replyBytes <= KEPT_BYTES) reply.push(chunk);
    process.stdout.write(chunk);
  });
  // The service ends a run that sends too much. A run that writes must not end for its
  // log, so the rest is read and dropped here.
  let noise = 0;
  child.stderr.on('data', chunk => {
    const room = KEPT_BYTES - noise;
    noise += chunk.length;
    if (room > 0) process.stderr.write(chunk.subarray(0, room));
  });
  child.on('close', () => {
    if (replyBytes === 0 || replyBytes > KEPT_BYTES) return;
    // The only copy outside the service. It can hold a secret word of the CLI: owner only.
    try { writeFileSync(keep, Buffer.concat(reply), { flag: 'wx', mode: 0o600 }); }
    catch { /* The service still has the reply. */ }
  });
}
let ended = false;
function stop() {
  if (child.pid) {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* group already exited */ }
  }
}
function interrupt() {
  if (ended) return;
  ended = true;
  stop();
  process.exitCode = 124;
}
const timer = setTimeout(interrupt, Number(duration));
process.on('SIGTERM', interrupt);
child.on('error', () => {
  ended = true;
  clearTimeout(timer);
  process.exitCode = 125;
});
child.on('exit', (code, signal) => {
  clearTimeout(timer);
  if (ended) return;
  ended = true;
  stop();
  process.exitCode = signal ? 125 : code ?? 125;
});
