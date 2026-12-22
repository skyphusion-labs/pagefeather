// Cloudflare Workers host: configuration and wiring only.
import { edgeHandler } from '../edge.mjs';
import { WRITES_VAR, guarded, parseOrigin, refusal, storeFrom, writesEnabled } from './guard.mjs';
import { D1_BINDING, ORIGIN_VAR, holdsApiToken } from './cloudflare-config.mjs';

// createDriver(binding) and createStore(driver) come from the portable store (#3864).
export function cloudflareHost({ createDriver, createStore } = {}) {
  const cache = new WeakMap();
  // A wrapping host module can give private adapters in env.CONTROLLER. Build once for each set,
  // switch and origin.
  const inner = (env, origin) => {
    const writes = writesEnabled(env[WRITES_VAR]);
    const key = env.CONTROLLER && typeof env.CONTROLLER === 'object' ? env.CONTROLLER : env;
    if (!cache.has(key)) cache.set(key, new Map());
    const handlers = cache.get(key), setting = writes + ' ' + origin.origin;
    if (!handlers.has(setting)) {
      const binding = env[D1_BINDING];
      const adapters = key === env.CONTROLLER ? key
        : storeFrom(binding && createDriver?.(binding), createStore);
      // The switch decides, not an adapter that has its own writeStore.
      handlers.set(setting, edgeHandler({ ...adapters, origin, writeStore: writes ? adapters : undefined }));
    }
    return handlers.get(setting);
  };
  return {
    fetch(request, env = {}) {
      if (holdsApiToken(Object.keys(env))) return Promise.resolve(refusal(503, 'forbidden_credential'));
      const origin = parseOrigin(env[ORIGIN_VAR]);
      return guarded({ origin, handler: value => inner(env, origin)(value) })(request);
    },
  };
}

export default cloudflareHost();
