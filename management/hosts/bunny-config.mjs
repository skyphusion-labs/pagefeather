// The configuration of the Bunny host. N10: the account API key is never there.
import { ORIGIN_VAR, holdsApiToken } from './cloudflare-config.mjs';
import { WRITES_ON, WRITES_VAR, parseOrigin, writesEnabled } from './guard.mjs';

// A trip wire on variable names. The exact list below is what an install sends.
// A database token is allowed on this host, so TOKEN alone is not refused.
export const holdsAccountKey = names => holdsApiToken(names) || names.some(name => /^BUNNY[A-Z0-9_]*KEY$/i.test(name));

// The variables and secrets an install sends. Today the list is the origin, and the
// switch of the write routes if it is on.
export function bunnyEnvironment({ origin, writes = false }) {
  return [{ type: 'variable', name: ORIGIN_VAR, value: origin },
    ...(writes ? [{ type: 'variable', name: WRITES_VAR, value: WRITES_ON }] : [])];
}

// Refuses any list that is not exactly the one above.
export function checkBunnyEnvironment(entries) {
  const refuse = () => { throw new Error('forbidden_bunny_environment'); };
  if (!Array.isArray(entries)) refuse();
  const origin = entries.find(entry => entry?.name === ORIGIN_VAR);
  const writes = entries.find(entry => entry?.name === WRITES_VAR);
  if (entries.length !== (writes ? 2 : 1)) refuse();
  if (writes && (writes.type !== 'variable' || !writesEnabled(writes.value))) refuse();
  if (origin?.type !== 'variable' || !parseOrigin(origin.value)) refuse();
  return entries;
}
