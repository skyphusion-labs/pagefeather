// Preflight of `cli.mjs add` (pagefeather#1777). Before the first thing is made, work out what the cli can work out
// and refuse what it cannot, with EVERY problem in one message (a run that stops at the first one costs one round trip
// per setting). Today's order of failure was: account id, KV id and bundle dir (all before anything was made), then
// the zone's DNS permission AFTER a bucket and a script were made (#1776). This closes that last gap.
//
// What it does, all reads, no write:
//   1. the Cloudflare account: CLOUDFLARE_ACCOUNT_ID, else the one account the token sees (deriveAccount, as `site add`
//      does since #1745). More than one account stops and lists them.
//   2. WFP_KV_ID: the env value, else the KV namespace titled `wp-wfp-sites` (the title deploy/wfp/terraform/shared makes).
//   3. the dispatch namespace (WFP_NAMESPACE, default wp-wfp) exists: a definite 404 is a refusal.
//   4. the bundle dir (BDOSQL_BUNDLE_DIR for wp, A_BUNDLE_DIR for a) is a directory holding the main module. For a, the
//      remote packs next to it (A_PACKS_DIR, default <A_BUNDLE_DIR>/../release) are whole, or the bundle has none (#1813).
//   5. the SaaS zone: WFP_SAAS_ZONE_ID is set and the token can READ its DNS records; the site host name is inside the zone
//      (WP_HOSTNAME must end with the zone name; unset derives <name>.<zone name>, #1781).
// LIMIT, stated: step 5 proves the token reaches the zone and can read DNS records. Cloudflare has no read-only way to
// prove DNS WRITE, so a token with DNS Read only passes here and fails at the record write. The token with "Zone, DNS,
// Edit" on the zone (docs/guide/start-here-mysql.md, step 1) passes both.
//
// Nothing here reads or returns a secret. The token goes to cfFetch only; an error is reduced to a code.
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { cfFetch, cfTokenShapeOk, safeErrCode, BAD_TOKEN_SHAPE } from './cf.mjs';
import { deriveAccount } from '../onboard/derive.mjs';
import { packProblems, wpPackProblems } from './local-packs.mjs';
import { SITE_NAME_RE } from './shared.mjs';

// A host name is an FQDN: labels of letters, digits and hyphens, a letter-only TLD, no trailing dot (also used by cli.mjs).
export const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i;
export const KV_MAP_TITLE = 'wp-wfp-sites';
const ACCT_RE = /^[0-9a-f]{32}$/;
const ZONE_RE = /^[0-9a-f]{32}$/;

const why = (r) => (r.errors && r.errors.length ? r.errors.map((e) => `${e.code} ${e.message}`).join('; ') : `HTTP ${r.status}`);
async function call(token, method, path, fetchImpl) {
  try { return await cfFetch(token, method, path, { fetchImpl }); }
  catch (e) { return { ok: false, status: 0, errors: [{ code: 0, message: `the request failed (${safeErrCode(e)})` }], result: null, json: null }; }
}

// The account id alone (all commands need it). Returns { value } or { stop }.
export async function resolveAccount(env, { fetchImpl } = {}) {
  if (!env.CLOUDFLARE_API_TOKEN) return { stop: 'set CLOUDFLARE_API_TOKEN' };
  if (!cfTokenShapeOk(env.CLOUDFLARE_API_TOKEN)) return { stop: BAD_TOKEN_SHAPE };
  if (env.CLOUDFLARE_ACCOUNT_ID) {
    return ACCT_RE.test(env.CLOUDFLARE_ACCOUNT_ID) ? { value: env.CLOUDFLARE_ACCOUNT_ID }
      : { stop: 'CLOUDFLARE_ACCOUNT_ID is not a 32 character account id' };
  }
  const d = await deriveAccount({ token: env.CLOUDFLARE_API_TOKEN, fetchImpl });
  return d.value ? { value: d.value, derived: true } : d;
}

// The site hostname on the SaaS path must be inside the SaaS zone (the hostname must be inside the SaaS zone;
// pagefeather#1781). A host outside the zone sends the site token and the admin password to a host that is not ours.
// zoneName is the name the Cloudflare API gives the zone. Pure, so it is unit-tested without IO.
export function hostInZone(host, zoneName) {
  if (typeof host !== 'string' || typeof zoneName !== 'string' || !host || !zoneName) return false;
  const h = host.toLowerCase(), z = zoneName.toLowerCase();
  return h.endsWith(`.${z}`); // the apex has no leading dot, so it is not a site host
}

// Reads the zone's name (a read, no write). Returns { name } or { stop }.
async function zoneNameOf(ctx, zoneId) {
  const z = await call(ctx.token, 'GET', `/zones/${encodeURIComponent(zoneId)}`, ctx.fetchImpl);
  const name = z.ok && z.result && typeof z.result === 'object' ? z.result.name : undefined;
  if (typeof name !== 'string' || !name) return { failed: true, stop: `the name of zone ${zoneId} could not be read (${why(z)}), so the site host name cannot be checked against it` };
  return { name };
}

// The ONE place the SaaS-path site host name is decided, before any write or any request to a site (add, remove, update,
// hostname add|status). WP_HOSTNAME must end with `.` plus the zone name; an unset WP_HOSTNAME derives <name>.<zone name>
// and prints it. There is no workers.dev default here. Returns { host, derived, zoneName } or { stop }.
export async function bindSaasHost(ctx, name, env) {
  const zoneId = env.WFP_SAAS_ZONE_ID;
  if (!zoneId || !/^[A-Za-z0-9_-]{1,64}$/.test(zoneId)) return { stop: 'WFP_SAAS_ZONE_ID is not a zone id' };
  if (typeof name !== 'string' || !SITE_NAME_RE.test(name)) return { stop: 'the site name is not valid (lower case, digits, hyphens)' };
  const z = await zoneNameOf(ctx, zoneId);
  if (z.stop) return z;
  // The zone's name and the host are each a plain FQDN before the suffix test: no slash, hash, leading dot or trailing dot can ride in.
  if (!DOMAIN_RE.test(z.name)) return { stop: `the name of zone ${zoneId} is not a plain host name, so the site host name cannot be checked against it` };
  const derived = !env.WP_HOSTNAME;
  const host = derived ? `${name}.${z.name}` : env.WP_HOSTNAME;
  if (typeof host !== 'string' || !DOMAIN_RE.test(host)) return { stop: `the site host name ${JSON.stringify(String(host).slice(0, 80))} (WP_HOSTNAME) is not a valid FQDN (no slash, hash, leading or trailing dot)` };
  if (!hostInZone(host, z.name)) return { stop: `the site host name ${JSON.stringify(String(host).slice(0, 80))} (WP_HOSTNAME) is not inside the SaaS zone ${z.name}. The site host must be ${name}.${z.name} (a name under .${z.name}). A customer's own domain, an apex domain included, is not the site host: attach it with: site hostname add ${name} --domain <the customer domain>. Unset WP_HOSTNAME to use ${name}.${z.name}` };
  return { host, derived, zoneName: z.name };
}

export async function findKvMapId(ctx) {
  for (let page = 1; page <= 10; page++) {
    const r = await call(ctx.token, 'GET', `/accounts/${ctx.acct}/storage/kv/namespaces?per_page=100&page=${page}`, ctx.fetchImpl);
    if (!r.ok || !Array.isArray(r.result)) return { failed: true, stop: `the KV namespaces could not be listed (${why(r)})` };
    const hit = r.result.find((n) => n && n.title === KV_MAP_TITLE && typeof n.id === 'string');
    if (hit) return { value: hit.id };
    if (r.result.length < 100) break;
  }
  return { none: true };
}

// Use the configured map or find the default map by title. This only reads KV.
export async function resolveSiteMap(ctx, env, { log = console.error } = {}) {
  if (env.WFP_KV_ID) {
    if (!ACCT_RE.test(env.WFP_KV_ID)) return { stop: 'WFP_KV_ID is not a 32 character KV namespace id' };
    return { value: env.WFP_KV_ID };
  }
  const map = await findKvMapId(ctx);
  if (map.value) {
    log(`derived: WFP_KV_ID=${map.value} (the KV namespace titled ${KV_MAP_TITLE})`);
    return { value: map.value };
  }
  if (map.stop) return { ...(map.failed ? { failed: true } : {}), stop: `WFP_KV_ID is not set and ${map.stop}; set WFP_KV_ID (the ${KV_MAP_TITLE} map id)` };
  return { stop: `WFP_KV_ID is not set and this account has no KV namespace titled ${KV_MAP_TITLE}; the shared pieces are not made (deploy/wfp/up.sh) or this is the wrong account. Set WFP_KV_ID to the map id` };
}

// ctx: { acct, token, fetchImpl? }. parsed: the parsed `add`. env: process.env. log: derived values go here (stderr).
// Returns { env } (a copy with WFP_KV_ID filled in) or throws one Error that lists every problem. Nothing is written.
// bundle: the verified release bundle of bundle-fetch.mjs (pagefeather#2004) when A_BUNDLE_DIR is unset; step 4 is then already done.
export async function preflightAdd(ctx, parsed, env, { log = (m) => console.error(m), bundle } = {}) {
  const problems = [];
  const out = { ...env };

  // 2. the site map id
  const map = await resolveSiteMap(ctx, env, { log });
  if (map.stop) problems.push(map.stop);
  else out.WFP_KV_ID = map.value;

  // 3. the dispatch namespace
  const ns = env.WFP_NAMESPACE || 'wp-wfp';
  const n = await call(ctx.token, 'GET', `/accounts/${ctx.acct}/workers/dispatch/namespaces/${encodeURIComponent(ns)}`, ctx.fetchImpl);
  if (n.status === 404) problems.push(`the dispatch namespace ${ns} does not exist in this account (WFP_NAMESPACE, default wp-wfp); deploy/wfp/up.sh makes it`);
  else if (!n.ok) log(`preflight: the dispatch namespace ${ns} could not be checked (${why(n)}); continuing`);

  // 4. the bundle
  const kindA = parsed.kind === 'a';
  const dirVar = kindA ? 'A_BUNDLE_DIR' : 'BDOSQL_BUNDLE_DIR';
  const dir = env[dirVar];
  const main = kindA ? (env.A_MAIN || 'index-a-lean.js') : (env.WP_MAIN || 'index.js');
  if (kindA && !dir && bundle) {
    // fetched and verified before any call: the modules, the main module and the packs are in memory
  } else if (!dir) {
    problems.push(`${dirVar} is not set: it is the folder of the built ${kindA ? 'approach A' : 'b-dosql'} bundle's modules (docs/guide/onboarding.md, "With a SaaS zone")`);
  } else {
    let names = null;
    try { if ((await stat(dir)).isDirectory()) names = await readdir(dir); } catch { /* names stays null */ }
    if (!names) problems.push(`${dirVar}=${dir} is not a folder`);
    else if (!names.includes(main)) problems.push(`${dirVar}=${dir} has no ${main} (the bundle's main module); point it at the bundle's modules folder`);
    // #1813: the remote packs (the /_pf/ assets) of an approach A bundle: found, whole, and matching the index. A remote-packs
    // build has empty pack zips, so a modules folder with no index beside it would deploy a site that answers 503.
    else problems.push(...await (kindA ? packProblems(env) : wpPackProblems(dir))); // wp: pagefeather#1805
  }

  // 5. the zone
  if (!env.WFP_SAAS_ZONE_ID) problems.push('WFP_SAAS_ZONE_ID is not set (the SaaS zone id)');
  else if (!ZONE_RE.test(env.WFP_SAAS_ZONE_ID)) problems.push('WFP_SAAS_ZONE_ID is not a 32 character zone id');
  else {
    const z = await call(ctx.token, 'GET', `/zones/${env.WFP_SAAS_ZONE_ID}/dns_records?per_page=1`, ctx.fetchImpl);
    if (!z.ok) problems.push(`the token cannot read the DNS records of zone ${env.WFP_SAAS_ZONE_ID} (${why(z)}). The site's routing record is written there, so the token needs Zone, DNS, Edit on that zone (docs/guide/start-here-mysql.md, step 1)`);
    // pagefeather#1781: the site host name is inside this zone, or nothing is made. An unset WP_HOSTNAME derives <name>.<zone name>.
    const b = await bindSaasHost(ctx, parsed.name, env);
    if (b.stop) problems.push(b.stop);
    else { out.WP_HOSTNAME = b.host; if (b.derived) log(`derived: WP_HOSTNAME=${b.host} (<name>.<the SaaS zone name>)`); }
  }

  if (problems.length) {
    throw new Error(`site add: preflight failed, nothing was made:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
  }
  return { env: out };
}
