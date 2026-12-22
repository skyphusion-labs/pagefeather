// Bunny Edge Scripting host: configuration and wiring only.
import { edgeHandler } from '../edge.mjs';
import { guarded, parseOrigin, refusal, storeFrom } from './guard.mjs';
import { holdsAccountKey } from './bunny-config.mjs';

// config: { origin, driver, createStore } or { origin, auth, operations, executor, revision }.
// environmentNames are the names of the script variables and secrets. There is no default: anything
// but a list means that they were not read.
export function bunnyHost({ origin, driver, createStore, environmentNames, ...adapters } = {}) {
  // N10: a script that can read an account key name serves nothing.
  if (!Array.isArray(environmentNames)) return () => Promise.resolve(refusal(503, 'environment_unreadable'));
  if (holdsAccountKey(environmentNames)) return () => Promise.resolve(refusal(503, 'forbidden_credential'));
  return guarded({ origin: parseOrigin(origin),
    handler: edgeHandler({ ...adapters, ...storeFrom(driver, createStore) }) });
}

// Supply the standalone SDK and private runtime adapters at startup.
export function serveBunny(BunnySDK, config) {
  return BunnySDK.net.http.serve(bunnyHost(config));
}
