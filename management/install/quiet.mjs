// The one wait after a change of the running service (#4003). On a new Worker, Cloudflare sent some requests
// to the version from before, up to 14.1 seconds after the command had ended: one location, one day, few
// runs. So one good reply, or a few in a row, prove nothing. The wait ends only after a quiet time: good
// replies without a break, each on a new connection, for 30 seconds by the clock and at least 20 of them. Each
// other reply starts both again. A count alone took 102 seconds live, because of the time of each read.
export const QUIET_READS = 20;
export const QUIET_MS = 30_000;
export const QUIET_GAP_MS = 500;
export const WAIT_READS = 240;
// For a read: a connection that was open before can stay with one copy of the service.
export const NEW_CONNECTION = Object.freeze({ connection: 'close' });

// read gives true for a reply of the new version. false: the hard end came first. clock gives milliseconds.
export async function quiet(read, { sleep, inTime = () => true, clock = () => performance.now() }) {
  let row = 0, span = 0, last = 0;
  for (let count = 1; count <= WAIT_READS && inTime(); count++) {
    if (count > 1) await sleep(QUIET_GAP_MS);
    let seen = false;
    try { seen = await read(); } catch { /* not shown */ }
    const at = clock();
    // A round holds one gap, so it is never shorter than that.
    span = seen && row ? span + Math.max(at - last, QUIET_GAP_MS) : 0;
    row = seen ? row + 1 : 0;
    last = at;
    if (row >= QUIET_READS && span >= QUIET_MS) return true;
  }
  return false;
}
