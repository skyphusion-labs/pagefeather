// The configuration of the Bunny host. N10: the account API key is never there.
import { ORIGIN_VAR, holdsApiToken } from './cloudflare-config.mjs';
import { parseOrigin } from './guard.mjs';

// A trip wire on variable names. The exact list below is what an install sends.
// A database token is allowed on this host, so TOKEN alone is not refused.
export const holdsAccountKey = names => holdsApiToken(names) || names.some(name => /^BUNNY[A-Z0-9_]*KEY$/i.test(name));

// The variables and secrets an install sends. Today the list is the origin only.
export function bunnyEnvironment({ origin }) {
  return [{ type: 'variable', name: ORIGIN_VAR, value: origin }];
}

// Refuses any list that is not exactly the one above.
export function checkBunnyEnvironment(entries) {
  const refuse = () => { throw new Error('forbidden_bunny_environment'); };
  if (!Array.isArray(entries) || entries.length !== 1) refuse();
  const [origin] = entries;
  if (origin?.type !== 'variable' || origin.name !== ORIGIN_VAR || !parseOrigin(origin.value)) refuse();
  return entries;
}
