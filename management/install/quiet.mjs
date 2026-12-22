// The one wait after a change of the running service (#4003). On a new Worker, Cloudflare sent some requests
// to the version from before, up to 14.1 seconds after the command had ended: one location, one day, few
// runs. So one good reply, or a few in a row, prove nothing. The wait ends only after a quiet time: good
// replies without a break, each on a new connection, for 30 seconds by the clock and at least 20 of them. Each
// other reply starts both again. A count alone took 102 seconds live, because of the time of each read.
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { Socket } from 'node:net';

export const QUIET_READS = 20;
export const QUIET_MS = 30_000;
export const QUIET_GAP_MS = 500;
export const WAIT_READS = 240;
export const REPLY_LIMIT = 1024 * 1024;

// One request on a connection of its own, for a read of the quiet wait: a connection that was open before can
// stay with one copy of the service. "connection: close" does not do that with a fetch that speaks HTTP/2,
// because HTTP/2 keeps the connection (#4045). "agent: false" makes a new agent for this request only, and
// node:https speaks HTTP/1.1. The reply is a Response with "connection", the socket that carried it, and
// "localPort", the port of that socket on this computer. A redirect is not followed. The
// certificate and the host name are checked as usual; "ca" is for a test certificate. Plain HTTP is for the
// local loopback address only. A proxy from the environment is not read here. An error holds no part of the
// request.
export function freshFetch(url, { method = 'GET', headers = {}, body, signal, ca } = {}) {
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error('fresh_request_failed'));
    try {
      const target = new URL(url);
      const local = target.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(target.hostname);
      if (target.protocol !== 'https:' && !local) return fail();
      const request = (local ? httpRequest : httpsRequest)(target, { method, headers, signal, ca, agent: false }, incoming => {
        const connection = incoming.socket, localPort = connection.localPort, parts = [];
        let size = 0;
        incoming.on('error', fail);
        incoming.on('aborted', fail);
        incoming.on('data', part => {
          size += part.length;
          if (size <= REPLY_LIMIT) return parts.push(part);
          fail();
          request.destroy();
        });
        incoming.on('end', () => {
          try {
            const bytes = [204, 205, 304].includes(incoming.statusCode) ? null : Buffer.concat(parts);
            const reply = new Response(bytes, { status: incoming.statusCode,
              headers: Object.entries(incoming.headers).flatMap(([name, value]) => [value].flat().map(one => [name, one])) });
            resolve(Object.assign(reply, { connection, localPort }));
          } catch { fail(); }
        });
      });
      request.on('error', fail);
      request.end(body);
    } catch { fail(); }
  });
}

// The reader that goes with a fetch: the real fetch keeps connections, so its reads go through freshFetch.
// A caller with its own fetch reads through it, and it names a connection only if it can.
export const readerFor = fetchImpl => fetchImpl === fetch ? freshFetch : fetchImpl;

// read gives the socket of a reply of the new version, or a list of them when one round has more reads.
// Only a socket counts: each other value, an empty list and a list in a list are a reply that did not show it.
// Each read that counts needs a socket of its own, so a reader that does not name a new one never ends the
// wait. The result is { reads, connections }, or false when the hard end came first. clock gives milliseconds.
export async function quiet(read, { sleep, inTime = () => true, clock = () => performance.now() }) {
  let row = 0, span = 0, last = 0, reads = 0;
  const connections = new Set();
  for (let count = 1; count <= WAIT_READS && inTime(); count++) {
    if (count > 1) await sleep(QUIET_GAP_MS);
    let each = [];
    try { each = [await read()].flat(); } catch { /* not shown */ }
    const seen = each.length > 0 && each.every(connection => connection instanceof Socket);
    const at = clock();
    // A round holds one gap, so it is never shorter than that.
    span = seen && row ? span + Math.max(at - last, QUIET_GAP_MS) : 0;
    row = seen ? row + 1 : 0;
    last = at;
    if (!seen) {
      connections.clear();
      reads = 0;
    } else {
      for (const connection of each) {
        reads++;
        connections.add(connection);
      }
    }
    if (row >= QUIET_READS && span >= QUIET_MS && connections.size >= reads) return { reads, connections: connections.size };
  }
  return false;
}
