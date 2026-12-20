// Preflight for `onboard planetscale` and `onboard planetscale --check` (#1742 item 2, #1746).
//
// It checks, and creates NOTHING: the local tools and version floors (tools.json, the one list the guide
// cites), pscale login or service token, PSCALE_ORG, the Cloudflare token and Hyperdrive, and the
// createDatabaseSignature call. It reports ALL failures in one run, each with its one fix and the guide anchor.
//
// SECRETS: no token is printed, put on argv or put in a message. pscale reads its service token from the
// environment (PLANETSCALE_SERVICE_TOKEN_ID, PLANETSCALE_SERVICE_TOKEN); Cloudflare gets its token in a header.
// The Cloudflare token shape is checked before any request (a bad shape makes fetch throw an error that quotes the
// header), and a request error is reported as a fixed text plus a safe code, never its message. A version probe
// runs with a minimal environment: PATH, HOME, LANG, and no credential name.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { cfFetch, cfTokenShapeOk, safeErrCode } from '../provision/cf.mjs';
import { checkMtlsAccess, listHyperdriveConfigs } from './hyperdrive.mjs';
import { probeEnv, pscaleEnv, deriveAccount, orgsFromJson, pickOrg, derivePlacement, PLACEMENT_RE } from './derive.mjs';

export const GUIDE_ANCHOR = 'docs/guide/onboarding.md#get-planetscale-through-cloudflare';
export const TOOLS_FILE = join(dirname(fileURLToPath(import.meta.url)), 'tools.json');
export const loadTools = (file = TOOLS_FILE) => JSON.parse(readFileSync(file, 'utf8')).tools;

// "v22.1.0" / "Python 3.11.2" / "Terraform v1.5.7" -> [22,1,0]. null when no version is in the text.
export function parseVersion(text) {
  const m = /(\d+(?:\.\d+)*)/.exec(String(text || ''));
  return m ? m[1].split('.').map(Number) : null;
}
// -1, 0, 1. Missing parts count as 0 (3.11 vs 3.11.2).
export function cmpVersion(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] || 0, y = b[i] || 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

export { probeEnv, pscaleEnv };

const item = (id, level, msg, fix) => ({ id, level, msg, ...(fix ? { fix } : {}) });

// One local tool: present on PATH, and at or above its floor. Installs nothing.
export async function checkTool(t, { run, env }) {
  const floor = t.floorWhen && env[t.floorWhen.env] === t.floorWhen.value ? t.floorWhen.floor : t.floor;
  const install = `macOS (Homebrew): ${t.brew}\n    Debian/Ubuntu: ${t.apt}`;
  let r;
  try { r = await run(t.cmd, t.args, { env: probeEnv(env) }); }
  catch (e) {
    const why = e && (e.code === 'ENOENT' || e.code === 'EACCES') ? 'not found on PATH' : `could not run (${(e && e.code) || 'error'})`;
    return item(`tool:${t.id}`, 'fail', `${t.id}: ${why}${floor ? `; needs ${floor} or later` : ''}`, install);
  }
  if (!floor) return item(`tool:${t.id}`, 'pass', `${t.id}: present`);
  const found = parseVersion(`${r.stdout}\n${r.stderr}`);
  const want = parseVersion(floor);
  if (!found) return item(`tool:${t.id}`, 'fail', `${t.id}: version not readable; floor ${floor}`, install);
  if (cmpVersion(found, want) < 0) {
    return item(`tool:${t.id}`, 'fail', `${t.id}: found ${found.join('.')}, floor ${floor}`, install);
  }
  return item(`tool:${t.id}`, 'pass', `${t.id}: ${found.join('.')} (floor ${floor})`);
}

// pscale login or service token, and PSCALE_ORG, in one `pscale org list` (the service token env is read by
// pscale itself; nothing here touches it except to say whether it is set).
async function checkPscale({ run, env }) {
  const idSet = Boolean(env.PLANETSCALE_SERVICE_TOKEN_ID), tokSet = Boolean(env.PLANETSCALE_SERVICE_TOKEN);
  const out = [];
  if (idSet !== tokSet) {
    out.push(item('pscale-auth', 'fail',
      `pscale service token: ${idSet ? 'PLANETSCALE_SERVICE_TOKEN is missing' : 'PLANETSCALE_SERVICE_TOKEN_ID is missing'}; both are needed`,
      'set both PLANETSCALE_SERVICE_TOKEN_ID and PLANETSCALE_SERVICE_TOKEN, or unset both and run pscale auth login'));
  }
  let r;
  try { r = await run('pscale', ['org', 'list', '--format', 'json'], { env: pscaleEnv(env) }); } catch { r = { code: 127, stdout: '', stderr: '' }; }
  if (r.code !== 0) {
    if (idSet === tokSet) {
      out.push(item('pscale-auth', 'fail',
        idSet ? 'pscale: the service token was rejected, or it cannot list organizations (pscale org list failed)'
          : 'pscale: not logged in, and no service token is set (pscale org list failed)',
        idSet ? 'check the service token id and secret, and that it has access to the organization'
          : 'run pscale auth login, or set PLANETSCALE_SERVICE_TOKEN_ID and PLANETSCALE_SERVICE_TOKEN'));
    }
    out.push(item('pscale-org', 'skip', 'PSCALE_ORG: not checked, pscale org list failed'));
    return out;
  }
  if (idSet === tokSet) out.push(item('pscale-auth', 'pass', idSet ? 'pscale: service token accepted' : 'pscale: logged in'));
  const orgs = orgsFromJson(r.stdout);
  if (!env.PSCALE_ORG) {
    // psi1205 (#1745): with one organization visible, PSCALE_ORG is derived; none or several is a stop that lists them.
    if (!orgs) { out.push(item('pscale-org', 'fail', 'PSCALE_ORG is not set, and pscale org list did not return JSON to derive it from', 'set PSCALE_ORG to your PlanetScale organization name')); return out; }
    const d = pickOrg(orgs);
    out.push(d.value ? item('pscale-org', 'pass', `PSCALE_ORG: derived ${d.value} (the only organization this login sees)`)
      : item('pscale-org', 'fail', d.stop, 'set PSCALE_ORG to your PlanetScale organization name'));
    return out;
  }
  if (!orgs) out.push(item('pscale-org', 'warn', 'PSCALE_ORG: pscale org list did not return JSON; the organization was not checked'));
  else if (!orgs.includes(env.PSCALE_ORG)) {
    out.push(item('pscale-org', 'fail', `PSCALE_ORG ${JSON.stringify(env.PSCALE_ORG)} is not one this login can see (it sees ${orgs.length}: ${orgs.join(', ') || 'none'})`,
      'set PSCALE_ORG to one of those names, or log in as the account that owns the organization'));
  } else out.push(item('pscale-org', 'pass', `PSCALE_ORG: ${env.PSCALE_ORG} is readable`));
  return out;
}

// The Cloudflare token verifies, can reach Hyperdrive, and createDatabaseSignature answers. The signature is a
// signed payload for a LATER `pscale database create`. That asking for one creates nothing is read from the
// vendor flow at first and has been MEASURED live since (pagefeather#1742, comment 7442019038). It is never printed. On a real run the create step asks for it once, so the preflight
// does not (withSignature false); --check asks once.
async function checkCloudflare({ acct, token, fetchImpl }, { withSignature = true } = {}) {
  const ctx = { acct, token, fetchImpl };
  const fix = 'make the Cloudflare API token as the guide says, and set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN';
  if (!acct || !token) {
    return [
      item('cf-token', 'fail', `Cloudflare: ${!token ? 'CLOUDFLARE_API_TOKEN' : 'CLOUDFLARE_ACCOUNT_ID'} is not set`, fix),
      item('cf-hyperdrive', 'skip', 'Hyperdrive: not checked, no Cloudflare credentials'),
      ...(withSignature ? [item('cf-mtls', 'skip', 'mTLS certificates: not checked, no Cloudflare credentials')] : []),
      item('cf-signature', 'skip', 'createDatabaseSignature: not checked, no Cloudflare credentials'),
    ];
  }
  if (!cfTokenShapeOk(token)) {
    return [
      item('cf-token', 'fail', `Cloudflare: CLOUDFLARE_API_TOKEN is malformed (printable ASCII, no leading or embedded whitespace, value hidden)`, fix),
      item('cf-hyperdrive', 'skip', 'Hyperdrive: not checked, the Cloudflare token is malformed'),
      ...(withSignature ? [item('cf-mtls', 'skip', 'mTLS certificates: not checked, the Cloudflare token is malformed')] : []),
      ...(withSignature ? [item('cf-signature', 'skip', 'createDatabaseSignature: not checked, the Cloudflare token is malformed')] : []),
    ];
  }
  const out = [];
  const verified = async (p) => { try { const r = await cfFetch(token, 'GET', p, { fetchImpl }); return r.ok && (!r.result || !r.result.status || r.result.status === 'active'); } catch { return false; } };
  if (await verified(`/accounts/${acct}/tokens/verify`) || await verified('/user/tokens/verify')) {
    out.push(item('cf-token', 'pass', 'Cloudflare: the API token verifies'));
  } else out.push(item('cf-token', 'fail', 'Cloudflare: the API token does not verify (inactive, expired or wrong)', fix));
  try { const l = await listHyperdriveConfigs(ctx); out.push(item('cf-hyperdrive', 'pass', `Hyperdrive: reachable (${l.length} config${l.length === 1 ? '' : 's'})`)); }
  catch (e) {
    // An error with a status is built from the Cloudflare reply (code and message of each error). Any other error is a
    // failed request: a fixed text and a safe code, never its message.
    const why = e && Number.isInteger(e.status) ? e.message : `the request failed (${safeErrCode(e)})`;
    out.push(item('cf-hyperdrive', 'fail', `Hyperdrive: the token cannot list configs (${why})`, 'add the Hyperdrive Edit permission to the Cloudflare API token, for this account'));
  }
  // A real run lists certificates in ensurePlanetscaleCa before the first write.
  if (!withSignature) return out;
  const mtls = await checkMtlsAccess(ctx);
  out.push(mtls.ok
    ? item('cf-mtls', 'pass', 'mTLS certificates: list accessible. Certificate upload and Hyperdrive writes unverified')
    : item('cf-mtls', 'fail', `mTLS certificates: cannot list (${mtls.reason})`, mtls.fix));
  try {
    const r = await cfFetch(token, 'POST', `/accounts/${acct}/hyperdrive/integrationsOperations/planetScale/createDatabaseSignature`, { fetchImpl, idempotent: true }); // #2078: marked, it signs a payload and creates nothing
    if (r.ok && r.result && r.result.signature) out.push(item('cf-signature', 'pass', 'createDatabaseSignature: answered (it signs a payload for a later create and creates nothing: measured live, pagefeather#1742 comment 7442019038)'));
    else {
      const detail = r.errors && r.errors.length ? r.errors.map((e) => `${e.code} ${e.message}`).join('; ') : `HTTP ${r.status}`;
      out.push(item('cf-signature', 'fail', `createDatabaseSignature (Cloudflare Hyperdrive PlanetScale integration) failed: ${detail}`,
        'this headless path is undocumented by Cloudflare and PlanetScale and may have changed: use the dashboard flow in the guide instead, then re-run'));
    }
  } catch (e) {
    out.push(item('cf-signature', 'fail', `createDatabaseSignature (Cloudflare Hyperdrive PlanetScale integration) failed: the request failed (${safeErrCode(e)})`,
      'check the network, or use the dashboard flow in the guide'));
  }
  return out;
}

// scope 'install' (--check): every tool. scope 'onboard' (a real run): only the tools onboard itself needs.
export async function preflight(io, { provider = 'planetscale', scope = 'install', tools = loadTools() } = {}) {
  const { env, run } = io;
  const items = [];
  const hit = tools.filter((t) => (!t.onlyFor || t.onlyFor === provider) && (scope === 'install' || t.scope === 'onboard'));
  for (const t of hit) items.push(await checkTool(t, { run, env }));
  const havePscale = items.find((i) => i.id === 'tool:pscale');
  if (havePscale && havePscale.level !== 'pass') {
    items.push(item('pscale-auth', 'skip', 'pscale login and PSCALE_ORG: not checked, pscale is missing'));
  } else items.push(...await checkPscale({ run, env }));
  // psi1205 (#1745): the account id is derived from the token when it is not given and the token sees exactly one.
  let cfio = io;
  if (!io.acct && io.token && cfTokenShapeOk(io.token)) {
    const d = await deriveAccount({ token: io.token, fetchImpl: io.fetchImpl });
    if (d.value) {
      cfio = { ...io, acct: d.value };
      items.push(item('cf-account', 'pass', `Cloudflare: CLOUDFLARE_ACCOUNT_ID derived ${d.value}${d.name ? ` (${d.name})` : ''} (the only account this token sees)`));
    } else items.push(item('cf-account', 'fail', d.stop, 'set CLOUDFLARE_ACCOUNT_ID to the account to use'));
  }
  items.push(...await checkCloudflare(cfio, { withSignature: scope === 'install' }));
  // The Worker placement the site would get: the explicit PLACEMENT, else from the PlanetScale region (a stop when the
  // region is not in the table).
  if (scope === 'install') {
    if (env.PLACEMENT) {
      items.push(PLACEMENT_RE.test(env.PLACEMENT) ? item('placement', 'pass', `PLACEMENT: ${env.PLACEMENT} (set)`)
        : item('placement', 'fail', `PLACEMENT ${JSON.stringify(String(env.PLACEMENT).slice(0, 60))} is not host, smart, or <aws|gcp|azure>:<region>`, 'set PLACEMENT to a value like aws:us-east-1, or unset it'));
    } else {
      const region = env.PS_REGION || 'us-east';
      const d = derivePlacement(region);
      items.push(d.value ? item('placement', 'pass', `PLACEMENT: derived ${d.value} from the PlanetScale region ${region}`) : item('placement', 'fail', d.stop, 'set PLACEMENT, or PS_REGION to a region in the table'));
    }
  }
  return { items, ok: !items.some((i) => i.level === 'fail') };
}

export function formatReport({ items, ok }) {
  const lines = [];
  for (const i of items) {
    lines.push(`${i.level.toUpperCase().padEnd(4)} ${i.msg}`);
    if (i.fix) lines.push(`     fix: ${i.fix}\n     guide: ${GUIDE_ANCHOR}`);
  }
  const n = items.filter((i) => i.level === 'fail').length;
  lines.push(ok ? 'preflight: all checks passed' : `preflight: ${n} check${n === 1 ? '' : 's'} failed; nothing was created`);
  return lines.join('\n');
}
