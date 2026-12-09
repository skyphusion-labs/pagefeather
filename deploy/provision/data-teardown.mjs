// pagefeather#2053: `site remove <name> --delete-data` in the npm CLI also deletes the Hyperdrive config and the PlanetScale
// database that `onboard planetscale` made for the site. This module is the CLI's own; the shared removal (provision.mjs
// removeNamespaceSite, which the demo reaper and the one-click undo also use) never calls it.
//
// The rule is the repo path's (deploy/wfp/ps-db.sh, #1749): delete only what this site is PROVEN to own, and prove it BEFORE the
// first delete of the whole remove. Every proof below fails closed: a refusal changes nothing. The proofs:
//   1. The site code's own bindings name exactly one Hyperdrive config (32 hex). The id is never taken from a flag or a guess.
//   2. The config's name is exactly the site name (onboard makes it with --name, and the database has the same name).
//   3. The config is MySQL on a host ending .connect.psdb.cloud, on a database named exactly like the site, with a user.
//      A config that is not on PlanetScale is kept and reported: the CLI deletes only what onboarding made for PlanetScale.
//   4. No other Hyperdrive config of the account uses a PlanetScale host and that database, and no other site of the registry
//      binds this config. Anything unreadable is a refusal: shared use cannot be ruled out.
//   5. The database is read (positive control: HTTP 200) and the config's user is a LIVE password of its main branch whose NAME
//      is the onboard mark (PS_PASSWORD_NAME, default "hyperdrive"). A password list that does not show it is a refusal.
//   6. The operator confirms by name: DELETE_DATABASE=<the exact database name>, or the name typed on the terminal.
// Order after the proofs: the site code goes first (removeNamespaceSite), then the Hyperdrive config (read back 404), then the
// database (read back 404, after the 200 of the positive control). A step that cannot be read back gone is reported, never "done".
//
// PlanetScale is reached over its HTTP API with the global fetch (node: builtins only, no new dependency), with the service token
// the docs already use (PLANETSCALE_SERVICE_TOKEN_ID and PLANETSCALE_SERVICE_TOKEN) and the organization (PSCALE_ORG). The
// reads need read_database and read_branch, the delete needs delete_databases, all on the one database (database-level access).
// The token goes into one request header and nowhere else; no message here carries it.
// The DELETE call itself is NOT measured on a live account (no live account is touched by this change); the contract of the
// reads is the one the repo path measured with `pscale api` (ps-db.sh, pscale 0.360.0, 2026-12-08).
import { cfFetch, opError, safeErrCode } from './cf.mjs';
import { namespaceScriptBindings, scriptExists } from './ops.mjs';
import { listSites, readSite } from './registry.mjs';

export const PS_API = 'https://api.planetscale.com/v1';
export const PS_HOST_SUFFIX = '.connect.psdb.cloud';
export const PS_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const HD_ID_RE = /^[0-9a-f]{32}$/;
const MAX_OTHER = 300;

// A refusal: nothing was deleted. The message says why and the one flag that lets the site go without touching the data stores.
export class TeardownRefusal extends Error {}
const refuse = (name, why) => new TeardownRefusal(`site remove ${name}: REFUSED, ${why} Nothing was deleted. To remove the site and leave its Hyperdrive config and database alone, rerun with --delete-data --keep-database.`);

// ---- PlanetScale over HTTP ----------------------------------------------------------------------------------------------------
export function psCredentials(env) {
  const id = env.PLANETSCALE_SERVICE_TOKEN_ID, token = env.PLANETSCALE_SERVICE_TOKEN, org = env.PSCALE_ORG;
  const missing = [];
  if (!id) missing.push('PLANETSCALE_SERVICE_TOKEN_ID');
  if (!token) missing.push('PLANETSCALE_SERVICE_TOKEN');
  if (!org) missing.push('PSCALE_ORG');
  return { id, token, org, missing };
}
// One call. Returns { status, body } (body: the parsed JSON object or null). A network failure keeps only a safe code.
async function psCall(cred, fetchImpl, method, path) {
  let r;
  try {
    r = await fetchImpl(`${PS_API}/${path}`, { method, headers: { authorization: `${cred.id}:${cred.token}`, accept: 'application/json' }, redirect: 'manual' });
  } catch (e) { throw new Error(`PlanetScale request failed (${safeErrCode(e)})`); }
  let body = null;
  try { const t = await r.text(); body = t ? JSON.parse(t) : null; } catch { body = null; }
  return { status: r.status, body: body && typeof body === 'object' && !Array.isArray(body) ? body : null };
}
const dbPath = (org, db) => `organizations/${org}/databases/${db}`;

// Is the user a LIVE password of the database's main branch with this exact name? 'yes', 'no', or throws when the list cannot be read.
async function loginListed(cred, fetchImpl, db, user, pwName) {
  let pages = 1;
  for (let page = 1; page <= pages && page <= 50; page++) {
    const r = await psCall(cred, fetchImpl, 'GET', `${dbPath(cred.org, db)}/branches/main/passwords?page=${page}`);
    if (r.status !== 200 || !r.body || !Array.isArray(r.body.data)) throw new Error(`the password list of ${db} cannot be read (HTTP ${r.status}); the token needs read_branch on this database`);
    const tp = r.body.total_pages;
    pages = Number.isInteger(tp) && tp >= 1 ? tp : 1;
    if (r.body.data.some((x) => x && typeof x === 'object' && x.username === user && x.name === pwName && (x.deleted_at === null || x.deleted_at === undefined) && x.expired !== true)) return 'yes';
  }
  if (pages > 50) throw new Error(`the password list of ${db} has more than 50 pages`);
  return 'no';
}

// ---- the confirmation by name ---------------------------------------------------------------------------------------------------
// DELETE_DATABASE must equal the database name; else the name is typed on the terminal (never stdin). No terminal and no variable: false.
export async function confirmByName(env, org, db, { ttyPath = '/dev/tty', say = (m) => console.error(m) } = {}) {
  if (env.DELETE_DATABASE) return env.DELETE_DATABASE === db;
  const { createReadStream } = await import('node:fs');
  const { createInterface } = await import('node:readline');
  let rs;
  try { rs = createReadStream(ttyPath); await new Promise((res, rej) => { rs.once('open', res); rs.once('error', rej); }); } catch { return false; }
  say(`This will DELETE the PlanetScale database ${db} in organization ${org}, with all its data. It cannot be undone.`);
  say('Type the database name to delete it, anything else keeps it: ');
  const rl = createInterface({ input: rs });
  const ans = await new Promise((res) => { rl.once('line', res); rl.once('close', () => res('')); });
  rl.close(); rs.destroy();
  return ans === db;
}

// ---- the proofs, before anything is deleted ---------------------------------------------------------------------------------------
// Returns { hyperdrive: null | { id, name }, database: null | { org, name, action: 'delete' | 'keep', why? }, notes: [text] }.
// Throws a TeardownRefusal when ownership is not proven. ctx: the Cloudflare ctx. opts: { ns, kvId, hostname, name, confirm, psFetch }.
export async function planDataTeardown(ctx, env, { ns, kvId, hostname, name, confirm = confirmByName, psFetch = fetch }) {
  const script = `site-${name}`;
  const notes = [];
  const none = { hyperdrive: null, database: null, notes };
  let bindings;
  try { bindings = await namespaceScriptBindings(ctx, { ns, name: script }); }
  catch { throw refuse(name, `the bindings of ${script} cannot be read, so its Hyperdrive config and database cannot be proven to be this site's.`); }
  if (bindings === null) { notes.push(`no site code ${script} is there, so no Hyperdrive config or PlanetScale database can be tied to this site; if onboarding made them, delete them by hand`); return none; }
  const hds = bindings.filter((b) => b && b.type === 'hyperdrive');
  if (!hds.length) return none; // a b-dosql site: no database store outside the site code
  if (hds.length > 1) throw refuse(name, `${script} has ${hds.length} Hyperdrive bindings, so which one onboarding made cannot be told.`);
  const id = hds[0].id;
  if (typeof id !== 'string' || !HD_ID_RE.test(id)) throw refuse(name, `the Hyperdrive binding of ${script} has no 32 hex config id.`);

  // 1-3: the config, by id, then name, host and database.
  const g = await cfFetch(ctx.token, 'GET', `/accounts/${ctx.acct}/hyperdrive/configs/${id}`, { fetchImpl: ctx.fetchImpl });
  if (g.status === 404) { notes.push(`the Hyperdrive config ${id} is already gone; the PlanetScale database cannot be tied to the site without it, so it is kept`); return none; }
  if (!g.ok || !g.result || typeof g.result !== 'object') throw refuse(name, `the Hyperdrive config ${id} cannot be read (HTTP ${g.status}).`);
  const cfg = g.result, o = cfg.origin && typeof cfg.origin === 'object' ? cfg.origin : {};
  if (cfg.name !== name) throw refuse(name, `the Hyperdrive config ${id} is named ${JSON.stringify(String(cfg.name).slice(0, 60))}, not ${JSON.stringify(name)}; onboarding names the config after the site, so this one was not made for it.`);
  if (o.scheme !== 'mysql' || typeof o.host !== 'string' || typeof o.database !== 'string' || typeof o.user !== 'string' || !o.host || !o.database || !o.user) throw refuse(name, `the Hyperdrive config ${id} is not a MySQL config with a host, database and user.`);
  if (!o.host.endsWith(PS_HOST_SUFFIX)) {
    notes.push(`the Hyperdrive config ${id} is not on PlanetScale (host ${o.host}); it and its database are kept (this command deletes only what onboarding made for PlanetScale)`);
    return none;
  }
  if (o.database !== name) throw refuse(name, `the Hyperdrive config ${id} uses the database ${JSON.stringify(o.database)}, not ${JSON.stringify(name)}; onboarding gives the database the site name, so it was not made for this site.`);
  if (!PS_NAME_RE.test(name)) throw refuse(name, 'the database name is not a plain PlanetScale name.');

  // 4: nothing else uses the config or the database. Anything that cannot be read is a refusal.
  const list = await cfFetch(ctx.token, 'GET', `/accounts/${ctx.acct}/hyperdrive/configs`, { fetchImpl: ctx.fetchImpl });
  if (!list.ok || !Array.isArray(list.result)) throw refuse(name, 'the Hyperdrive config list cannot be read, so shared use of the database cannot be ruled out.');
  const ri = list.json && list.json.result_info;
  if (ri && Number.isInteger(ri.total_pages) && ri.total_pages > 1) throw refuse(name, 'the Hyperdrive config list has more than one page, so shared use of the database cannot be ruled out.');
  if (list.result.length > MAX_OTHER) throw refuse(name, `the account has more than ${MAX_OTHER} Hyperdrive configs, so shared use of the database cannot be ruled out.`);
  for (const c of list.result) {
    if (!c || typeof c.id !== 'string' || c.id === id) continue;
    let oo = c.origin;
    if (!oo || typeof oo !== 'object' || typeof oo.host !== 'string' || typeof oo.database !== 'string') {
      const one = await cfFetch(ctx.token, 'GET', `/accounts/${ctx.acct}/hyperdrive/configs/${encodeURIComponent(c.id)}`, { fetchImpl: ctx.fetchImpl });
      if (!one.ok || !one.result || !one.result.origin) throw refuse(name, `the Hyperdrive config ${c.id} cannot be read, so shared use of the database cannot be ruled out.`);
      oo = one.result.origin;
    }
    if (oo.database === name && typeof oo.host === 'string' && oo.host.endsWith(PS_HOST_SUFFIX)) throw refuse(name, `the database ${name} is also used by the Hyperdrive config ${c.id}.`);
  }
  const keys = await listSites(ctx, { kvId }).catch(() => null);
  if (!keys) throw refuse(name, 'the site map cannot be listed, so another site that binds this Hyperdrive config cannot be ruled out.');
  if (keys.length > MAX_OTHER) throw refuse(name, `the site map has more than ${MAX_OTHER} entries, so another site that binds this Hyperdrive config cannot be ruled out.`);
  for (const key of keys) {
    if (key === hostname) continue;
    let e;
    try { e = await readSite(ctx, { kvId, hostname: key }); } catch { throw refuse(name, `the site map entry ${key} cannot be read, so another site that binds this Hyperdrive config cannot be ruled out.`); }
    if (!e || typeof e.script !== 'string' || e.script === script) continue;
    let b;
    try { b = await namespaceScriptBindings(ctx, { ns, name: e.script }); } catch { throw refuse(name, `the bindings of ${e.script} cannot be read, so another site that binds this Hyperdrive config cannot be ruled out.`); }
    if (Array.isArray(b) && b.some((x) => x && x.type === 'hyperdrive' && x.id === id)) throw refuse(name, `the Hyperdrive config ${id} is also bound by ${e.script}.`);
  }
  const hyperdrive = { id, name };

  // 5-6: the PlanetScale database. Without the token, the organization or the confirmation it is KEPT, loudly (never silently skipped).
  const cred = psCredentials(env);
  if (cred.missing.length) {
    return { hyperdrive, database: { org: cred.org || null, name, action: 'keep', why: `${cred.missing.join(', ')} not set` }, notes };
  }
  if (!PS_NAME_RE.test(cred.org)) throw refuse(name, 'PSCALE_ORG is not a plain PlanetScale organization name.');
  const read = await psCall(cred, psFetch, 'GET', dbPath(cred.org, name));
  if (read.status !== 200 || !read.body) {
    throw refuse(name, `the PlanetScale database ${name} in ${cred.org} cannot be read (HTTP ${read.status}). A token with only delete_databases reads 404; it also needs read_database and read_branch on this database.`);
  }
  const pwName = env.PS_PASSWORD_NAME || 'hyperdrive';
  let listed;
  try { listed = await loginListed(cred, psFetch, name, o.user, pwName); } catch (e) { throw refuse(name, `${e.message}.`); }
  if (listed !== 'yes') throw refuse(name, `the Hyperdrive config login is not a live password named ${JSON.stringify(pwName)} of ${name} in ${cred.org}, so the database was not made by onboarding for this site.`);
  const yes = await confirm(env, cred.org, name);
  if (yes !== true) return { hyperdrive, database: { org: cred.org, name, action: 'keep', why: 'the name was not confirmed (set DELETE_DATABASE to the exact database name, or type it on a terminal)' }, notes };
  return { hyperdrive, database: { org: cred.org, name, action: 'delete' }, notes };
}

// The hand command for a kept or left database, and the check that it is gone.
export const dbHandCommand = (org, db) => `pscale database delete ${db} --org ${org || '<your organization>'} && pscale database show ${db} --org ${org || '<your organization>'} (the last must answer not found)`;
export const hdHandCommand = (id) => `deploy/wr hyperdrive delete ${id} (or DELETE /accounts/<account id>/hyperdrive/configs/${id}), then read it again: it must answer 404`;

// ---- the deletes, after the site code is gone ---------------------------------------------------------------------------------------
// Returns { done: [text], leftBehind: [{ part, what, why, command }] }. Never throws for a step that fails: it reports it.
export async function executeDataTeardown(ctx, env, plan, { ns, name, psFetch = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const done = [], leftBehind = [];
  const wait = Number(env.PS_GONE_POLL_S === undefined ? 5 : env.PS_GONE_POLL_S) * 1000;
  const tries = Number(env.PS_GONE_TRIES === undefined ? 12 : env.PS_GONE_TRIES);
  const hd = plan.hyperdrive, db = plan.database;
  const keepDb = (why) => leftBehind.push({ part: 'PlanetScale database', what: db.name, why: `KEPT and KEEPS BILLING: ${why}`, command: dbHandCommand(db.org, db.name) });
  if (!hd) return { done, leftBehind };
  // The order is the proof's: the site code first. Read it back strongly; a site code that is still there keeps its binding.
  let stillThere = true;
  try { stillThere = await scriptExists(ctx, { name: `site-${name}`, ns }); } catch { stillThere = true; }
  if (stillThere) {
    leftBehind.push({ part: 'Hyperdrive config', what: hd.id, why: `kept: the site code site-${name} is still there or could not be read, and it binds the config`, command: hdHandCommand(hd.id) });
    if (db) keepDb('the Hyperdrive config was not deleted, so the database was not touched');
    return { done, leftBehind };
  }
  // Hyperdrive: DELETE, then read it back 404.
  let hdGone = false;
  try {
    const d = await cfFetch(ctx.token, 'DELETE', `/accounts/${ctx.acct}/hyperdrive/configs/${hd.id}`, { fetchImpl: ctx.fetchImpl });
    if (!d.ok && d.status !== 404) throw opError('deleteHyperdriveConfig', hd.id, d);
    for (let i = 0; i < 6 && !hdGone; i++) {
      const g = await cfFetch(ctx.token, 'GET', `/accounts/${ctx.acct}/hyperdrive/configs/${hd.id}`, { fetchImpl: ctx.fetchImpl });
      if (g.status === 404) hdGone = true; else if (i < 5) await sleep(wait / 2);
    }
  } catch (e) { leftBehind.push({ part: 'Hyperdrive config', what: hd.id, why: `could not be deleted: ${String((e && e.message) || e).slice(0, 200)}`, command: hdHandCommand(hd.id) }); }
  if (hdGone) done.push(`Hyperdrive config ${hd.id} is gone (read back HTTP 404)`);
  else if (!leftBehind.some((x) => x.part === 'Hyperdrive config')) leftBehind.push({ part: 'Hyperdrive config', what: hd.id, why: 'could not be read back gone', command: hdHandCommand(hd.id) });
  if (!db) return { done, leftBehind };
  if (!hdGone) { keepDb('the Hyperdrive config is not gone, so the database was not touched'); return { done, leftBehind }; }
  if (db.action !== 'delete') { keepDb(db.why); return { done, leftBehind }; }
  // The database: positive control (200) just before, DELETE, then read back 404 (polled: the delete is asynchronous).
  const cred = psCredentials(env);
  try {
    const before = await psCall(cred, psFetch, 'GET', dbPath(db.org, db.name));
    if (before.status !== 200) { keepDb(`could not check it before the delete (HTTP ${before.status}); nothing was deleted`); return { done, leftBehind }; }
    const del = await psCall(cred, psFetch, 'DELETE', dbPath(db.org, db.name));
    if (del.status < 200 || del.status >= 300) { keepDb(`the delete answered HTTP ${del.status}`); return { done, leftBehind }; }
    for (let i = 0; ; i++) {
      const after = await psCall(cred, psFetch, 'GET', dbPath(db.org, db.name));
      if (after.status === 404) { done.push(`PlanetScale database ${db.name} (organization ${db.org}) is gone (read back HTTP 404 after HTTP 200 before)`); return { done, leftBehind }; }
      if (i + 1 >= tries) { keepDb(`it could not be read back gone (last HTTP ${after.status})`); return { done, leftBehind }; }
      await sleep(wait);
    }
  } catch (e) { keepDb(String((e && e.message) || e).slice(0, 200)); return { done, leftBehind }; }
}
