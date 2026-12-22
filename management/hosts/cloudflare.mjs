// Cloudflare Workers host: configuration and wiring only.
import { edgeHandler } from '../edge.mjs';
import { WRITES_VAR, guarded, hostedDriver, parseOrigin, refusal, storeFrom, writesEnabled } from './guard.mjs';
import { D1_BINDING, ORIGIN_VAR, holdsApiToken } from './cloudflare-config.mjs';
import { serviceStore } from './store.mjs';
import { GENERATION_VAR, MARK_HEADER, STORE_ID_VAR, settingsMark } from './store-vars.mjs';
import { d1Driver } from '../d1-driver.mjs';

// createDriver(binding) and createStore(driver) are the portable store (#3864). A test gives its own.
export function cloudflareHost({ createDriver = d1Driver, createStore } = {}) {
  const cache = new WeakMap();
  const unconfigured = edgeHandler();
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
        : storeFrom(hostedDriver(binding && createDriver(binding), env[WRITES_VAR]),
          createStore ?? serviceStore({ storeId: env[STORE_ID_VAR], generation: env[GENERATION_VAR] }));
      // The switch decides, not an adapter that has its own writeStore.
      handlers.set(setting, writes || adapters.auth || adapters.executor
        ? edgeHandler({ ...adapters, origin, writeStore: writes ? adapters : undefined }) : unconfigured);
    }
    return handlers.get(setting);
  };
  return {
    async fetch(request, env = {}) {
      if (holdsApiToken(Object.keys(env))) return refusal(503, 'forbidden_credential');
      const origin = parseOrigin(env[ORIGIN_VAR]);
      const reply = await guarded({ origin, handler: value => inner(env, origin)(value) })(request);
      const mark = await settingsMark({ storeId: env[STORE_ID_VAR], generation: env[GENERATION_VAR],
        writes: writesEnabled(env[WRITES_VAR]) });
      if (mark) reply.headers.set(MARK_HEADER, mark);
      return reply;
    },
  };
}

export default cloudflareHost();
