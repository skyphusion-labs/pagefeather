// The one wait after a change of the running service (#4003). On a new Worker, Cloudflare sent some requests
// to the version from before, up to 14.1 seconds after the command had ended: one location, one day, few
// runs. So one good reply, or a few in a row, prove nothing. The wait ends only after a quiet time: good
// replies without a break, each on a new connection, over about 30 seconds. Each other reply starts the time
// again. The count of the gaps gives the time, so a slow read only makes it longer.
export const QUIET_READS = 61;
export const QUIET_GAP_MS = 500;
export const WAIT_READS = 240;
// For a read: a connection that was open before can stay with one copy of the service.
export const NEW_CONNECTION = Object.freeze({ connection: 'close' });

// read gives true for a reply of the new version. false: the hard end came first.
export async function quiet(read, { sleep, inTime = () => true }) {
  let row = 0;
  for (let count = 1; count <= WAIT_READS && inTime(); count++) {
    if (count > 1) await sleep(QUIET_GAP_MS);
    let seen = false;
    try { seen = await read(); } catch { /* not shown */ }
    row = seen ? row + 1 : 0;
    if (row === QUIET_READS) return true;
  }
  return false;
}
