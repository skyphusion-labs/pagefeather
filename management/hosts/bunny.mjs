// Bunny Edge Scripting host: configuration and wiring only.
import { edgeHandler } from '../edge.mjs';
import { guarded, parseOrigin, storeFrom } from './guard.mjs';

// config: { origin, driver, createStore } or { origin, auth, operations, executor, revision }.
export function bunnyHost({ origin, driver, createStore, ...adapters } = {}) {
  return guarded({ origin: parseOrigin(origin),
    handler: edgeHandler({ ...adapters, ...storeFrom(driver, createStore) }) });
}

// Supply the standalone SDK and private runtime adapters at startup.
export function serveBunny(BunnySDK, config) {
  return BunnySDK.net.http.serve(bunnyHost(config));
}
