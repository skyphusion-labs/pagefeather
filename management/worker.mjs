import { edgeHandler } from './edge.mjs';

const handlers = new WeakMap();
const unconfigured = edgeHandler();

// A host module can bind store and executor adapters once per environment.
export default {
  fetch(request, env) {
    const config = env?.CONTROLLER;
    if (!config || typeof config !== 'object') return unconfigured(request);
    if (!handlers.has(config)) handlers.set(config, edgeHandler(config));
    return handlers.get(config)(request);
  },
};
