// Starts of a preflight in one window of time (#3232). Fixed numbers, on purpose.
export const PREFLIGHT_WINDOW_MS = 60000;
export const PREFLIGHT_TENANT_STARTS = 10;
export const PREFLIGHT_HOST_STARTS = 30;

export function preflightRate(now) {
  let starts = [];
  const current = () => {
    const at = now();
    return starts = starts.filter(start => at - start.at < PREFLIGHT_WINDOW_MS);
  };
  return {
    full(tenant) {
      const list = current();
      return list.length >= PREFLIGHT_HOST_STARTS ||
        list.filter(start => start.tenant === tenant).length >= PREFLIGHT_TENANT_STARTS;
    },
    started(tenant) { starts.push({ tenant, at: now() }); },
  };
}
