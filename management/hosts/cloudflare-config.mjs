// The whole configuration of the management Worker. This is the only place that names the D1 binding (N10).
import { parseOrigin } from './guard.mjs';
import { GENERATION_VAR, STORE_ID_VAR } from './store-vars.mjs';

export const D1_BINDING = 'DB';
export const ORIGIN_VAR = 'PF_MANAGEMENT_ORIGIN';

// A Worker of this service never holds a Cloudflare API token, under any of these names (N10).
export const holdsApiToken = names => names.some(name =>
  /^(CF|CLOUDFLARE)_[A-Z0-9_]*(TOKEN|KEY)$/i.test(name) || /API_?(TOKEN|KEY)/i.test(name));

// The bindings an upload sends: one database and three plain variables. No secret.
export function workerBindings({ origin, databaseId, storeId, generation }) {
  return [
    { type: 'd1', name: D1_BINDING, id: databaseId },
    { type: 'plain_text', name: ORIGIN_VAR, text: origin },
    { type: 'plain_text', name: STORE_ID_VAR, text: storeId },
    { type: 'plain_text', name: GENERATION_VAR, text: String(generation) },
  ];
}

// Refuses any binding list that is not exactly the one above. Each name is compared on its own,
// so a name that holds a comma cannot stand for two bindings.
export function checkWorkerBindings(bindings) {
  const refuse = () => { throw new Error('forbidden_worker_binding'); };
  if (!Array.isArray(bindings) || bindings.length !== 4) refuse();
  const database = bindings.find(binding => binding?.name === D1_BINDING);
  const origin = bindings.find(binding => binding?.name === ORIGIN_VAR);
  if (database?.type !== 'd1' || typeof database.id !== 'string' || !database.id) refuse();
  if (origin?.type !== 'plain_text' || !parseOrigin(origin.text)) refuse();
  for (const name of [STORE_ID_VAR, GENERATION_VAR]) {
    const value = bindings.find(binding => binding?.name === name);
    if (value?.type !== 'plain_text' || typeof value.text !== 'string' || !value.text) refuse();
  }
  return bindings;
}
