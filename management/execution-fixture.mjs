import { spawn } from 'node:child_process';
const mode = process.argv[2];
if (mode === 'grandchild') {
  spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: 'inherit' });
  setTimeout(() => {}, 5000);
} else if (mode === 'volume') {
  process.stderr.write('x'.repeat(100000));
  setTimeout(() => {}, 5000);
} else if (mode === 'wait') {
  setTimeout(() => {}, 10000);
} else if (mode === 'bad') {
  console.log('not json');
} else {
  const code = Number(mode);
  console.log(JSON.stringify({ schema: 1, code, ok: code === 0, command: 'fixture',
    result: {}, ...(code ? { error: { kind: 'fixture' } } : {}) }));
  process.exitCode = code;
}
