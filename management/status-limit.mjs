export const STATUS_EXECUTION_LIMIT = 4;
// Lower than the service limit, so one tenant cannot hold every slot (#3577).
export const STATUS_TENANT_LIMIT = 2;

// Only the host may share results, after checking each caller independently.
// The edge bounds outstanding private calls without pooling their authority.
export function limitStatus(run, { share = true } = {}) {
  const flights = new Map();
  return async (tenant, id, { signal, principal, digest } = {}) => {
    const key = JSON.stringify([tenant, id]);
    if (signal?.aborted) return { kind: 'unknown' };
    let group = flights.get(key);
    if (!group) {
      const held = [...flights.values()].filter(other => other.tenant === tenant).length;
      if (flights.size >= STATUS_EXECUTION_LIMIT || held >= STATUS_TENANT_LIMIT) return { kind: 'busy' };
      group = Object.assign(new Set(), { tenant });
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
        if (group.size === 0) flights.delete(key);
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
