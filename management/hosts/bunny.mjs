// Bunny Edge Scripting host: configuration and wiring only.
import { edgeHandler } from '../edge.mjs';
import { guarded, hostedDriver, parseOrigin, privateAdapters, refusal, storeFrom, writesEnabled } from './guard.mjs';
import { holdsAccountKey } from './bunny-config.mjs';

// config: { origin, driver, createStore } or { origin, auth, operations, ready, executor, revision }.
// writes is the value of the switch of the write routes, the passkey routes and the pages.
// environmentNames are the names of the script variables and secrets. There is no default: anything
// but a list means that they were not read.
export function bunnyHost({ origin, driver, createStore, writes, environmentNames, ...adapters } = {}) {
  // N10: a script that can read an account key name serves nothing.
  if (!Array.isArray(environmentNames)) return () => Promise.resolve(refusal(503, 'environment_unreadable'));
  if (holdsAccountKey(environmentNames)) return () => Promise.resolve(refusal(503, 'forbidden_credential'));
  // One of the two brings the store. With both, auth of the one could run with no check of the other.
  if (adapters.auth && (driver || createStore)) throw new TypeError('two_stores');
  const all = { ...privateAdapters(adapters), ...storeFrom(hostedDriver(driver, writes), createStore) };
  // The switch decides, not an adapter that has its own writeStore.
  const target = parseOrigin(origin);
  return guarded({ origin: target,
    handler: edgeHandler({ ...all, origin: target, writeStore: writesEnabled(writes) ? all : undefined }) });
}

// Supply the standalone SDK and private runtime adapters at startup.
export function serveBunny(BunnySDK, config) {
  return BunnySDK.net.http.serve(bunnyHost(config));
}
