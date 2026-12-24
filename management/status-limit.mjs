export const STATUS_EXECUTION_LIMIT = 4;
// Lower than the service limit, so one tenant cannot hold every slot (#3577).
export const STATUS_TENANT_LIMIT = 2;

// One pool of processes for all commands of one service (#3232). It has no queue.
// take() returns the function that gives the slot back, or null when there is none.
export function processPool() {
  const held = new Map();
  let total = 0;
  return { take(tenant) {
    const own = held.get(tenant) ?? 0;
    if (total >= STATUS_EXECUTION_LIMIT || own >= STATUS_TENANT_LIMIT) return null;
    total++;
    held.set(tenant, own + 1);
    let given = false;
    return () => {
      if (given) return;
      given = true;
      total--;
      held.set(tenant, held.get(tenant) - 1);
      if (!held.get(tenant)) held.delete(tenant);
    };
  } };
}

// Only the host may share results, after checking each caller independently.
// The edge bounds outstanding private calls without pooling their authority.
export function limitStatus(run, { share = true, pool = processPool() } = {}) {
  const flights = new Map();
  return async (tenant, id, { signal, principal, digest } = {}) => {
    const key = JSON.stringify([tenant, id]);
    if (signal?.aborted) return { kind: 'unknown' };
    let group = flights.get(key);
    if (!group) {
      const release = pool.take(tenant);
      if (!release) return { kind: 'busy' };
      group = Object.assign(new Set(), { release });
      flights.set(key, group);
    }
    if (group.size >= 32 || [...group].some(item => item.controller.signal.aborted)) return { kind: 'busy' };
    let flight = share ? group.values().next().value : undefined;
    if (!flight) {
      const controller = new AbortController();
      // Install the flight before starting work, so concurrent callers join it.
      const promise = Promise.resolve().then(() =>
        run(tenant, id, { signal: controller.signal, principal, digest })
      ).finally(() => {
        group.delete(flight);
        if (group.size === 0) { flights.delete(key); group.release(); }
      });
      flight = { controller, promise, callers: 0 };
      group.add(flight);
    }
    flight.callers++;
    let onAbort;
    try {
      if (!signal) return await flight.promise;
      const aborted = new Promise(resolve => {
        onAbort = () => resolve({ kind: 'unknown' });
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) onAbort();
      });
      return await Promise.race([flight.promise, aborted]);
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
      flight.callers--;
      if (flight.callers === 0 && signal?.aborted) flight.controller.abort();
    }
  };
}
