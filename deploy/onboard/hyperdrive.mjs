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
// mtls (optional): { ca_certificate_id, sslmode }. Only the azure path passes it (pagefeather#2371).
export async function createHyperdriveConfig(ctx, { name, origin, mtls }) {
  if (!name) throw new Error('a Hyperdrive config needs a name');
  if (!origin) throw new Error('a Hyperdrive config needs an origin');
  const body = { name, origin, caching: { disabled: true }, ...(mtls ? { mtls } : {}) };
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

// The SHA-256 of the first certificate in a PEM, as upper-case colon-separated hex; null when the text holds no certificate.
export async function pemSha256(pem) {
  const m = /-----BEGIN CERTIFICATE-----([A-Za-z0-9+/=\s]+?)-----END CERTIFICATE-----/.exec(String(pem || ''));
  if (!m) return null;
  let bin;
  try { bin = atob(m[1].replace(/\s+/g, '')); } catch { return null; }
  const der = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', der));
  return Array.from(h, (b) => b.toString(16).padStart(2, '0')).join(':').toUpperCase();
}

// Returns { id, reused }. Needs Mutual TLS Certificates read and edit on the token.
export async function ensureAzureCa(ctx) {
  const l = await cfFetch(ctx.token, 'GET', `/accounts/${ctx.acct}/mtls_certificates`, { fetchImpl: ctx.fetchImpl });
  if (!l.ok) throw opError('listMtlsCertificates (the token needs the Mutual TLS Certificates permission, read and edit)', ctx.acct, l);
  for (const c of Array.isArray(l.result) ? l.result : []) {
    if (c && c.ca === true && c.id && (await pemSha256(c.certificates)) === AZURE_CA_SHA256) return { id: c.id, reused: true };
  }
  const body = { name: AZURE_CA_NAME, ca: true, certificates: `${AZURE_CA_PEM.trim()}\n` };
  const r = await cfFetch(ctx.token, 'POST', `/accounts/${ctx.acct}/mtls_certificates`, { body, fetchImpl: ctx.fetchImpl });
  if (!r.ok || !r.result || !r.result.id) throw opError('uploadMtlsCertificate (the token needs the Mutual TLS Certificates permission, read and edit)', AZURE_CA_NAME, r);
  return { id: r.result.id, reused: false };
}
