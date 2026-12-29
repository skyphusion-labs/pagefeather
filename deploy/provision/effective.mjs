// The effective settings, printed before the first write (np1209, TM-NP1209-24). This CLI takes its targets from about a
// dozen environment variables. A stranger who has one set from an old shell would write to the wrong account or zone with
// no sign. So before a write the CLI prints where it will write: the account and the zone (id and name), the site hostname,
// the namespace, the site map id, and the NAME of every override that is set. Only names for the overrides: a value can
// hold a secret. The two name reads are GETs, best effort: a failed read prints "(name not read)" and does not stop the run.
import { cfFetch } from './cf.mjs';
import { DOMAIN_RE } from './preflight.mjs';

// Every variable that moves a write target or a credential. Names only are ever printed.
export const OVERRIDE_NAMES = [
  'A_BUNDLE_DIR', 'BDOSQL_BUNDLE_DIR', 'WP_BINDINGS', 'WP_TABLE_PREFIX', 'SITE_ORIGIN', 'WP_HOSTNAME', 'WFP_SUBDOMAIN',
  'WFP_PURGE_TOKEN', 'PF_HARNESS_SPIKE_TOKEN', 'CLOUDFLARE_ACCOUNT_ID', 'WFP_NAMESPACE', 'WFP_KV_ID', 'WFP_SAAS_ZONE_ID',
  'WFP_SAAS_FALLBACK', 'HYPERDRIVE_PROVIDER', 'HYPERDRIVE_SQL_MODE', 'POST_CHECK', 'CACHE_PURGE',
  'A_MAIN', 'A_PACKS_DIR', 'WP_MAIN', 'DISPATCHER', 'PLUGINS', 'IMPORT_PLUGINS',
];

// #4514: an empty HYPERDRIVE_SQL_MODE is a choice (no mode, so the default is off) and is listed. No other empty value is.
export const overridesSet = (env, names = OVERRIDE_NAMES) => names.filter((k) => env[k] !== undefined && (env[k] !== '' || k === 'HYPERDRIVE_SQL_MODE'));

async function nameOf(ctx, path, fetchImpl) {
  try {
    const r = await cfFetch(ctx.token, 'GET', path, { fetchImpl });
    return r.ok && r.result && typeof r.result.name === 'string' ? r.result.name : null;
  } catch { return null; }
}

// ctx: { acct, token }. parsed: the parsed site command. hostname: the site key, from cli.mjs siteHostname (passed in, so
// this file does not import cli.mjs). Returns the lines (also sent to err).
export async function printEffective(ctx, parsed, env, { err = console.error, fetchImpl = fetch, hostname = null } = {}) {
  const acctName = ctx.acct ? await nameOf(ctx, `/accounts/${ctx.acct}`, fetchImpl) : null;
  const zoneId = env.WFP_SAAS_ZONE_ID || '';
  const zoneName = zoneId ? await nameOf(ctx, `/zones/${zoneId}`, fetchImpl) : null;
  const host = hostname || '(not set)';
  const lines = [
    `effective settings for site ${parsed.cmd}${parsed.sub ? ' ' + parsed.sub : ''}, before the first write:`,
    `  account:   ${ctx.acct || '(not set)'} (${acctName || 'name not read'})`,
    `  zone:      ${zoneId || '(not set)'} (${zoneId ? (zoneName || 'name not read') : 'no SaaS zone'})`,
    `  hostname:  ${host}`,
    `  namespace: ${env.WFP_NAMESPACE || '(not set)'}`,
    `  site map:  ${env.WFP_KV_ID || '(not set; found by title at preflight)'}`,
    ...(parsed.kind ? [`  bundle:    ${parsed.kind === 'wp' || env.A_BUNDLE_DIR ? 'local build' : 'verified npm release'}`] : []),
    ...(DOMAIN_RE.test(parsed.databaseHost || '') ? [`  database host: ${parsed.databaseHost}`] : []),
    `  overrides set (names only): ${overridesSet(env).join(' ') || '(none)'}`,
  ];
  for (const l of lines) err(l);
  return lines;
}
