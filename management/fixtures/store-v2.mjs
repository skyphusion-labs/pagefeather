// A version 2 store for tests. Each row is made through the contract in store.mjs.
import { readFileSync } from 'node:fs';
import { issueToken } from '../auth.mjs';
import { sqliteDriver } from '../sqlite.mjs';
import { managementStore, newClaimId } from '../store.mjs';

const identity = { storeId: 'test-store', generation: 1 };
export const openStore = db => managementStore(sqliteDriver(db), identity);

// people is { principal: [[site, action], ...] }. The result has one token for each person.
export async function testStore(db, { tenant, sites, people }) {
  db.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  const store = openStore(db);
  const won = async (write, input) => {
    const { kind } = await write({ claimId: newClaimId(), actor: 'test', ...input });
    if (kind !== 'won') throw new Error('Test store write: ' + kind);
  };
  await won(store.writers.initialize, {});
  await won(store.tenants.add, { tenant });
  for (const site of sites) await won(store.sites.add, { tenant, site });
  const tokens = {};
  for (const [principal, grants] of Object.entries(people)) {
    tokens[principal] = issueToken();
    await won(store.principals.add, { tenant, principal });
    await won(store.tokens.issue, { tenant, principal, digest: tokens[principal].digest, ttl: 3600000 });
    for (const [site, action] of grants) await won(store.grants.add, { tenant, principal, site, action });
  }
  return { store, tokens };
}
