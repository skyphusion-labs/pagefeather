// One race client in its own process. It reads JSON lines from stdin. The first
// line is the target, so no key is ever in an argument.
import { createInterface } from 'node:readline';
import process from 'node:process';
import { connect } from './connect.mjs';

const clock = () => performance.timeOrigin + performance.now();
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
let connection;

async function run({ n, at, body, plain }) {
  // Sleep until close to the start time, then spin, so that all clients start together.
  const wait = at - clock() - 3;
  if (wait > 0) await new Promise(done => setTimeout(done, wait));
  while (clock() < at);
  const start = clock();
  let value;
  try { value = plain ? await connection.plain(...plain) : await connection.call(body); }
  catch (error) { value = { kind: error.kind ?? 'error', message: String(error.cause?.message ?? error.message).slice(0, 300) }; }
  send({ n, start, end: clock(), value, usage: connection.usage() });
}

createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line);
  if (connection) run(message);
  else { connection = connect(message); send({ ready: true }); }
}).on('close', () => { connection?.close(); process.exit(0); });
