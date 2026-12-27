// The store operations that install and the operator commands need on a hosted database (#3866). They run
// on the operator machine, with the operator credential (N10). Cloudflare: the D1 HTTP API. Bunny: the
// database pipeline with a database token. Both go through the drivers of #3864. A probe checked the D1
// HTTP API, the Bunny token call and the Bunny revoke on 2026-12-22 UTC (#3870). Not checked live:
// the reply fields of a D1 read that the D1 driver now demands.
import { readFileSync } from 'node:fs';
import { BUNNY_WRITES_ENABLED, bunnyDriver } from '../bunny-driver.mjs';
import { D1_WRITES_ENABLED, d1Driver } from '../d1-driver.mjs';
import { SCHEMA_VERSION, migrateStore, storeHead, storedVersion, verifySchema } from '../schema.mjs';
import { managementStore, newClaimId } from '../store.mjs';
import { apiClient, required } from './api.mjs';
import { newestEvent } from './move-store.mjs';
import { refusalOf } from './provider-reason.mjs';
import { refuse } from './record.mjs';
import { writerIn } from './store-copy.mjs';

// A database token of an operator run ends by itself after this time.
export const OPERATOR_TOKEN_MS = 15 * 60000;

const schemaText = () => readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');

export const writesOff = provider => `hosted_writes_off: this package does not write to a ${provider} store yet ` +
  '(see "Hosted writes" in management/install.md). Nothing was stored.';

// The D1 HTTP API in the shape of a binding, so the D1 driver is the same one that the Worker uses.
function d1Api({ account, databaseId, token, fetchImpl }) {
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}` +
    `/d1/database/${encodeURIComponent(databaseId)}/query`;
  async function send(body) {
    const response = await fetchImpl(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000),
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const data = await response.json();
    if (!response.ok || data.success !== true) {
      throw new Error('D1 query failed: ' + (data.errors ?? []).map(error => error.message).join('; '));
    }
    return data.result;
  }
  const statement = (sql, params = []) => ({ sql, params, bind: (...values) => statement(sql, values),
    all: async () => (await send({ sql, params }))[0] });
  return { prepare: sql => statement(sql), batch: list => send({ batch: list.map(({ sql, params }) => ({ sql, params })) }) };
}

// The gated driver of each provider, and whether its write constant is true.
const hostedDrivers = Object.freeze({
  cloudflare: { open: d1Driver, writes: D1_WRITES_ENABLED },
  bunny: { open: bunnyDriver, writes: BUNNY_WRITES_ENABLED },
});

// drivers: an argument of this function for the tests. No command option, variable or record file reaches it.
export function hostedStore({ fetchImpl = fetch, now = () => Date.now(), sleep, drivers = hostedDrivers } = {}) {
  const bunnyApi = key => apiClient({ base: 'https://api.bunny.net', headers: { AccessKey: key }, fetchImpl, sleep });

  async function bunnyEndpoint({ databaseId, key }) {
    const found = await bunnyApi(key)('GET', `/database/v2/databases/${encodeURIComponent(databaseId)}`);
    // The provider writes capitals in the host name of the database address.
    return 'https://' + new URL(required(found.db?.url)).hostname.toLowerCase() + '/v2/pipeline';
  }

  // Why the last store request was refused (#4001). A request that was taken clears it.
  let refusal = null;
  const noted = access => async (url, init) => {
    const response = await fetchImpl(url, init);
    refusal = await refusalOf(response, { provider: access.provider, secrets: access.secrets, ids: access.ids });
    return response;
  };

  // readOnly: a command that only reads gets a token that cannot write.
  async function open(access, { readOnly = false } = {}) {
    let driver;
    if (access.provider === 'cloudflare') {
      driver = drivers.cloudflare.open(d1Api({ ...access, fetchImpl: noted({ provider: 'cloudflare',
        secrets: [access.token], ids: [access.account, access.databaseId] }) }));
    } else {
      // Required: a caller that does not say it cannot get a token.
      access.issuing();
      const made = await bunnyApi(access.key)('PUT',
        `/database/v2/databases/${encodeURIComponent(access.databaseId)}/auth/generate`,
        { json: { authorization: readOnly ? 'read-only' : 'full-access', expires_at: new Date(now() + OPERATOR_TOKEN_MS).toISOString() } });
      const token = required(made.token);
      const endpoint = await bunnyEndpoint(access);
      driver = drivers.bunny.open({ endpoint, token,
        fetcher: noted({ provider: 'bunny', secrets: [access.key, token],
          ids: [access.databaseId, new URL(endpoint).hostname] }) });
    }
    return { driver, writable: drivers[access.provider].writes === true };
  }

  async function stateOf(driver) {
    const { rows } = await driver.read({ sql: "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' " +
      "AND name IN ('schema_version', 'tenants', 'tokens')", params: [] });
    if (!rows[0].n) return { version: 0, writer: null, passkeys: 0 };
    const version = await storedVersion(driver);
    // Versions 2 and 3 have a writer too, so a store of another install is seen before it is moved.
    if (version !== SCHEMA_VERSION) return { version, writer: [2, 3].includes(version) ? writerIn(await storeHead(driver)) : null, passkeys: 0 };
    await verifySchema(driver);
    const writer = (await driver.read({ sql: 'SELECT store_id, generation, phase FROM writer_authority WHERE singleton = 1',
      params: [] })).rows[0];
    const passkeys = (await driver.read({ sql: 'SELECT count(*) AS n FROM passkeys WHERE enabled = 1', params: [] })).rows[0].n;
    return { version, writer: writer ? { storeId: writer.store_id, generation: writer.generation, phase: writer.phase } : null, passkeys };
  }

  const writable = access => drivers[access.provider].writes === true || refuse(writesOff(access.provider));

  // One read with a given token. true: the database took it. false: it refused it. A failure of
  // another kind is neither, so it throws.
  async function takes(access, token) {
    const response = await fetchImpl(await bunnyEndpoint(access), { method: 'POST', redirect: 'error',
      signal: AbortSignal.timeout(15000), headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ baton: null, requests: [{ type: 'batch', batch: { steps: [{ stmt: { sql: 'SELECT 1' } }] } },
        { type: 'close' }] }) });
    if (response.status === 401 || response.status === 403) return false;
    if (!response.ok || (await response.json()).results?.[0]?.type !== 'ok') throw new Error('store_unavailable');
    return true;
  }

  return Object.freeze({
    version: SCHEMA_VERSION,
    open,
    reason: () => refusal,
    // A command that needs a write stops here, before it changes anything at a provider.
    ready(provider) { if (drivers[provider].writes !== true) refuse(writesOff(provider)); },
    // last: the newest audit event too. It says if a paused store was retired by a move.
    async read(access, { last = false } = {}) {
      const { driver } = await open(access, { readOnly: true }), state = await stateOf(driver);
      return last && state.version ? { ...state, event: (await newestEvent(driver))?.event } : state;
    },
    async setup(access, { storeId, generation }) {
      writable(access);
      const { driver } = await open(access);
      await migrateStore(driver, schemaText());
      const store = managementStore(driver, { storeId, generation });
      if (!await store.writers.get()) await store.writers.initialize({ claimId: newClaimId(), actor: 'install' });
      const state = await stateOf(driver);
      if (!state.writer) {
        refuse(`The new store has no writer row: only a store of writer generation 1 gets one, and the record has ${generation}. ` +
          'A record keeps its generation when the delete of its database was not proven, or when an older package did it. Run "remove --delete-store", and then "install".');
      }
      return state;
    },
    async migrate(access) {
      writable(access);
      await migrateStore((await open(access)).driver, schemaText());
    },
    // count: the number of rows of a kept pair, to read the trail to the same row.
    async audit(access, record, { count } = {}) {
      return managementStore((await open(access, { readOnly: true })).driver, record).audit.verify({ count: count ?? null });
    },
    // The tenants of the store with their counts.
    async tenants(access, record) {
      return managementStore((await open(access, { readOnly: true })).driver, record).tenants.list();
    },
    accepts: takes,
    refuses: async (access, token) => !await takes(access, token),
  });
}
