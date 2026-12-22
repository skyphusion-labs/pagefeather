// The configuration of the Bunny host. N10: the account API key is never there.
import { ORIGIN_VAR, holdsApiToken } from './cloudflare-config.mjs';
import { parseOrigin } from './guard.mjs';
import { GENERATION_VAR, STORE_ID_VAR } from './store-vars.mjs';

// A trip wire on variable names. The exact list below is what an install sends.
// A database token is allowed on this host, so TOKEN alone is not refused.
export const holdsAccountKey = names => holdsApiToken(names) || names.some(name => /^BUNNY[A-Z0-9_]*KEY$/i.test(name));

// The script secrets that hold the database address and its token.
export const DB_URL_SECRET = 'PF_MANAGEMENT_DB_URL';
export const DB_TOKEN_SECRET = 'PF_MANAGEMENT_DB_TOKEN';

// The variables an install sends. The two secrets are set apart, when the database token is made.
export function bunnyEnvironment({ origin, storeId, generation }) {
  return [{ type: 'variable', name: ORIGIN_VAR, value: origin },
    { type: 'variable', name: STORE_ID_VAR, value: storeId },
    { type: 'variable', name: GENERATION_VAR, value: String(generation) }];
}

// Refuses any list that is not exactly the one above.
export function checkBunnyEnvironment(entries) {
  const refuse = () => { throw new Error('forbidden_bunny_environment'); };
  if (!Array.isArray(entries) || entries.length !== 3) refuse();
  const [origin, store, generation] = entries;
  if (origin?.type !== 'variable' || origin.name !== ORIGIN_VAR || !parseOrigin(origin.value)) refuse();
  for (const [entry, name] of [[store, STORE_ID_VAR], [generation, GENERATION_VAR]]) {
    if (entry?.type !== 'variable' || entry.name !== name || typeof entry.value !== 'string' || !entry.value) refuse();
  }
  return entries;
}
