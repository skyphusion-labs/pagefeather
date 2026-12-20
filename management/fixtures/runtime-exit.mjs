// Stay in the CLI process group. Do not hold the supervisor's pipes open.
import { spawn } from 'node:child_process';

const background = spawn(process.execPath, ['-e', `
  setTimeout(() => process.exit(0), 8000);
  process.send(process.pid);
`], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });

background.once('message', pid => {
  if (pid !== background.pid) throw new Error('Unexpected background PID');
  process.kill(pid, 0);
  background.disconnect();
  background.unref();
  console.log(JSON.stringify({ schema: 1, ok: true, code: 0, command: 'fixture', result: { pid } }));
});
