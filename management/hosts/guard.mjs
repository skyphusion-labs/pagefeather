// The one gate in front of the shared handler on every host (#3866). It runs before routing.
// It holds no provider code. A host file gives it the configured origin and the shared handler.
import { closed } from '../store-driver.mjs';

// The header that each reply has for the visitor. The install command gives it to a pull zone too.
export const NO_CACHE = 'private, no-store, no-cache, max-age=0';
const noCache = {
  'cache-control': NO_CACHE,
  'cdn-cache-control': 'no-store',
  'surrogate-control': 'no-store',
};

// No reply is a page unless its handler says so. A handler that serves a page
// sets its own policy, and these values do not replace it.
const pageDefaults = {
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
  'referrer-policy': 'no-referrer',
};

// For this one host only: the other hosts of the owner below the same name are not ours.
const HSTS = 'max-age=31536000';

// The one switch of the owner (N21, #3926). It controls the write routes, the
// passkey routes and the pages. Only this exact word turns them on, and it names
// the one command that they take.
export const WRITES_VAR = 'PF_MANAGEMENT_WRITES';
export const WRITES_ON = 'test-change';
export const writesEnabled = value => value === WRITES_ON;
// The driver that a hosted service gives its store. With the switch off it refuses each write and sends
// nothing, so a read path that also writes cannot change a store that its owner did not open (#3963).
export const hostedDriver = (driver, writes) => !driver || writesEnabled(writes) ? driver : closed(driver);

// A public DNS name: at least two labels, a last label that starts with a letter, no final dot.
// This also refuses IP addresses and "localhost".
const dnsName = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

// One exact origin: scheme, host and port, written the way URL.origin writes it (N17).
// localPort selects the local rules (N19). Without it the value must be an https origin.
export function parseOrigin(value, { localPort } = {}) {
  if (typeof value !== 'string') return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.origin !== value) return null;
  if (localPort === undefined) {
    if (url.protocol !== 'https:' || !dnsName.test(url.hostname)) return null;
  } else if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(url.hostname) ||
      Number(url.port || 80) !== localPort) {
    return null;
  }
  // The passkey RP ID is the full host, never a parent name (N18). An IP address cannot be an RP ID.
  return Object.freeze({ origin: value, host: url.host, rpId: url.hostname === '127.0.0.1' ? null : url.hostname });
}

// plain is true only for the http origin of the local host.
function secured(response, plain = false) {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(noCache)) headers.set(name, value);
  headers.set('x-content-type-options', 'nosniff');
  if (!plain) headers.set('strict-transport-security', HSTS);
  for (const [name, value] of Object.entries(pageDefaults)) if (!headers.has(name)) headers.set(name, value);
  return new Response(response.body, { status: response.status, headers });
}

export function refusal(status, kind, plain) {
  return secured(Response.json({ error: { kind } }, { status }), plain);
}

// origin is the result of parseOrigin. accepts is an extra host rule that can only refuse.
export function guarded({ origin, handler, accepts = () => true }) {
  const plain = origin?.origin.startsWith('http:');
  return async request => {
    if (!origin) return refusal(503, 'origin_not_configured');
    let target = null;
    try { target = new URL(request.url).origin; } catch { /* refused below */ }
    if (target !== origin.origin || !accepts(request)) return refusal(421, 'wrong_origin', plain);
    try {
      return secured(await handler(request), plain);
    } catch {
      return refusal(503, 'unavailable', plain);
    }
  };
}

// A state move can end the authority of a store while copies of its service still run. So a store that can
// authorize brings ready, the check for each protected request. Without it a host builds no handler (#4076).
function checked(adapters) {
  if (adapters.auth && typeof adapters.ready !== 'function') {
    // The reply says "unavailable" only. This fixed text is for the log of the owner.
    console.error('pagefeather management: store_check_missing');
    throw new TypeError('store_check_missing');
  }
  return adapters;
}

// The store seam. A provider driver is described in store-driver.mjs.
// createStore(driver) returns { auth, operations, ready }. Without auth and operations, every protected route
// refuses. The write routes need the whole contract of store.mjs, and refuse without it.
export function storeFrom(driver, createStore) {
  return driver && createStore ? checked(createStore(driver)) : {};
}

// The adapters that a wrapping host module makes itself. This service does not know their store, so they can
// say with this word that they check it themselves. No other value stands for a missing check.
export const SELF_CHECKED = 'self-checked';
export function privateAdapters({ ready, ...adapters }) {
  return ready === SELF_CHECKED ? adapters : checked({ ...adapters, ready });
}
