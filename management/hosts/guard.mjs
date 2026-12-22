// The one gate in front of the shared handler on every host (#3866). It runs before routing.
// It holds no provider code. A host file gives it the configured origin and the shared handler.

const noCache = {
  'cache-control': 'private, no-store, no-cache, max-age=0',
  'cdn-cache-control': 'no-store',
  'surrogate-control': 'no-store',
};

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

function uncached(response) {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(noCache)) headers.set(name, value);
  return new Response(response.body, { status: response.status, headers });
}

export function refusal(status, kind) {
  return uncached(Response.json({ error: { kind } }, { status }));
}

// origin is the result of parseOrigin. accepts is an extra host rule that can only refuse.
export function guarded({ origin, handler, accepts = () => true }) {
  return async request => {
    if (!origin) return refusal(503, 'origin_not_configured');
    let target = null;
    try { target = new URL(request.url).origin; } catch { /* refused below */ }
    if (target !== origin.origin || !accepts(request)) return refusal(421, 'wrong_origin');
    try {
      return uncached(await handler(request));
    } catch {
      return refusal(503, 'unavailable');
    }
  };
}

// The store seam. A provider driver has atomic(statements) and read({sql, params}).
// createStore(driver) returns { auth, operations }. Without both, every protected route refuses.
export function storeFrom(driver, createStore) {
  return driver && createStore ? createStore(driver) : {};
}
