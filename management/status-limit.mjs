export const STATUS_EXECUTION_LIMIT = 4;

export function limitStatus(run) {
  const flights = new Map();
  return async (tenant, id, { signal, principal, digest } = {}) => {
    const key = JSON.stringify([tenant, id]);
    if (signal?.aborted) return { kind: 'unknown' };
    let flight = flights.get(key);
    if (flight?.controller.signal.aborted) return { kind: 'busy' };
    if (!flight) {
      if (flights.size >= STATUS_EXECUTION_LIMIT) return { kind: 'busy' };
      const controller = new AbortController();
      // Install the flight before starting work, so concurrent callers join it.
      const promise = Promise.resolve().then(() =>
        run(tenant, id, { signal: controller.signal, principal, digest })
      ).finally(() => flights.delete(key));
      flight = { controller, promise, callers: 0 };
      flights.set(key, flight);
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
