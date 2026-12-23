// The provider calls of the live race run. Each provider has a fetcher argument,
// so the tests use a fake one. No key is ever printed.
import { createHash, randomBytes } from 'node:crypto';
import { errorType } from './noreply.mjs';
import { create, NotRun, PREFIX, Stop } from './record.mjs';
import { COMPATIBILITY_DATE, MAIN_MODULE, WORKER_LIFE, workerModules } from './modules.mjs';

const TIMEOUT = 30000;
const READY_TRIES = 30;
const READY_WAIT = 2000;
const READY_GOOD = 5;
const DAY = 86400000;
// The limit of rows written for each day and account on the free plan of D1. A day starts at 00:00 UTC.
export const D1_DAILY_ROWS = 100000;
// The reading of the rows written today can go down (#4293), so it is read more than once and the highest
// number counts. Readings one minute apart were different. A shorter wait than that is not measured.
const ROWS_READINGS = 3;
const ROWS_WAIT = 10000;
const ROWS_TODAY = `query ($accountTag: string!, $day: Date!) { viewer { accounts(filter: { accountTag: $accountTag }) {
  d1AnalyticsAdaptiveGroups(limit: 10000, filter: { date_geq: $day, date_leq: $day }) { sum { rowsWritten } } } } }`;
const pause = ms => new Promise(done => setTimeout(done, ms));
const suffix = () => randomBytes(2).toString('hex');

// Resolves to { status, body }. status 0 means that no reply arrived. lost gets
// the cause of each lost reply.
const caller = (fetcher, lost) => async (url, headers, method = 'GET', body) => {
  const form = body instanceof FormData;
  try {
    const response = await fetcher(url, { method, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT),
      headers: { ...headers, ...(body && !form ? { 'content-type': 'application/json' } : {}) },
      body: body === undefined ? undefined : form ? body : JSON.stringify(body) });
    const text = await response.text();
    let data = null;
    try { data = JSON.parse(text); } catch { /* The status is enough. */ }
    if (response.status >= 500) lost.push({ cause: 'HTTP ' + response.status, when: Date.now() });
    return { status: response.status, body: data };
  } catch (error) {
    lost.push({ cause: errorType(error), when: Date.now() });
    return { status: 0, body: null };
  }
};
// The record shows which key read a resource, and which secret worked at which
// address. It holds this digest for that.
const digestOf = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
// What became of the test secret after the teardown. 'refused' is 401 or 403
// only. 'address gone' is a 404. It shows that the secret has no use, not that
// the provider checked it. It counts only if the same address gave 200 for the
// same secret before, and one process proved the delete of the resource.
// 408, 429, a 5xx status or no reply shows nothing.
async function secretAfter({ secrets }, resource, address, secret, wait, attempt) {
  const gone = secrets.worked === digestOf(address, secret) && resource.provenInOneProcess === true;
  let status = 0;
  for (let i = 0; i < READY_TRIES; i++) {
    status = await attempt();
    if (status === 401 || status === 403) return { confirmed: true, outcome: 'refused', status };
    if (status === 404 && gone) return { confirmed: true, outcome: 'address gone', status };
    await wait(READY_WAIT);
  }
  return { confirmed: false, outcome: 'NOT confirmed', status };
}

// prefix: the start of each name that the run makes. worker false: the run uses the D1 API only, so it
// makes and counts no Worker.
export function cloudflare({ account, token, fetcher = fetch, wait = pause, expected = { d1: 0, worker: 0 }, prefix = PREFIX, worker: withWorker = true, now = Date.now }) {
  if (!/^[a-f0-9]{32}$/.test(account ?? '') || !token) throw new Stop('Set RACE_CF_ACCOUNT_ID and RACE_CF_API_TOKEN');
  const lost = [], call = caller(fetcher, lost);
  const base = 'https://api.cloudflare.com/client/v4/accounts/' + account;
  const api = (path, method, body) => call(base + path, { authorization: 'Bearer ' + token }, method, body);
  const listed = async path => {
    const { status, body } = await api(path);
    if (status !== 200 || !Array.isArray(body?.result)) throw new Stop('A Cloudflare list could not be read, status ' + status);
    return body.result;
  };
  const verify = () => api('/tokens/verify');
  const d1List = () => listed('/d1/database?per_page=1000');
  const workerList = () => listed('/workers/scripts');
  const workerPath = name => '/workers/scripts/' + encodeURIComponent(name);
  // All databases of the account count. The analytics can be late, so a run that just ended can be missing.
  const rowsReading = async () => {
    const { status, body } = await call('https://api.cloudflare.com/client/v4/graphql', { authorization: 'Bearer ' + token },
      'POST', { query: ROWS_TODAY, variables: { accountTag: account, day: new Date(now()).toISOString().slice(0, 10) } });
    const accounts = body?.data?.viewer?.accounts;
    const groups = accounts?.length === 1 ? accounts[0].d1AnalyticsAdaptiveGroups : undefined;
    const rows = Array.isArray(groups) ? groups.map(group => group?.sum?.rowsWritten) : null;
    if (status !== 200 || body?.errors?.length || !rows || !rows.every(n => Number.isInteger(n) && n >= 0)) {
      throw new NotRun('The rows written today could not be read, status ' + status + '. The token needs Account Analytics Read. Nothing was created');
    }
    return rows.reduce((sum, n) => sum + n, 0);
  };
  const rowsReadings = async () => {
    const found = [];
    while (found.length < ROWS_READINGS) {
      if (found.length) await wait(ROWS_WAIT);
      found.push(await rowsReading());
    }
    return found;
  };
  let record;
  const query = headers => call(record.data.secrets.url, { authorization: 'Bearer ' + record.data.secrets.key, ...headers }, 'POST', { op: 'info' });
  return {
    name: 'cloudflare-d1', lost, credential: digestOf('cloudflare', account, token),
    plan: () => { const end = suffix(); // The name of a Worker is its id, so a lost create reply can be looked up.
      const worker = prefix + 'w-' + end;
      return [{ type: 'd1', name: prefix + end }, ...(withWorker ? [{ type: 'worker', name: worker, id: worker }] : [])]; },
    use(value) { record = value; },
    // rows: the largest number of rows that the run writes.
    async preflight({ rows }) {
      const { status, body } = await verify();
      if (status !== 200 || body?.result?.status !== 'active') throw new Stop('The Cloudflare token is not an active token of this account, status ' + status);
      const end = Date.parse(body.result.expires_on ?? '');
      if (!(end - Date.now() <= DAY)) throw new Stop('The Cloudflare token must end within 24 hours');
      const [databases, workers] = [await d1List(), withWorker ? await workerList() : []];
      if (databases.length !== expected.d1 || (withWorker && workers.length !== expected.worker)) {
        throw new Stop(withWorker ? `The account has ${databases.length} D1 databases and ${workers.length} Workers. The run expected ${expected.d1} and ${expected.worker}`
          : `The account has ${databases.length} D1 databases. The run expected ${expected.d1}`);
      }
      if (withWorker) {
        const sub = await api('/workers/subdomain');
        if (!/^[a-z0-9-]+$/.test(sub.body?.result?.subdomain ?? '')) throw new Stop('This account has no workers.dev name. Make one in the dashboard first');
      }
      const readings = await rowsReadings(), used = Math.max(...readings);
      if (used + rows > D1_DAILY_ROWS) {
        throw new NotRun(`The account wrote ${used} D1 rows today, and this run can write ${rows}. The limit is ${D1_DAILY_ROWS}. Nothing was created. Readings: ${readings.join(', ')}`);
      }
      // The result file keeps each reading, because the number is not exact.
      return { rowsWrittenToday: used, rowsWrittenTodayReadings: readings };
    },
    async up() {
      const [d1, worker] = record.data.resources;
      // The upload would replace a Worker that has this name, so the name must be free.
      if (worker) {
        const { status: found } = await api(workerPath(worker.name) + '/settings');
        if (found !== 404) throw new Stop('The name of the test Worker is not shown to be free, status ' + found + '. Nothing was created');
      }
      await create(record, d1, async () => {
        const { status, body } = await api('/d1/database', 'POST', { name: d1.name, primary_location_hint: 'weur' });
        return { status, id: body?.result?.uuid };
      });
      if (!worker) return { target: { kind: 'd1', databaseId: d1.id }, regions: null };
      record.data.secrets.key = randomBytes(32).toString('hex');
      record.save();
      const form = new FormData();
      form.append('metadata', new Blob([JSON.stringify({ main_module: MAIN_MODULE, compatibility_date: COMPATIBILITY_DATE,
        bindings: [{ type: 'd1', name: 'DB', id: d1.id }, { type: 'secret_text', name: 'RACE_KEY', text: record.data.secrets.key },
          { type: 'plain_text', name: 'RACE_END', text: String(Date.now() + WORKER_LIFE) }] })], { type: 'application/json' }));
      for (const [name, source] of Object.entries(workerModules())) {
        form.append(name, new Blob([source], { type: 'application/javascript+module' }), name);
      }
      await create(record, worker, async () => {
        const { status } = await api(workerPath(worker.name), 'PUT', form);
        return { status, id: worker.name };
      });
      const { body } = await api('/workers/subdomain');
      if (!body?.result?.subdomain) throw new Stop('The workers.dev name could not be read');
      record.data.secrets.url = `https://${worker.name}.${body.result.subdomain}.workers.dev/`;
      record.save();
      const on = await api(workerPath(worker.name) + '/subdomain', 'POST', { enabled: true, previews_enabled: false });
      if (on.status !== 200) throw new Stop('The address of the test Worker could not be turned on, status ' + on.status);
      const target = { kind: 'worker', url: record.data.secrets.url, key: record.data.secrets.key };
      // A new address can give good replies and then a 404, because not every part of the
      // network knows it yet. Ask for good replies in sequence, with a wait between them.
      // The header asks for a new connection each time, but on HTTP/2 fetch can keep the old one.
      // A bad reply starts the count again.
      let good = 0, info;
      for (let i = 0; i < READY_TRIES && good < READY_GOOD; i++) {
        if (i) await wait(READY_WAIT);
        const reply = await query({ connection: 'close' });
        good = reply.status === 200 && reply.body?.ok ? good + 1 : 0;
        if (good) info = reply.body.value;
      }
      if (good < READY_GOOD) throw new Stop('The test Worker gave no good reply');
      record.data.secrets.worked = digestOf(record.data.secrets.url, record.data.secrets.key);
      record.save();
      return { target, regions: { worker: info.colo, database: info.database } };
    },
    async read(resource) {
      if (resource.type === 'd1') {
        const { status, body } = await api('/d1/database/' + encodeURIComponent(resource.id));
        return { status, owned: body?.result?.name === resource.name && body.result.uuid === resource.id };
      }
      // The Worker is ours if it has the binding to the recorded database.
      const { status, body } = await api(workerPath(resource.id) + '/settings');
      const d1 = record.data.resources[0];
      return { status, owned: resource.id === resource.name && !!d1.id &&
        (body?.result?.bindings ?? []).some(b => b.type === 'd1' && (b.id ?? b.database_id) === d1.id) };
    },
    remove: async resource => (await api(resource.type === 'd1' ? '/d1/database/' + encodeURIComponent(resource.id) : workerPath(resource.id), 'DELETE')).status,
    control: async () => (await verify()).status,
    async lists() {
      try { return { d1: (await d1List()).map(row => row.uuid), worker: withWorker ? (await workerList()).map(row => row.id) : [] }; }
      catch { return {}; }
    },
    // The key of the test Worker must be of no use after the teardown.
    witness: async () => { const { secrets, resources } = record.data;
      return secrets.url ? secretAfter(record.data, resources[1], secrets.url, secrets.key, wait, async () => (await query()).status)
        : { confirmed: true, outcome: secrets.key ? 'the secret had no address' : 'no secret was recorded' }; },
  };
}

// Only what the provider said. A field that it did not show is null.
const regionsOf = value => Array.isArray(value) ? value.filter(id => /^[A-Za-z0-9-]{1,20}$/.test(id)) : null;

// The v2 calls are the ones that work with an account key. The region lookup
// (/v1/config) refuses that key, so the regions are constants.
export function bunny({ key, fetcher = fetch, wait = pause, prefix = PREFIX }) {
  if (!key) throw new Stop('Set RACE_BUNNY_API_KEY');
  const lost = [], call = caller(fetcher, lost);
  const base = 'https://api.bunny.net/database/v2/databases';
  const api = (path, method, body) => call(base + path, { AccessKey: key }, method, body);
  const one = id => '/' + encodeURIComponent(id);
  // The provider refuses a list call that has no page.
  const list = () => api('?page=1&per_page=100');
  const wanted = { storage_region: 'us-east-1', primary_regions: ['NY'], replicas_regions: ['DE'] };
  let record;
  const query = () => call(record.data.secrets.endpoint, { authorization: 'Bearer ' + record.data.secrets.token }, 'POST',
    { baton: null, requests: [{ type: 'execute', stmt: { sql: 'SELECT 1' } }, { type: 'close' }] });
  return {
    name: 'bunny-database', lost, credential: digestOf('bunny', key),
    // The provider takes at most 16 characters.
    plan: () => [{ type: 'database', name: prefix + suffix() }],
    use(value) { record = value; },
    async up() {
      const [database] = record.data.resources;
      await create(record, database, async () => {
        const { status, body } = await api('', 'POST', { name: database.name, ...wanted });
        return { status, id: body?.db_id };
      });
      const { status, body } = await api(one(database.id));
      if (status !== 200 || body?.db?.name !== database.name) throw new Stop('The new database could not be read, status ' + status);
      // The address is libsql://<ID with capitals>-<name>.lite.bunnydb.net/. URL
      // makes a host lower case only for web addresses. A host name has no case.
      const url = new URL(body.db.url), host = url.hostname.toLowerCase();
      if (!/^[a-z0-9-]+\.lite\.bunnydb\.net$/.test(host) || url.username || url.password) throw new Stop('The address of the new database has another form');
      record.data.secrets.endpoint = 'https://' + host + '/v2/pipeline';
      const end = Date.now() + 3600000;
      const made = await api(one(database.id) + '/auth/generate', 'PUT', { authorization: 'full-access', expires_at: new Date(end).toISOString() });
      if (made.status !== 200 || !made.body?.token) throw new Stop('No database token was made, status ' + made.status);
      record.data.secrets.token = made.body.token;
      record.save();
      const regions = { requested: { storage: wanted.storage_region, primary: wanted.primary_regions, replicas: wanted.replicas_regions },
        shown: { storage: regionsOf([body.db.storage_region])?.[0] ?? null, primary: regionsOf(body.db.primary_regions), replicas: regionsOf(body.db.replicas_regions) } };
      // The provider can cut the part of a second.
      const tokenEndShown = Math.abs(Date.parse(made.body.expires_at ?? '') - end) <= 60000;
      for (let i = 0; i < READY_TRIES; i++) {
        const reply = await query();
        if (reply.status === 200 && reply.body?.results?.[0]?.type === 'ok') {
          record.data.secrets.worked = digestOf(record.data.secrets.endpoint, record.data.secrets.token);
          record.save();
          return { target: { kind: 'bunny', databaseId: database.id, endpoint: record.data.secrets.endpoint, token: record.data.secrets.token },
            regions, tokenEndShown };
        }
        await wait(READY_WAIT);
      }
      throw new Stop('The new database gave no good reply');
    },
    async read(resource) {
      const { status, body } = await api(one(resource.id));
      return { status, owned: body?.db?.name === resource.name && body.db.id === resource.id };
    },
    remove: async resource => (await api(one(resource.id), 'DELETE')).status,
    // The status shows that the key still works. The items show nothing.
    control: async () => (await list()).status,
    async lists() {
      const rows = (await list()).body?.databases;
      return { database: Array.isArray(rows) ? rows.map(row => row.id) : [] };
    },
    witness: async () => { const { secrets, resources } = record.data;
      return secrets.token ? secretAfter(record.data, resources[0], secrets.endpoint, secrets.token, wait, async () => (await query()).status)
        : { confirmed: true, outcome: 'no secret was recorded' }; },
  };
}
