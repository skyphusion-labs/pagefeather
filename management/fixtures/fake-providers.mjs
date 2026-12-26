// Test support, not shipped: fake Cloudflare and Bunny APIs behind one fetch function. Each database
// is a real SQLite database in memory, behind the D1 query API or the Bunny pipeline. The shapes are the
// assumptions of cloudflare.mjs, bunny.mjs and store-ops.mjs. A pass here says nothing about the real APIs.
import { Socket } from 'node:net';
import { createHash } from 'node:crypto';
import { NO_CACHE } from '../hosts/guard.mjs';
import { DatabaseSync } from 'node:sqlite';
import { ungatedBunnyDriver } from '../bunny-driver.mjs';
import { ungatedD1Driver } from '../d1-driver.mjs';
import { bunnyHost } from '../hosts/bunny.mjs';
import { cloudflareHost } from '../hosts/cloudflare.mjs';
import { serviceStore } from '../hosts/store.mjs';
import { hostedStore } from '../install/store-ops.mjs';
import { SCHEMA_VERSION } from '../schema.mjs';
import { sqliteDriver } from '../sqlite.mjs';
import * as storeDriver from '../store-driver.mjs';
import { gated } from '../store-driver.mjs';
import { bytesOf, databaseOf } from './sqlite-bytes.mjs';

// One statement, as both providers answer it: rows for a read, a count for a change.
function run(db, sql, args) {
  const prepared = db.prepare(sql);
  const names = prepared.columns().map(column => column.name);
  if (names.length) return { names, rows: prepared.all(...args), changes: 0 };
  return { names, rows: [], changes: Number(prepared.run(...args).changes) };
}

// The SQLite of D1 keeps the JSON type of a subquery, so its head of a store has the writer rows as a list.
// SQLite in Node gives them as a string. json() gives the D1 form here (management/race/store-drill.mjs).
const WRITERS = '(SELECT json_group_array(json_array(store_id, generation, phase)) FROM writer_authority)';
const asD1 = sql => sql.replaceAll(WRITERS, `json(${WRITERS})`);

function d1Query(db, body) {
  const written = () => Number(db.prepare('SELECT total_changes() AS n').get().n);
  const one = ({ sql: sent, params = [] }) => {
    const sql = asD1(sent);
    const before = written();
    const { rows, changes } = run(db, sql, params);
    const rows_written = written() - before;
    return { success: true, results: rows.map(row => ({ ...row })),
      meta: { changes, changed_db: rows_written > 0, rows_written } };
  };
  if (!body.batch) return [one(body)];
  db.exec('BEGIN');
  try { const replies = body.batch.map(one); db.exec('COMMIT'); return replies; }
  catch (error) { db.exec('ROLLBACK'); throw error; }
}

export function pipeline(db, body) {
  const results = [], errors = [];
  const holds = condition => !condition ? true : condition.type === 'ok' ? results[condition.step] !== null
    : condition.type === 'not' ? !holds(condition.cond) : condition.conds.every(holds);
  const value = arg => arg.type === 'null' ? null : arg.type === 'integer' ? Number(arg.value) : arg.value;
  const cell = v => v === null ? { type: 'null' } : typeof v === 'string' ? { type: 'text', value: v }
    : { type: 'integer', value: String(v) };
  for (const { condition, stmt } of body.requests[0].batch.steps) {
    let result = null, failed = null;
    if (holds(condition)) {
      try {
        const { names, rows, changes } = run(db, stmt.sql, (stmt.args ?? []).map(value));
        result = { cols: names.map(name => ({ name })), rows: rows.map(row => names.map(name => cell(row[name]))),
          affected_row_count: changes };
      } catch (error) { failed = { message: error.message }; }
    }
    results.push(result); errors.push(failed);
  }
  // The stream closes here, and a transaction that is still open ends with it.
  if (db.isTransaction) db.exec('ROLLBACK');
  return { baton: null, results: [{ type: 'ok', response: { type: 'batch',
    result: { step_results: results, step_errors: errors } } }, { type: 'ok', response: { type: 'close' } }] };
}

// A protected read of the running service, simulated: as hosts/store.mjs, it serves only the database
// of the version of its code (this package, or state.serves for an older one) whose writer is the configured store ID and generation, else 503. Then the bearer token is looked up
// in that database: 200 for a token that it holds, else 401.
function serviceAnswer(db, storeId, generation, authorization, version = SCHEMA_VERSION) {
  let writer = null;
  try { writer = db.prepare('SELECT store_id, generation, (SELECT max(version) FROM schema_version) AS version FROM writer_authority').get(); }
  catch { /* no such table: 503 */ }
  if (!writer || writer.version !== version || writer.store_id !== storeId || String(writer.generation) !== generation) return 503;
  const token = /^Bearer (.+)$/.exec(authorization ?? '')?.[1];
  if (!token) return 401;
  const digest = createHash('sha256').update(token).digest('hex');
  return db.prepare('SELECT 1 FROM tokens WHERE digest = ? AND revoked_at IS NULL').get(digest) ? 200 : 401;
}

// The reply of the running service: it leaves its host gate with "nosniff", and a refusal names a kind.
const fromTheService = status => new Response(JSON.stringify(status < 400 ? {}
  : { error: { kind: status === 401 ? 'unauthorized' : 'unavailable' } }),
{ status, headers: { 'x-content-type-options': 'nosniff' } });

// The regions that a live account accepted (#3870). Each other name is refused here.
const DATABASE_REGIONS = ['NY', 'DE'];
const STORAGE_REGIONS = ['us-east-1'];
// A live account took a token for about 60 seconds after its expires_at (measured 2026-12-22).
export const EXPIRY_GRACE_MS = 60000;
// A live revoke acted some seconds after its answer (#3870). Here the old token is taken for this many reads.
export const REVOKE_DELAY_READS = 3;

const reply = (status, body) => new Response(body === undefined ? null : JSON.stringify(body), { status });

// The Bunny driver with writes on, for a test that brings its own pipeline.
export const writingBunnyDriver = config => gated(ungatedBunnyDriver(config), true);

// The driver of the running service on a fake database: that of the local store, with the work limit
// of a hosted one.
function serviceDriver(db) {
  const base = sqliteDriver(db);
  // Where the store contract has a work limit, this is the limit of a hosted driver.
  return { work: storeDriver.WORK?.testChange, read: statement => base.read(statement), atomic: statements => base.atomic(statements) };
}

// app: the published service is the real host code over the fake database, so that the end-to-end run
// can go against it. Without it, the service is the few stub answers below.
export function fakeCloud({ app = false } = {}) {
  const state = {
    // now and expiry: a token with expires_at is refused from that time and the grace of the provider.
    now: () => Date.now(), expiry: new Map(),
    bookmarks: new Map(), databases: new Map(), scripts: new Map(), domains: new Map(), pullzones: new Map(),
    calls: [], generated: [], emptyLists: new Set(), tamper: null, afterRevoke: null, revokeStatus: 200, serviceDown: false, lose: new Set(), refuseWrite: new Set(),
  };
  let next = 100;
  const id = () => String(++next);
  const list = (kind, items) => state.emptyLists.has(kind) ? [] : items;
  const addDatabase = (key, name) => state.databases.set(key, { name, db: new DatabaseSync(':memory:'), tokens: new Set(), readOnly: new Set(), ending: null });
  // The host name of a Bunny database, as the provider writes it: with capitals.
  const hostOf = key => `${key.replace('_', '-').toUpperCase()}-Fake.lite.bunnydb.net`;
  const code = value => state.tamper ?? value;

  async function cloudflare(method, path, init) {
    const json = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    let match;
    if ((match = /^\/accounts\/[^/]+\/d1\/database(?:\/([^/?]+))?/.exec(path))) {
      const key = match[1];
      if (!key && method === 'POST') { const made = 'd1-' + id(); addDatabase(made, json.name); return reply(200, { result: { uuid: made } }); }
      if (!key) return reply(200, { result: list('database', [...state.databases].map(([uuid, item]) => ({ uuid, name: item.name }))) });
      if (!state.databases.has(key)) return reply(404);
      if (path.endsWith('/query')) {
        if (state.storeRefusal) return reply(state.storeRefusal.status, state.storeRefusal.body);
        try { return reply(200, { success: true, result: d1Query(state.databases.get(key).db, json) }); }
        catch (error) { return reply(400, { success: false, errors: [{ message: error.message }] }); }
      }
      // Time Travel: a bookmark names the whole database of that moment.
      if (path.includes('/time_travel/')) {
        if (state.noTimeTravel) return reply(400, { success: false, errors: [{ message: 'no time travel' }] });
        const item = state.databases.get(key);
        if (method === 'GET' && path.endsWith('/time_travel/bookmark')) {
          const made = 'bookmark-' + id();
          state.bookmarks.set(made, bytesOf(item.db));
          return reply(200, { success: true, result: { bookmark: made } });
        }
        const wanted = state.bookmarks.get(new URL('http://x' + path).searchParams.get('bookmark'));
        if (method !== 'POST' || !wanted) return reply(400);
        item.db.close();
        item.db = databaseOf(wanted);
        return reply(200, { success: true, result: { bookmark: 'bookmark-' + id() } });
      }
      if (method === 'DELETE') { state.databases.delete(key); return reply(200, {}); }
      return reply(200, { result: { uuid: key, name: state.databases.get(key).name } });
    }
    if (/\/workers\/subdomain$/.test(path)) return reply(200, { result: { subdomain: 'fake-team' } });
    if (path.startsWith('/zones?name=')) {
      const name = path.slice('/zones?name='.length);
      return reply(200, { result: name === 'example.com' ? [{ id: 'zone1', name }] : [] });
    }
    if ((match = /\/workers\/domains(?:\/([^/?]+))?$/.exec(path))) {
      const key = match[1];
      if (!key && method === 'PUT') { const made = 'dom' + id(); state.domains.set(made, json); return reply(200, { result: { id: made } }); }
      if (!key) return reply(200, { result: list('domain', [...state.domains].map(([domain, item]) => ({ id: domain, hostname: item.hostname }))) });
      if (!state.domains.has(key)) return reply(404);
      if (method === 'DELETE') { state.domains.delete(key); return reply(200, {}); }
      return reply(200, { result: { id: key, ...state.domains.get(key) } });
    }
    if ((match = /\/workers\/scripts(?:\/([^/?]+))?(\/.*)?$/.exec(path))) {
      const [, name, rest] = match;
      if (!name) return reply(200, { result: list('script', [...state.scripts.keys()].map(key => ({ id: key }))) });
      if (method === 'PUT' && !rest) {
        const metadata = JSON.parse(await init.body.get('metadata').text());
        const old = state.scripts.get(name);
        state.scripts.set(name, { bindings: metadata.bindings, code: await init.body.get('service.mjs').text(),
          compatibility: metadata.compatibility_date, versions: (old?.versions ?? 0) + 1,
          subdomain: old?.subdomain ?? { enabled: false, previews_enabled: true } });
        return reply(200, {});
      }
      const script = state.scripts.get(name);
      if (!script) return reply(404);
      if (method === 'DELETE') { state.scripts.delete(name); return reply(200, {}); }
      if (rest === '/settings' && method === 'PATCH') {
        // An "inherit" binding keeps the one of that name. A binding that is not named is removed.
        const sent = JSON.parse(await init.body.get('settings').text()).bindings;
        const kept = sent.map(item => item.type === 'inherit' ? script.bindings.find(old => old.name === item.name) : item);
        if (kept.includes(undefined)) return reply(400);
        script.bindings = kept;
        script.versions++;
        return reply(200, {});
      }
      if (rest === '/settings') {
        return reply(200, { result: { bindings: script.bindings, compatibility_date: script.compatibility,
          compatibility_flags: [] } });
      }
      // Each upload and each change of the settings makes a version, and the newest one serves all.
      if (rest === '/versions') {
        return reply(200, { result: { items: Array.from({ length: script.versions }, (_, at) =>
          ({ id: 'version-' + (at + 1), number: at + 1 })) } });
      }
      if (rest === '/deployments') {
        return reply(200, { result: { deployments: [{ versions: [{ version_id: 'version-' + script.versions,
          percentage: 100 }] }] } });
      }
      if (rest === '/subdomain') { if (method === 'POST') script.subdomain = json; return reply(200, { result: script.subdomain }); }
      if (rest === '/content/v2') {
        const form = new FormData();
        form.append('service.mjs', new Blob([code(script.code)]), 'service.mjs');
        return new Response(form);
      }
    }
    return reply(400);
  }

  function bunny(method, path, init) {
    const json = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    let match;
    if ((match = /^\/database\/v2\/databases(?:\/([^/?]+))?(\/auth\/[a-z]+)?(\?.*)?$/.exec(path))) {
      const [, key, action, query = ''] = match;
      // The provider refuses a list that names no page.
      if (!key && method === 'GET' && !/^\?page=\d+&per_page=\d+$/.test(query)) return reply(400);
      if (!key && method === 'POST') {
        // As strict as the real provider: at most 16 characters and a known region.
        if (json.name.length > 16) return reply(400, { detail: 'name: at most 16 characters' });
        if (!STORAGE_REGIONS.includes(json.storage_region)) {
          return reply(400, { detail: `storage region "${json.storage_region}" is not supported` });
        }
        if (![...json.primary_regions, ...json.replicas_regions].every(item => DATABASE_REGIONS.includes(item))) {
          return reply(400, { detail: 'region is not supported' });
        }
        const made = 'db_' + id();
        addDatabase(made, json.name);
        return reply(201, { db_id: made });
      }
      if (!key) return reply(200, { databases: list('database', [...state.databases].map(([db, item]) => ({ id: db, name: item.name }))) });
      const database = state.databases.get(key);
      if (!database) return reply(404);
      if (action === '/auth/generate') {
        const token = 'tok-' + id();
        database.tokens.add(token);
        state.generated.push({ token, ...json });
        if (json?.expires_at) state.expiry.set(token, Date.parse(json.expires_at));
        if (json?.authorization === 'read-only') database.readOnly.add(token);
        return reply(200, { token });
      }
      // The version 2 API has no auth/invalidate: it falls to the 404 below.
      if (action === '/auth/revoke') {
        if (init.body !== undefined) return reply(400);
        // 'ignored': the provider says yes and ends nothing. 'outage' and 'gone': the database stops
        // answering, with 503 or 404.
        if (state.afterRevoke !== 'ignored') database.ending = { tokens: new Set(database.tokens), reads: REVOKE_DELAY_READS };
        if (state.afterRevoke === 'outage') database.down = 503;
        if (state.afterRevoke === 'gone') database.down = 404;
        return reply(state.revokeStatus, state.revokeStatus === 204 ? undefined : {});
      }
      if (action) return reply(404);
      if (method === 'DELETE') { state.databases.delete(key); return reply(204); }
      return reply(200, { db: { name: database.name, url: `libsql://${hostOf(key)}/` } });
    }
    if ((match = /^\/compute\/script(?:\/(\d+))?(\/[a-z]+(?:\/[a-z0-9-]+)?)?(\?.*)?$/.exec(path))) {
      const [, key, rest] = match;
      if (!key && method === 'POST') {
        // A live account adds 5 characters to the name of the linked pull zone (#3870).
        const made = id(), zone = id(), zoneName = `${json.Name}-${'c6' + zone}`;
        state.pullzones.set(zone, { Name: zoneName, Hostnames: [{ Value: zoneName + '.b-cdn.net', IsSystemHostname: true, ForceSSL: true }],
          CacheControlMaxAgeOverride: 0, CacheControlPublicMaxAgeOverride: 0, EnableSmartCache: true, EdgeRules: [] });
        state.scripts.set(made, { Name: json.Name, linked: [{ Id: Number(zone), PullZoneName: zoneName }], variables: new Map(), secrets: new Map(), live: new Map(),
          liveVariables: new Map(), release: null, code: '', published: '' });
        return reply(201, { Id: Number(made), LinkedPullZones: [{ Id: Number(zone), PullZoneName: zoneName }] });
      }
      if (!key) return reply(200, { Items: list('script', [...state.scripts].map(([item, script]) => ({ Id: Number(item), Name: script.Name }))) });
      const script = state.scripts.get(key);
      if (!script) return reply(404);
      if (method === 'DELETE') { state.scripts.delete(key); return reply(204); }
      if (rest === '/variables') { script.variables.set(json.Name, json.DefaultValue); return reply(204); }
      if (rest === '/secrets') { script.secrets.set(json.Name, json.Secret); return reply(204); }
      if (rest === '/code' && method === 'POST') { script.code = json.Code; return reply(204); }
      // As measured: a publish, also one by the uuid of the active release, takes the draft. The running
      // service has the variables and secrets of its last publish.
      if (rest === '/publish' || script.release && rest === `/publish/${script.release}`) {
        script.published = script.code;
        script.live = new Map(script.secrets);
        script.liveVariables = new Map(script.variables);
        script.release = 'release-' + id();
        return reply(204);
      }
      // GET /code is the draft, and the active release is what was published.
      if (rest === '/code') return reply(200, { Code: code(script.code) });
      if (rest === '/releases/active') {
        return script.release ? reply(200, { Uuid: script.release, Code: code(script.published) }) : reply(404);
      }
      return reply(200, { Id: Number(key), Name: script.Name, LinkedPullZones: script.linked,
        DefaultHostname: script.Name + '.bunny.run',
        EdgeScriptVariables: [...script.variables].map(([Name, DefaultValue]) => ({ Name, DefaultValue })) });
    }
    if (path.startsWith('/pullzone/loadFreeCertificate')) return reply(200, {});
    if ((match = /^\/pullzone\/(\d+)\/edgerules\/(addOrUpdate|[a-z0-9-]+)$/.exec(path))) {
      const zone = state.pullzones.get(match[1]);
      if (!zone) return reply(404);
      if (method === 'DELETE') { zone.EdgeRules = zone.EdgeRules.filter(rule => rule.Guid !== match[2]); return reply(204); }
      // A send with no Guid makes a new rule. That a live account does so is not proven.
      const guid = json.Guid ?? 'rule-' + id();
      zone.EdgeRules = [...zone.EdgeRules.filter(rule => rule.Guid !== guid), { ...json, Guid: guid }];
      return reply(201, { Guid: guid });
    }
    if ((match = /^\/pullzone(?:\/(\d+))?(\/[A-Za-z]+)?(\?.*)?$/.exec(path))) {
      const [, key, action] = match;
      if (!key) return reply(200, { Items: list('pullzone', [...state.pullzones].map(([item, zone]) => ({ Id: Number(item), Name: zone.Name }))) });
      const zone = state.pullzones.get(key);
      if (!zone) return reply(404);
      if (method === 'DELETE') { state.pullzones.delete(key); return reply(204); }
      // As measured (#4730): a provider name is taken only for the zone that it belongs to.
      if (action === '/addHostname' && json.Hostname.endsWith('.b-cdn.net') && json.Hostname !== `${zone.Name}.b-cdn.net`) return reply(400);
      if (action === '/addHostname') { zone.Hostnames.push({ Value: json.Hostname, ForceSSL: false }); return reply(204); }
      if (action === '/setForceSSL') { zone.Hostnames.find(item => item.Value === json.Hostname).ForceSSL = json.ForceSSL; return reply(204); }
      if (method === 'POST') { Object.assign(zone, json); return reply(200, {}); }
      return reply(200, { Id: Number(key), ...zone });
    }
    return reply(400);
  }

  const hosts = new Map();
  const linked = hostname => {
    const zone = [...state.pullzones].find(([, item]) => item.Hostnames.some(name => name.Value === hostname));
    if (zone) {
      return { zone: zone[1], script: [...state.scripts.values()]
        .find(item => item.linked?.some(link => String(link.Id) === zone[0])) };
    }
    // The default name of an Edge Script leads to the script too.
    const script = [...state.scripts.values()].find(item => hostname === `${item.Name}.bunny.run`);
    return script && { zone: state.pullzones.get(String(script.linked[0]?.Id)), script };
  };
  const workerOf = hostname => [...state.scripts].find(([name, item]) => item.bindings && (
    item.subdomain.enabled && hostname === `${name}.fake-team.workers.dev` ||
    [...state.domains.values()].some(domain => domain.hostname === hostname && domain.service === name)))?.[1];

  // The answer of the published service, or null when no service has this host name.
  async function served(url, init) {
    const { hostname } = new URL(url);
    const request = () => new Request(url, { method: init.method, headers: init.headers, body: init.body });
    const worker = workerOf(hostname);
    if (worker) {
      const env = Object.fromEntries(worker.bindings.map(item => [item.name, item.text ?? item.id]));
      const found = state.databases.get(env.DB);
      if (!found || state.serviceDown) return reply(503);
      const key = JSON.stringify([env, worker.versions]);
      if (!hosts.has(key)) hosts.set(key, cloudflareHost({ createDriver: () => serviceDriver(found.db) }));
      return hosts.get(key).fetch(request(), env);
    }
    const { zone, script } = linked(hostname) ?? {};
    if (!script?.published) return null;
    const vars = Object.fromEntries([...script.liveVariables, ...script.live]);
    const address = vars.PF_MANAGEMENT_DB_URL;
    const found = [...state.databases].find(([key]) => address === `libsql://${hostOf(key)}/`)?.[1];
    const token = vars.PF_MANAGEMENT_DB_TOKEN;
    const reads = !state.serviceDown && found?.tokens.has(token) && !found.ending?.tokens.has(token);
    const key = JSON.stringify([vars, script.release, reads]);
    if (!hosts.has(key)) {
      hosts.set(key, bunnyHost({ origin: vars.PF_MANAGEMENT_ORIGIN, writes: vars.PF_MANAGEMENT_WRITES,
        environmentNames: Object.keys(vars), driver: reads ? serviceDriver(found.db) : undefined,
        createStore: serviceStore({ storeId: vars.PF_MANAGEMENT_STORE_ID, generation: vars.PF_MANAGEMENT_GENERATION }) }));
    }
    return visitor(zone, await hosts.get(key)(request()));
  }

  // The header that the visitor gets through a pull zone, as measured on a live zone (#3994).
  function visitor(zone, response) {
    const rule = zone.EdgeRules.find(item => item.Enabled && item.ActionType === 5 &&
      item.ActionParameter1?.toLowerCase() === 'cache-control' && item.Triggers?.[0]?.PatternMatches?.includes('*'));
    const age = zone.CacheControlPublicMaxAgeOverride >= 0
      ? zone.CacheControlPublicMaxAgeOverride : zone.CacheControlMaxAgeOverride;
    const value = !state.ignoreRules && rule ? rule.ActionParameter2
      : age >= 0 ? `public, max-age=${age}` : zone.EnableSmartCache ? 'no-cache' : null;
    if (value === null) return response;
    const headers = new Headers(response.headers);
    headers.set('cache-control', value);
    return new Response(response.body, { status: response.status, headers });
  }

  // A rule is "METHOD path-part". lose: the provider acts and the reply does not arrive.
  const matches = (rules, method, path) => [...rules].some(rule => {
    const [verb, part] = rule.split(' ');
    return verb === method && path.endsWith(part);
  });

  async function fetchImpl(url, init = {}) {
    const { hostname, pathname, search } = new URL(url);
    if (hostname.endsWith('.lite.bunnydb.net')) {
      const database = [...state.databases].find(([key]) => hostOf(key).toLowerCase() === hostname)?.[1];
      if (database?.down) return reply(database.down);
      const token = /^Bearer (.+)$/.exec(init.headers.authorization)?.[1];
      if (!database?.tokens.has(token) || state.expiry.get(token) + EXPIRY_GRACE_MS <= state.now()) return reply(401);
      // Ending tokens are taken for some reads of any of them, and then all of them are gone at once.
      const ending = database.ending;
      if (ending?.tokens.has(token) && ending.reads-- === 0) {
        for (const old of ending.tokens) database.tokens.delete(old);
        database.ending = null;
        return reply(401);
      }
      const body = JSON.parse(init.body);
      // The end-to-end run reads with one plain statement.
      if (body.requests[0].type === 'execute') return reply(200, { results: [{ type: 'ok' }] });
      const writes = body.requests[0].batch.steps.some(step => /^\s*(INSERT|UPDATE|DELETE|CREATE|DROP|ALTER)/i.test(step.stmt.sql));
      if (database.readOnly.has(token) && writes) return reply(403);
      if (state.storeRefusal) return reply(state.storeRefusal.status, state.storeRefusal.body);
      return reply(200, pipeline(database.db, body));
    }
    const method = init.method ?? 'GET';
    const path = pathname.replace(/^\/client\/v4/, '') + search;
    state.calls.push(`${method} ${path}`);
    if (hostname === 'api.cloudflare.com' || hostname === 'api.bunny.net') {
      if (matches(state.refuseWrite, method, path)) return reply(403, state.refusedBody);
      const response = await (hostname === 'api.bunny.net' ? bunny : cloudflare)(method, path, init);
      if (matches(state.lose, method, path)) throw new TypeError('connection reset');
      return response;
    }
    const front = [...state.pullzones.values()].find(item => item.Hostnames.some(name => name.Value === hostname));
    // Once a pull zone has the name, the zone answers for it.
    if (state.answering === hostname && !front) return reply(200, { version: '1', status: 'ok' });
    const real = app ? await served(url, init) : null;
    if (real) return real;
    if (front && pathname === '/api/v1/health') {
      state.calls.push(`service ${pathname}`);
      return visitor(front, new Response('{"version":"1","status":"ok"}',
        { headers: { 'content-type': 'application/json', 'cache-control': NO_CACHE,
          'x-content-type-options': 'nosniff' } }));
    }
    // The published Bunny service, for a protected route: 401 when its token reads the store, else 503.
    const authorization = init.headers?.authorization;
    const zone = [...state.pullzones].find(([, item]) => item.Hostnames.some(name => name.Value === hostname))?.[0];
    const script = zone && [...state.scripts.values()].find(item => item.linked.some(link => String(link.Id) === zone));
    // A write with no token: 401 with the switch on, and the answer of an unknown path without it.
    const write = method === 'POST' && pathname.endsWith('/operations') && !init.headers?.authorization;
    // A reply of the service leaves its host gate with "nosniff".
    const sent = (status, kind) => new Response(JSON.stringify({ error: { kind } }),
      { status, headers: { 'x-content-type-options': 'nosniff' } });
    const answer = on => on ? sent(401, 'unauthorized') : sent(404, 'not_found');
    const worker = [...state.scripts].find(([name, item]) => item.bindings && (
      item.subdomain.enabled && hostname === `${name}.fake-team.workers.dev` ||
      [...state.domains.values()].some(domain => domain.hostname === hostname && domain.service === name)))?.[1];
    if (write && worker) {
      state.calls.push(`service ${pathname}`);
      return answer(worker.bindings.some(binding => binding.name === 'PF_MANAGEMENT_WRITES' && binding.text === 'test-change'));
    }
    if (worker && method === 'GET' && pathname.startsWith('/api/v1/tenants/')) {
      state.calls.push(`service ${pathname}`);
      const vars = Object.fromEntries(worker.bindings.map(binding => [binding.name, binding.text ?? binding.id]));
      const found = state.databases.get(vars.DB);
      return fromTheService(!state.serviceDown && found
        ? serviceAnswer(found.db, vars.PF_MANAGEMENT_STORE_ID, vars.PF_MANAGEMENT_GENERATION, authorization, state.serves) : 503);
    }
    if (script?.published && pathname.startsWith('/api/v1/tenants/')) {
      state.calls.push(`service ${pathname}`);
      if (write) return answer(script.liveVariables.get('PF_MANAGEMENT_WRITES') === 'test-change');
      const url = script.live.get('PF_MANAGEMENT_DB_URL');
      const found = [...state.databases].find(([key]) => url === `libsql://${hostOf(key)}/`)?.[1];
      const token = script.live.get('PF_MANAGEMENT_DB_TOKEN');
      const reads = !state.serviceDown && found?.tokens.has(token) && !found.ending?.tokens.has(token);
      return fromTheService(reads ? serviceAnswer(found.db, script.liveVariables.get('PF_MANAGEMENT_STORE_ID'),
        script.liveVariables.get('PF_MANAGEMENT_GENERATION'), authorization, state.serves) : 503);
    }
    // A workers.dev name or a version URL that is off, of a Worker that exists. That a live account answers
    // with this page is not proven.
    if (app && [...state.scripts.keys()].some(name => hostname === `${name}.fake-team.workers.dev` ||
      hostname.endsWith(`-${name}.fake-team.workers.dev`))) {
      return new Response('<p>There is nothing here yet</p>', { status: 404, headers: { 'content-type': 'text/html' } });
    }
    throw new TypeError('name not found');
  }

  // A store on these databases, with the writes of both providers on. The real constants are off.
  // The one place outside the race test that uses the ungated drivers: it turns the writes on for a test.
  const drivers = writes => ({
    cloudflare: { open: binding => gated(ungatedD1Driver(binding), writes.cloudflare), writes: writes.cloudflare },
    bunny: { open: config => gated(ungatedBunnyDriver(config), writes.bunny), writes: writes.bunny },
  });
  const storeWith = (writes, through = fetchImpl) => hostedStore({ fetchImpl: through, sleep: async () => {}, drivers: drivers(writes) });
  return { state, fetchImpl, store: storeWith({ cloudflare: true, bunny: true }), storeWith };
}

// The reader of the service for a simulated fetch: each reply is on a connection of its own, as freshFetch
// gives it (#4045).
// A real socket that is never connected, and a port number of its own: the wait counts only sockets.
let fakePort = 0;
export const freshOf = fetchImpl => async (url, init) =>
  Object.assign(await fetchImpl(url, init), { connection: new Socket(), localPort: ++fakePort });
