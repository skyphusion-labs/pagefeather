import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { writeFileSync } from 'node:fs';
const mode = process.argv[2];
if (mode === 'tracked-timeout' || mode === 'tracked-volume') {
  const entry = fileURLToPath(new URL('./fixtures/execution-grandchild.mjs', import.meta.url));
  const child = spawn(process.execPath, [entry, process.argv[3]], {
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  child.once('message', () => {
    writeFileSync(process.argv[3] + '.ready', 'ready');
    if (mode === 'tracked-volume') {
      writeFileSync(process.argv[3] + '.volume', 'ready');
      process.stderr.write('x'.repeat(100000));
    }
  });
  setTimeout(() => {}, 15000);
} else if (mode === 'grandchild') {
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
