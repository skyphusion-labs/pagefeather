// The whole configuration of the management Worker. This is the only place that names the D1 binding (N10).
import { WRITES_ON, WRITES_VAR, parseOrigin, writesEnabled } from './guard.mjs';

export const D1_BINDING = 'DB';
export const ORIGIN_VAR = 'PF_MANAGEMENT_ORIGIN';

// A Worker of this service never holds a Cloudflare API token, under any of these names (N10).
export const holdsApiToken = names => names.some(name =>
  /^(CF|CLOUDFLARE)_[A-Z0-9_]*(TOKEN|KEY)$/i.test(name) || /API_?(TOKEN|KEY)/i.test(name));

// The bindings an upload sends: one database and one plain variable. No secret.
// The switch of the write routes is a second plain variable, and absent means off.
export function workerBindings({ origin, databaseId, writes = false }) {
  return [
    { type: 'd1', name: D1_BINDING, id: databaseId },
    { type: 'plain_text', name: ORIGIN_VAR, text: origin },
    ...(writes ? [{ type: 'plain_text', name: WRITES_VAR, text: WRITES_ON }] : []),
  ];
}

// Refuses any binding list that is not exactly the one above. Each name is compared on its own,
// so a name that holds a comma cannot stand for two bindings.
export function checkWorkerBindings(bindings) {
  const refuse = () => { throw new Error('forbidden_worker_binding'); };
  if (!Array.isArray(bindings)) refuse();
  const writes = bindings.find(binding => binding?.name === WRITES_VAR);
  if (bindings.length !== (writes ? 3 : 2)) refuse();
  if (writes && (writes.type !== 'plain_text' || !writesEnabled(writes.text))) refuse();
  const database = bindings.find(binding => binding?.name === D1_BINDING);
  const origin = bindings.find(binding => binding?.name === ORIGIN_VAR);
  if (database?.type !== 'd1' || typeof database.id !== 'string' || !database.id) refuse();
  if (origin?.type !== 'plain_text' || !parseOrigin(origin.text)) refuse();
  return bindings;
}
