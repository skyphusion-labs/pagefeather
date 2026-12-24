// #3748. Read names and types from the serving version. No secret values are needed.
export const DIRECT_NAMES = Object.freeze(['HOST', 'DATABASE', 'USER', 'PASSWORD']
  .map(field => 'MYSQL_DIRECT_' + field));

export function mysqlTransport(bindings) {
  const selectors = bindings.filter(b => b.name === 'MYSQL_TRANSPORT');
  // Other Hyperdrive bindings can serve unrelated code on the same Worker.
  const hd = bindings.filter(b => b.name === 'HYPERDRIVE');
  const direct = bindings.filter(b => b.name?.startsWith('MYSQL_DIRECT_'));
  if (selectors.length > 1 || (selectors.length && selectors[0].type !== 'plain_text')) return null;
  const transport = selectors.length ? selectors[0].text : 'hyperdrive';
  if (transport === 'hyperdrive') {
    return hd.length === 1 && hd[0].type === 'hyperdrive'
      && !direct.length ? transport : null;
  }
  if (transport !== 'direct' || hd.length || bindings.some(b => b.type === 'hyperdrive')
    || direct.length !== DIRECT_NAMES.length) return null;
  return DIRECT_NAMES.every(name => direct.some(b => b.name === name && b.type === 'secret_text'))
    ? transport : null;
}

// #4428: the connections a direct site can have open at once, from the code (#4321).
// runtime/tests/mysql-direct-connections.test.mjs counts the places and reads these.
export const DIRECT_CONNECTIONS = Object.freeze({
  isolate: 2,     // each Worker isolate: the PHP run and the upload sweep
  cronObject: 4,  // once for the site, with the cron object on
  poolObject: 1,  // each overflow pool object (PHP_OVERFLOW): its PHP run. Not measured on direct.
});

// What one site can hold open. The number of isolates is not known; a caller states the number it assumes.
export function siteConnections({ isolates, cronObject, poolObjects }) {
  return isolates * DIRECT_CONNECTIONS.isolate + (cronObject ? DIRECT_CONNECTIONS.cronObject : 0)
    + poolObjects * DIRECT_CONNECTIONS.poolObject;
}

// Count the old user as well as the staged one until the old one is revoked.
// MySQL interprets a zero user cap as unlimited.
export function connectionBudget({ maximum, reserve, otherCaps, siteCap, isolates, cronObject, poolObjects }) {
  const positive = value => Number.isSafeInteger(value) && value > 0;
  if (!Array.isArray(otherCaps) || ![maximum, reserve, siteCap, isolates, ...otherCaps].every(positive)
    || typeof cronObject !== 'boolean' || !Number.isSafeInteger(poolObjects) || poolObjects < 0) return false;
  if (siteConnections({ isolates, cronObject, poolObjects }) > siteCap) return false;
  return otherCaps.reduce((sum, cap) => sum + cap, siteCap + reserve) <= maximum;
}

export const DIRECT_EXPOSURE = 'direct-v2. Azure MySQL must admit Cloudflare egress ranges. Other Cloudflare customers and users share these addresses. TLS and the password protect the database. This command does not change the firewall. Refresh the input from the repository root with python3 -I deploy/lib/edge_egress.py cloudflare-direct --format azure-mysql-tfvars --output "$scratch/cloudflare-direct.tfvars.json" and run terraform -chdir=deploy/azure-mysql plan -var-file="$site_tfvars" -var-file="$scratch/cloudflare-direct.tfvars.json".';
