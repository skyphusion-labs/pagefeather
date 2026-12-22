// Cloudflare Workers host: configuration and wiring only.
import { edgeHandler } from '../edge.mjs';
import { WRITES_VAR, guarded, parseOrigin, refusal, storeFrom, writesEnabled } from './guard.mjs';
import { D1_BINDING, ORIGIN_VAR, holdsApiToken } from './cloudflare-config.mjs';

// createDriver(binding) and createStore(driver) come from the portable store (#3864).
export function cloudflareHost({ createDriver, createStore } = {}) {
  const cache = { on: new WeakMap(), off: new WeakMap() };
  // A wrapping host module can give private adapters in env.CONTROLLER. Build once for each set.
  const inner = env => {
    const writes = writesEnabled(env[WRITES_VAR]);
    const handlers = cache[writes ? 'on' : 'off'];
    const key = env.CONTROLLER && typeof env.CONTROLLER === 'object' ? env.CONTROLLER : env;
    if (!handlers.has(key)) {
      const binding = env[D1_BINDING];
      const adapters = key === env.CONTROLLER ? key
        : storeFrom(binding && createDriver?.(binding), createStore);
      // The switch decides, not an adapter that has its own writeStore.
      handlers.set(key, edgeHandler({ ...adapters, writeStore: writes ? adapters : undefined }));
    }
    return handlers.get(key);
  };
  return {
    fetch(request, env = {}) {
      if (holdsApiToken(Object.keys(env))) return Promise.resolve(refusal(503, 'forbidden_credential'));
      return guarded({ origin: parseOrigin(env[ORIGIN_VAR]), handler: value => inner(env)(value) })(request);
    },
  };
}

export default cloudflareHost();
