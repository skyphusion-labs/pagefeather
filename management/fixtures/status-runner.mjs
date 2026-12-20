import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = dirname(fileURLToPath(import.meta.url));
const path = name => join(dir, name);
if (existsSync(path('ignore-term'))) {
  process.on('SIGTERM', () => writeFileSync(path('term-seen'), ''));
}
appendFileSync(path('starts'), 'start ' + process.pid + '\n');
const deadline = Date.now() + 15000;
while (!existsSync(path('release')) && Date.now() < deadline) {
  await new Promise(resolve => setTimeout(resolve, 10));
}
if (!existsSync(path('release')) || existsSync(path('fail'))) process.exit(1);
// The envelope the CLI prints (pagefeather#3304): the status report is result.report, parsed. account is here to prove it is never published.
console.log(JSON.stringify({ schema: 1, command: 'site status', code: 0, ok: true, result: { output: [], report: { state: 'present', site: 'site', account: 'private-account-detail' } }, error: null }));
