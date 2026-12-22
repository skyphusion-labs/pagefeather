// The store of the Bunny host from its variables and secrets (#3866). A missing or bad value gives no
// driver, so each protected route answers 503.
import { bunnyDriver } from '../bunny-driver.mjs';
import { DB_TOKEN_SECRET, DB_URL_SECRET } from './bunny-config.mjs';
import { serviceStore } from './store.mjs';
import { GENERATION_VAR, STORE_ID_VAR } from './store-vars.mjs';

export function bunnyStore(read, { fetcher } = {}) {
  let driver;
  try {
    // The provider writes capitals in the host name of the database address.
    const host = new URL(read(DB_URL_SECRET)).hostname.toLowerCase();
    driver = bunnyDriver({ endpoint: `https://${host}/v2/pipeline`, token: read(DB_TOKEN_SECRET), fetcher });
  } catch { /* no driver */ }
  return { driver, createStore: serviceStore({ storeId: read(STORE_ID_VAR), generation: read(GENERATION_VAR) }) };
}
