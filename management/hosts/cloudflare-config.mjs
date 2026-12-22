// The whole configuration of the management Worker. This is the only place that names the D1 binding (N10).
export const D1_BINDING = 'DB';
export const ORIGIN_VAR = 'PF_MANAGEMENT_ORIGIN';

// A Worker of this service never holds a Cloudflare API token, under any of these names (N10).
export const holdsApiToken = names => names.some(name =>
  /^(CF|CLOUDFLARE)_[A-Z0-9_]*(TOKEN|KEY)$/i.test(name) || /API_?(TOKEN|KEY)/i.test(name));

// The bindings an upload sends: one database and one plain variable. No secret.
export function workerBindings({ origin, databaseId }) {
  return [
    { type: 'd1', name: D1_BINDING, id: databaseId },
    { type: 'plain_text', name: ORIGIN_VAR, text: origin },
  ];
}

// Refuses any binding list that is not exactly the one above.
export function checkWorkerBindings(bindings) {
  const found = bindings.map(binding => binding.type + ':' + binding.name).sort();
  const wanted = ['d1:' + D1_BINDING, 'plain_text:' + ORIGIN_VAR].sort();
  if (holdsApiToken(bindings.map(binding => binding.name)) || found.join() !== wanted.join()) {
    throw new Error('forbidden_worker_binding');
  }
  return bindings;
}
