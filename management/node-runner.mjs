// POSIX process-group supervisor. The service supplies all arguments.
import { spawn } from 'node:child_process';
const [duration, entry, ...args] = process.argv.slice(2);
const child = spawn(process.execPath, [entry, ...args], { detached: true, stdio: 'inherit' });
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
