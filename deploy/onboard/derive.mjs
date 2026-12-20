// Derived inputs for `onboard planetscale` and the site door (psi1205, #1745): a value the tools can work out is
// not asked for. Each function returns { value } or { stop: <message> }; a "stop" is never a guess. An explicit
// environment variable or flag always wins over a derived value (the callers check that first).
//
// SECRETS: nothing here reads or returns a secret. The Cloudflare token goes to cfFetch only (a header); a request
// error is reduced to a safe code. The accounts and organizations printed are names and ids, not credentials.
import { cfFetch, cfTokenShapeOk, safeErrCode, BAD_TOKEN_SHAPE } from '../provision/cf.mjs';
import { providerFromHost, normalizeHost } from '../provision/provider-caps.mjs';

// PlanetScale region slug to a Cloudflare Worker placement (<cloud>:<region>), so the Worker runs next to the database.
// Read 2026-12-05 from https://planetscale.com/docs/vitess/regions ("Available regions", each slug with its cloud
// region). Vitess (MySQL) is on AWS and GCP only; the Azure regions there are Postgres and Neki, so they are not here.
// A slug not in this table is a STOP, not a guess: set PLACEMENT yourself. That each placement value is one
// Cloudflare accepts for Smart Placement is read from the cloud region names, NOT measured per region.
export const PS_REGION_PLACEMENT = Object.freeze({
  'us-east': 'aws:us-east-1',
  'aws-us-east-2': 'aws:us-east-2',
  'us-west': 'aws:us-west-2',
  'aws-ca-central-1': 'aws:ca-central-1',
  'aws-sa-east-1': 'aws:sa-east-1',
  'eu-west': 'aws:eu-west-1',
  'aws-eu-west-2': 'aws:eu-west-2',
  'eu-central': 'aws:eu-central-1',
  'ap-south': 'aws:ap-south-1',
  'ap-southeast': 'aws:ap-southeast-1',
  'aws-ap-southeast-2': 'aws:ap-southeast-2',
  'ap-northeast': 'aws:ap-northeast-1',
  'gcp-us-central1': 'gcp:us-central1',
  'gcp-us-east4': 'gcp:us-east4',
  'gcp-us-east1': 'gcp:us-east1',
  'gcp-northamerica-northeast1': 'gcp:northamerica-northeast1',
  'gcp-europe-west1': 'gcp:europe-west1',
  'gcp-europe-west4': 'gcp:europe-west4',
  'gcp-asia-northeast3': 'gcp:asia-northeast3',
});

// The same shape placement_check (deploy/render-conf.sh) accepts for a region, plus host and smart.
export const PLACEMENT_RE = /^(?:(?:aws|gcp|azure):[a-z0-9-]{2,40}|host|smart)$/;

export function derivePlacement(region) {
  const slug = String(region || '');
  const p = Object.prototype.hasOwnProperty.call(PS_REGION_PLACEMENT, slug) ? PS_REGION_PLACEMENT[slug] : undefined;
  if (!p) {
    return { stop: `PlanetScale region ${JSON.stringify(slug.slice(0, 60))} is not in the placement table (deploy/onboard/derive.mjs, read 2026-12-05): set PLACEMENT yourself (for example aws:us-east-1), so the Worker runs next to the database` };
  }
  return { value: p };
}

// #1766: the placement of a PlanetScale DIRECT host `<region>.connect.psdb.cloud`: the region label through the same table.
// Returns { value } for a host in the table; { stop } for a PlanetScale host whose region is not in it (the caller keeps
// its own "PLACEMENT is required" message, and may add this reason); {} when the host is not a PlanetScale direct host
// (nothing to derive, nothing to say). The anycast host `aws.connect.psdb.cloud` has no region in the table: a stop.
export function placementFromHost(host) {
  if (providerFromHost(host) !== 'planetscale') return {};
  const h = normalizeHost(host);
  const region = h.slice(0, h.length - '.connect.psdb.cloud'.length);
  if (region.includes('.')) return {};
  return derivePlacement(region);
}

// PlanetScale database names: the docs say lower case letters, digits and underscores
// (https://planetscale.com/docs/vitess/tutorials/planetscale-quick-start-guide, read 2026-12-05); a hyphen is also
// accepted here because a site name may hold one and the default is the site name. The vendor's own create is the
// last word: a name it refuses stops before anything is made. At most 63, no leading or trailing separator.
export const PS_DB_NAME_RE = /^[a-z0-9](?:[a-z0-9_-]{0,61}[a-z0-9])?$/;
export function checkDbName(name) {
  if (!PS_DB_NAME_RE.test(String(name || ''))) {
    return { stop: `PlanetScale database name ${JSON.stringify(String(name || '').slice(0, 70))}: lower case letters, digits, underscore and hyphen, 1 to 63, starting and ending with a letter or digit` };
  }
  return { value: name };
}

// The only variables a child gets. Version probes: PATH, HOME, LANG. `pscale org list` also reads its own login
// (HOME, XDG_CONFIG_HOME) and service token. (Defined here, re-exported by preflight.mjs, so there is no import cycle.)
const pick = (env, names) => Object.fromEntries(names.filter((k) => env[k] !== undefined).map((k) => [k, env[k]]));
export const probeEnv = (env) => pick(env, ['PATH', 'HOME', 'LANG']);
export const pscaleEnv = (env) => pick(env, ['PATH', 'HOME', 'LANG', 'XDG_CONFIG_HOME', 'PLANETSCALE_SERVICE_TOKEN_ID', 'PLANETSCALE_SERVICE_TOKEN']);
// #2233: the other children of onboard.mjs, each an allowlist. pscale gets the PlanetScale token and no Cloudflare token;
// the Azure site step gets the admin login and no Cloudflare token; the init step gets the plugin cache knobs and no credential; terraform
// (the Vultr box, whose providers are cloudflare and vultr) gets those two provider tokens and nothing else. The proxy
// and CA names are not secrets: a machine behind a proxy needs them to reach a registry or a cloud API.
const NET_ENV = ['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy', 'SSL_CERT_FILE', 'SSL_CERT_DIR'];
const BASE_ENV = ['PATH', 'HOME', 'LANG', 'TMPDIR'];
const TF_KNOBS = ['TF_PLUGIN_CACHE_DIR', 'TF_CLI_CONFIG_FILE', 'TF_REGISTRY_CLIENT_TIMEOUT', 'PF_TF_INIT_TRIES', 'PF_TF_INIT_DELAY_S', 'PF_TF_PLUGIN_CACHE'];
// The Azure per-site database step (deploy/azure-mysql/site_db.py): it gets the admin login (it is the only child that does)
// and the proxy and CA names. It gets no Cloudflare token and no other secret.
export const azDbEnv = (env) => pick(env, [...BASE_ENV, ...NET_ENV, 'AZ_MYSQL_HOST', 'AZ_MYSQL_ADMIN_USER', 'AZ_MYSQL_ADMIN_PASSWORD', 'AZ_MYSQL_SSL_CA', 'PF_MYSQL_BIN']);
export const tfInitEnv = (env) => pick(env, [...BASE_ENV, ...TF_KNOBS, ...NET_ENV]);
export const terraformEnv = (env) => pick(env, [...BASE_ENV, ...TF_KNOBS, ...NET_ENV, 'CLOUDFLARE_API_TOKEN', 'VULTR_API_KEY']);

const listText = (xs) => xs.join(', ');

// The Cloudflare account: exactly one visible to the token. fetchImpl is injected by tests.
export async function deriveAccount({ token, fetchImpl }) {
  if (!token) return { stop: 'CLOUDFLARE_API_TOKEN is not set, so the Cloudflare account cannot be derived' };
  if (!cfTokenShapeOk(token)) return { stop: BAD_TOKEN_SHAPE };
  let r;
  try { r = await cfFetch(token, 'GET', '/accounts?per_page=50', { fetchImpl }); }
  catch (e) { return { failed: true, stop: `the Cloudflare account could not be listed (the request failed, ${safeErrCode(e)}); set CLOUDFLARE_ACCOUNT_ID` }; }
  if (!r.ok || !Array.isArray(r.result)) {
    const why = r.errors && r.errors.length ? r.errors.map((e) => `${e.code} ${e.message}`).join('; ') : `HTTP ${r.status}`;
    return { failed: true, stop: `the Cloudflare account could not be listed (${why}); set CLOUDFLARE_ACCOUNT_ID` };
  }
  const accts = r.result.filter((a) => a && typeof a.id === 'string' && /^[0-9a-f]{32}$/.test(a.id));
  if (accts.length === 0) return { stop: 'the Cloudflare API token can see no account; set CLOUDFLARE_ACCOUNT_ID to the account to use' };
  // A longer list than one page is more than one account, even if this page holds one.
  const total = r.json && r.json.result_info && Number.isInteger(r.json.result_info.total_count) ? r.json.result_info.total_count : accts.length;
  if (accts.length > 1 || total > 1) {
    const names = accts.map((a) => `${a.id} (${String(a.name || '').replace(/[\r\n]+/g, ' ').slice(0, 60)})`);
    return { stop: `the Cloudflare API token can see ${total} accounts: ${listText(names)}${total > accts.length ? ', ...' : ''}; set CLOUDFLARE_ACCOUNT_ID to the one to use` };
  }
  return { value: accts[0].id, name: String(accts[0].name || '') };
}

// The organizations a `pscale org list --format json` reply names, or null when it is not a JSON list.
export function orgsFromJson(text) {
  try {
    const j = JSON.parse(text);
    if (Array.isArray(j)) return j.map((o) => o && (o.name || o.slug)).filter((n) => typeof n === 'string' && n);
  } catch { /* null below */ }
  return null;
}
// Exactly one organization, or a stop that lists them.
export function pickOrg(orgs) {
  if (orgs.length === 0) return { stop: 'PSCALE_ORG could not be derived: this PlanetScale login sees no organization; set PSCALE_ORG' };
  if (orgs.length > 1) return { stop: `this PlanetScale login sees ${orgs.length} organizations: ${listText(orgs)}; set PSCALE_ORG to the one to use` };
  return { value: orgs[0] };
}
// The PlanetScale organization: exactly one that `pscale org list` shows. Works under a service token with no
// access grants (measured 2026-12-05). run is the injected runner; the child gets pscaleEnv only.
export async function deriveOrg({ run, env }) {
  let r;
  try { r = await run('pscale', ['org', 'list', '--format', 'json'], { env: pscaleEnv(env) }); } catch { r = { code: 127, stdout: '', stderr: '' }; }
  if (r.code !== 0) return { stop: 'PSCALE_ORG could not be derived: pscale org list failed (run pscale auth login, or set the service token); or set PSCALE_ORG' };
  const orgs = orgsFromJson(r.stdout);
  if (!orgs) return { stop: 'PSCALE_ORG could not be derived: pscale org list did not return JSON; set PSCALE_ORG' };
  return pickOrg(orgs);
}
