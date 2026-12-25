// If a program answers on the port of a local service.
import { connect } from 'node:net';
import { refuse } from './record.mjs';

// The address that the local service listens on (hosts/local.mjs).
export const LOCAL_ADDRESS = '127.0.0.1';

// True when a program takes a connection on the port. A result that is neither is refused.
export const answers = port => new Promise((resolve, reject) => {
  const socket = connect({ host: LOCAL_ADDRESS, port });
  const done = (act, value) => { socket.destroy(); act(value); };
  socket.setTimeout(3000, () => done(reject, new Error('timeout')));
  socket.on('connect', () => done(resolve, true));
  socket.on('error', error => done(error.code === 'ECONNREFUSED' ? resolve : reject,
    error.code === 'ECONNREFUSED' ? false : error));
});

// Refuse if the service runs, or if that cannot be read.
export async function stoppedAt(value, nothing = 'Nothing was changed.') {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) refuse(`--port must be a port number. ${nothing}`);
  let open;
  try { open = await answers(port); }
  catch { refuse(`It was not read if a program answers on ${LOCAL_ADDRESS}:${port}. ${nothing}`); }
  if (open) refuse(`A program answers on ${LOCAL_ADDRESS}:${port}. Stop the local service first. ${nothing}`);
}
