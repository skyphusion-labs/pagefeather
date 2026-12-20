// Hyperdrive config CRUD for the onboarding step (issue #240). Built on the SAME
// cfFetch as the provisioning core (deploy/provision/cf.mjs): one Cloudflare API
// layer, no new dependency, pure fetch so it runs in node and in a Worker.
//
// Every WordPress-on-Hyperdrive config is caching DISABLED. Hyperdrive's default
// query cache (60 s, "not purged or invalidated when your application writes")
// serves stale WordPress reads after a write; the a2 measurements deploy with it
// off (docs/research/approach-a2.md, deploy/terraform caching = { disabled = true }).
import { cfFetch, opError } from '../provision/cf.mjs';
import { WP_SQL_MODE, providerSqlMode } from '../provision/provider-caps.mjs';
import { AZURE_CA_NAME, AZURE_CA_SHA256, AZURE_CA_PEM } from './azure-ca.mjs';
import { PS_CA_NAME, PS_CA_SHA256, PS_CA_PEM } from './ps-ca.mjs';

// The provider-capabilities table and the sql_mode allowlist live in ONE place (#1721):
// deploy/provision/provider-caps.mjs, so deploy/wfp, deploy.sh, aVars and every other door read the same table.
// providerSqlMode(provider) is the SQL_MODE half of the Phase 2 contract: PlanetScale (Vitess) is strict and, through
// Hyperdrive's pooled connections, a `SET SESSION sql_mode` does not hold from one statement to the next
// (docs/research/approach-a2.md, result 2), so it needs the mode carried per statement; MariaDB (vultr) and Azure MySQL are
// relaxed at the SERVER and need none.
export { WP_SQL_MODE, providerSqlMode };

// Build a Hyperdrive origin. Two shapes, exactly as deploy/terraform/main.tf:
//   public: host on a port, SSL at the server (deploy/mysql, Azure, PlanetScale,
//           or a public external host).
//   tunnel: host with an Access service token and NO port, so Hyperdrive reaches
//           the origin through a Cloudflare Tunnel behind Access (CR #141): no
//           inbound port and no SSL needed on the box.
// The password is carried here and never logged by any caller; CF never returns
// it on a read.
export function buildOrigin({ host, database, user, password, port = 3306, accessClientId, accessClientSecret }) {
  if (!host) throw new Error('origin needs a host');
  if (!database) throw new Error('origin needs a database');
  if (!user) throw new Error('origin needs a user');
  if (!password) throw new Error('origin needs a password');
  const useAccess = Boolean(accessClientId || accessClientSecret);
  const origin = { scheme: 'mysql', host, database, user, password };
  if (useAccess) {
    if (!accessClientId || !accessClientSecret) {
      throw new Error('an Access-tunnel origin needs BOTH access_client_id and access_client_secret (CR #141)');
    }
    origin.access_client_id = accessClientId;
    origin.access_client_secret = accessClientSecret;
  } else {
    origin.port = port;
  }
  return origin;
}

// POST a new config. caching disabled is set HERE, not by the caller, so no
// provider path can forget it. Returns the CF result ({ id, name, origin without
// the password, caching, ... }).
// mtls (optional): { ca_certificate_id, sslmode }. Used by the managed MySQL providers.
// originConnectionLimit (pagefeather#2583) is sent as origin_connection_limit, a top-level field: the soft maximum of
// connections Hyperdrive opens to the origin (Cloudflare allows 5 to 20 on Workers Free, 5 to 100 on Paid). Not given, the
// field is not sent and Cloudflare's default applies (60 on Paid).
export async function createHyperdriveConfig(ctx, { name, origin, mtls, originConnectionLimit }) {
  if (!name) throw new Error('a Hyperdrive config needs a name');
  if (!origin) throw new Error('a Hyperdrive config needs an origin');
  if (originConnectionLimit !== undefined && !(Number.isInteger(originConnectionLimit) && originConnectionLimit >= 5 && originConnectionLimit <= 100)) {
    throw new Error('origin_connection_limit must be a whole number from 5 to 100');
  }
  const body = { name, origin, caching: { disabled: true }, ...(mtls ? { mtls } : {}), ...(originConnectionLimit !== undefined ? { origin_connection_limit: originConnectionLimit } : {}) };
  const r = await cfFetch(ctx.token, 'POST', `/accounts/${ctx.acct}/hyperdrive/configs`, { body, fetchImpl: ctx.fetchImpl });
  if (!r.ok || !r.result) throw opError('createHyperdriveConfig', name, r);
  return r.result;
}

// Read one config (used to VERIFY an existing config, e.g. the live Azure one,
// without recreating it).
export async function getHyperdriveConfig(ctx, id) {
  const r = await cfFetch(ctx.token, 'GET', `/accounts/${ctx.acct}/hyperdrive/configs/${id}`, { fetchImpl: ctx.fetchImpl });
  if (!r.ok || !r.result) throw opError('getHyperdriveConfig', id, r);
  return r.result;
}

export async function listHyperdriveConfigs(ctx) {
  const r = await cfFetch(ctx.token, 'GET', `/accounts/${ctx.acct}/hyperdrive/configs`, { fetchImpl: ctx.fetchImpl });
  if (!r.ok) throw opError('listHyperdriveConfigs', ctx.acct, r);
  return r.result || [];
}

// DELETE a config. Used to clean up a throwaway test config after a live check.
export async function deleteHyperdriveConfig(ctx, id) {
  const r = await cfFetch(ctx.token, 'DELETE', `/accounts/${ctx.acct}/hyperdrive/configs/${id}`, { fetchImpl: ctx.fetchImpl });
  if (!r.ok) throw opError('deleteHyperdriveConfig', id, r);
  return true;
}

// ---- the Azure CA certificate (pagefeather#2371) -----------------------------------------------------------------------
// Hyperdrive's default MySQL TLS mode checks the chain but NOT the host name (measured, pagefeather#2371). VERIFY_IDENTITY
// needs the CA as an account certificate. Find one by SHA-256 fingerprint of its DER bytes (the name is the operator's to
// change, so it proves nothing), reuse it, else upload the vendored PEM. A CA a config has used cannot be deleted
// (code 1476), so this reuses and never deletes.
export const AZURE_SSLMODE = 'VERIFY_IDENTITY';

// The SHA-256 of EVERY certificate block in a PEM text, each as upper-case colon-separated hex (null for a block that is not
// valid base64). An empty array when the text holds no certificate.
export async function pemFingerprints(pem) {
  const out = [];
  for (const m of String(pem || '').matchAll(/-----BEGIN CERTIFICATE-----([A-Za-z0-9+/=\s]*?)-----END CERTIFICATE-----/g)) {
    let bin;
    try { bin = atob(m[1].replace(/\s+/g, '')); } catch { out.push(null); continue; }
    const h = new Uint8Array(await crypto.subtle.digest('SHA-256', Uint8Array.from(bin, (c) => c.charCodeAt(0))));
    out.push(Array.from(h, (b) => b.toString(16).padStart(2, '0')).join(':').toUpperCase());
  }
  return out;
}

// One page of the list at a time, until result_info says the last page is read (a miss on page 1 must not upload a duplicate:
// a CA a config has used cannot be deleted). A cap of 200 pages stops a server that never ends the list.
const MTLS_PER_PAGE = 50;
async function listMtlsCertificates(ctx) {
  const all = [];
  for (let page = 1; page <= 200; page++) {
    const l = await cfFetch(ctx.token, 'GET', `/accounts/${ctx.acct}/mtls_certificates?per_page=${MTLS_PER_PAGE}&page=${page}`, { fetchImpl: ctx.fetchImpl });
    if (!l.ok) throw opError(`listMtlsCertificates (the token needs Account: SSL and Certificates, Write; measured pagefeather#2371: Access: Mutual TLS Certificates Read alone gets 403, code 10000)`, ctx.acct, l);
    if (l.json?.success === false || !Array.isArray(l.result)) throw new Error('Invalid mTLS certificate list');
    const items = l.result;
    all.push(...items);
    const info = (l.json && l.json.result_info) || {};
    const totalPages = Number.isInteger(info.total_pages) ? info.total_pages : (Number.isInteger(info.total_count) && Number.isInteger(info.per_page) && info.per_page > 0 ? Math.ceil(info.total_count / info.per_page) : page);
    if (page >= totalPages || items.length === 0) return all;
  }
  throw new Error('listMtlsCertificates: more than 200 pages; refusing to guess whether the CA certificate exists');
}

// Use the create path's paginated GET without exposing certificates or provider error text.
export async function checkMtlsAccess(ctx) {
  try {
    await listMtlsCertificates(ctx);
    return { ok: true };
  } catch (error) {
    const status = Number.isInteger(error.status) ? error.status : undefined;
    const code = error.errors?.[0]?.code;
    const reason = status ? `HTTP ${status}${Number.isInteger(code) ? ', code ' + code : ''}` : 'request failed or invalid response';
    const fix = status === 401 || status === 403
      ? 'Check the token and Account: SSL and Certificates, Write for this account'
      : 'Check connectivity and the Cloudflare certificate list response';
    return { ok: false, status, reason, fix };
  }
}

// Returns { id, reused }. Needs Account: SSL and Certificates, Write (account scope, not the zone group of the same name).
// Reuse only when the certificate text is exactly ONE certificate and it is the vendored root: a bundle that holds it
// next to another root is not that CA (Hyperdrive refuses a bundle of more than one CA anyway).
// One vendored root per provider (pagefeather#3103): the same find, reuse and upload rules for each.
export const AZURE_CA = Object.freeze({ name: AZURE_CA_NAME, sha256: AZURE_CA_SHA256, pem: AZURE_CA_PEM, label: 'the DigiCert Global Root G2 CA' });
export const PS_CA = Object.freeze({ name: PS_CA_NAME, sha256: PS_CA_SHA256, pem: PS_CA_PEM, label: 'the ISRG Root X1 CA' });

async function caIds(ctx, spec) {
  const ids = [];
  for (const c of await listMtlsCertificates(ctx)) {
    if (!c || c.ca !== true || !c.id) continue;
    const fps = await pemFingerprints(c.certificates);
    if (fps.length === 1 && fps[0] === spec.sha256) ids.push(c.id);
  }
  return ids;
}

export async function ensureCa(ctx, spec) {
  const ids = await caIds(ctx, spec);
  if (ids.length) return { id: ids[0], reused: true };
  const body = { name: spec.name, ca: true, certificates: `${spec.pem.trim()}\n` };
  const r = await cfFetch(ctx.token, 'POST', `/accounts/${ctx.acct}/mtls_certificates`, { body, fetchImpl: ctx.fetchImpl });
  if (!r.ok || !r.result || !r.result.id) throw opError('uploadMtlsCertificate (the token needs Account: SSL and Certificates, Write)', spec.name, r);
  return { id: r.result.id, reused: false };
}

export const ensureAzureCa = (ctx) => ensureCa(ctx, AZURE_CA);
export const ensurePlanetscaleCa = (ctx) => ensureCa(ctx, PS_CA);

// ---- upgrade an EXISTING config to VERIFY_IDENTITY (pagefeather#2380) ----------------------------------------------------
// PATCH carries { mtls } ONLY: never the origin and never the password (Cloudflare never returns the password, so a body that
// repeated the origin could not be complete). Needs Hyperdrive Write on the token.
export async function patchHyperdriveMtls(ctx, id, mtls) {
  if (!id) throw new Error('patchHyperdriveMtls needs a config id');
  if (!mtls || !mtls.ca_certificate_id || !mtls.sslmode) throw new Error('patchHyperdriveMtls needs { ca_certificate_id, sslmode }');
  const r = await cfFetch(ctx.token, 'PATCH', `/accounts/${ctx.acct}/hyperdrive/configs/${id}`, { body: { mtls }, fetchImpl: ctx.fetchImpl });
  if (!r.ok || !r.result) throw opError('patchHyperdriveMtls', id, r);
  return r.result;
}

// The ONE definition of an Azure MySQL flexible server host (pagefeather#2399): a single DNS label, then the exact suffix, whole
// string, lower case. It refuses the bare suffix, multi-label names (so also x.privatelink.mysql.database.azure.com: a private
// link name is not what this door makes), a trailing dot, a port, userinfo, a path or fragment, and a trailing newline (JS `$`
// without the m flag does not match before one). Upper case is refused: the API stores the name as given and we make lower case.
// onboard.mjs imports it (and re-exports it); it lives here because onboard.mjs imports this file.
export const AZ_HOST_RE = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]\.mysql\.database\.azure\.com$/;

// The ONE definition of a PlanetScale direct host for the TLS upgrade (pagefeather#3103): a single DNS label (the region, e.g.
// us-east, or a custom name), then exactly .connect.psdb.cloud, whole string, lower case. The same shape rules as AZ_HOST_RE.
export const PS_HOST_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.connect\.psdb\.cloud$/;
export const PS_SSLMODE = 'VERIFY_IDENTITY';

// No-op when the config already has VERIFY_IDENTITY with the vendored CA. Otherwise: reuse or upload the CA, PATCH, then READ
// BACK and throw unless the config now says VERIFY_IDENTITY with that CA. Returns { changed, ca_id, reused_ca }.
async function upgradeTls(ctx, id, { spec, hostRe, hostWhat, fn }) {
  const cfg = await getHyperdriveConfig(ctx, id);
  const host = cfg.origin && cfg.origin.host;
  if (typeof host !== 'string' || !hostRe.test(host)) {
    throw new Error(`refusing to upgrade TLS on config ${id}: origin host ${JSON.stringify(host)} is not ${hostWhat}`);
  }
  const cur = cfg.mtls || {};
  if (cur.sslmode === 'VERIFY_IDENTITY' && cur.ca_certificate_id && (await caIds(ctx, spec)).includes(cur.ca_certificate_id)) {
    return { changed: false, ca_id: cur.ca_certificate_id, reused_ca: true };
  }
  const ca = await ensureCa(ctx, spec);
  await patchHyperdriveMtls(ctx, id, { ca_certificate_id: ca.id, sslmode: 'VERIFY_IDENTITY' });
  const after = await getHyperdriveConfig(ctx, id);
  if (!after.mtls || after.mtls.sslmode !== 'VERIFY_IDENTITY' || after.mtls.ca_certificate_id !== ca.id) {
    throw new Error(`${fn}: config ${id} read back as sslmode ${JSON.stringify(after.mtls && after.mtls.sslmode)}, CA ${JSON.stringify(after.mtls && after.mtls.ca_certificate_id)}; expected VERIFY_IDENTITY with CA ${ca.id}. The change did not take.`);
  }
  return { changed: true, ca_id: ca.id, reused_ca: ca.reused };
}

// Azure only (host is exactly <server>.mysql.database.azure.com, AZ_HOST_RE), with the vendored G2 CA.
export const upgradeAzureTls = (ctx, id) => upgradeTls(ctx, id, { spec: AZURE_CA, hostRe: AZ_HOST_RE, hostWhat: 'an Azure MySQL host (<server>.mysql.database.azure.com)', fn: 'upgradeAzureTls' });
// PlanetScale only (host is exactly <label>.connect.psdb.cloud, PS_HOST_RE), with the vendored ISRG Root X1 CA (pagefeather#3103).
export const upgradePlanetscaleTls = (ctx, id) => upgradeTls(ctx, id, { spec: PS_CA, hostRe: PS_HOST_RE, hostWhat: 'a PlanetScale host (<region>.connect.psdb.cloud)', fn: 'upgradePlanetscaleTls' });
