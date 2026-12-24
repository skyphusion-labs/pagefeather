// Read-only checks for the target of an npm operation. Provider reads do not
// prove write permission. Leave that constraint visible in the result.
import { cfFetch, cfTokenShapeOk, NO_CREDENTIAL, BAD_TOKEN_SHAPE } from './cf.mjs';
import { DOMAIN_RE, findKvMapId, hostInZone, resolveAccount } from './preflight.mjs';
import { checkMtlsAccess } from '../onboard/hyperdrive.mjs';
import { humanLines } from './shared.mjs';
import { fail } from './site-state.mjs';

export const USAGE = 'usage: pagefeather preflight worker <add|list|doctor|update|remove> [arguments]\n'
  + '       pagefeather preflight wfp site <add|list|update|remove|hostname> [arguments]\n'
  + '       pagefeather preflight wfp <setup|teardown> --zone-name <zone>\n'
  + 'Use the same arguments and Cloudflare environment as the operation. Preflight uses read requests only.';

const ID = /^[0-9a-f]{32}$/;
const LABEL = /^[a-z0-9][a-z0-9-]{0,62}$/;
const readFailure = (status) => ({
  401: 'authentication-rejected',
  403: 'permission-denied',
  404: 'not-found',
}[status] || 'unverified');

async function getOperation([scope, command, ...args]) {
  if (scope === 'worker' && ['add', 'list', 'doctor', 'update', 'remove'].includes(command)) {
    const { parseArgs } = await import('./standalone.mjs');
    return { scope, operation: command, parsed: parseArgs([command, ...args]) };
  }
  if (scope === 'wfp' && command === 'site') {
    const { parseArgs } = await import('./cli.mjs');
    const parsed = parseArgs(args);
    return { scope, operation: [command, parsed.cmd, parsed.sub].filter(Boolean).join(' '), parsed };
  }
  if (scope === 'wfp' && ['setup', 'teardown'].includes(command)) {
    const { parseArgs, Refusal } = await import('./setup.mjs');
    try {
      return { scope, operation: command, parsed: parseArgs([command, ...args]) };
    } catch (error) {
      if (error instanceof Refusal) fail('usage', error.message);
      throw error;
    }
  }
  throw Object.assign(new Error(USAGE), { exitCode: 2 });
}

export async function main(args, env, { out = console.log, err = console.error, fetchImpl = globalThis.fetch, json, summary, rebuildRecords = false } = {}) {
  const { scope, operation, parsed } = await getOperation(args);
  const checks = [];
  const target = { site: parsed.name || null };
  // Cloudflare site list rebuilds missing records. The underlying worker list only reads.
  const writes = rebuildRecords ? 'local-write' : ['list', 'doctor', 'site list'].includes(operation) ? 'none' : 'unverified';
  const finish = (state, account = null) => {
    const report = {
      state, scope, operation, account, credential: env.CLOUDFLARE_API_TOKEN ? 'CLOUDFLARE_API_TOKEN' : null,
      target, checks, writes,
    };
    // `site add --preflight` in text mode (json === false, summary): a summary that says what writes means. --json and the preflight command keep the object.
    if (summary && json === false) out(humanLines({ ...report, writes: writes === 'local-write'
      ? 'creates missing local records (no account writes)'
      : writes === 'none' ? 'none (this operation writes nothing)' : 'not checked (preflight only reads; it does not prove the token can write)' }).join('\n'));
    else out(JSON.stringify(report, null, 2));
    if (state === 'read-checks-passed') return 0;
    err(`preflight ${scope} ${operation}: ${state}${checks.filter((c) => c.state !== 'verified').map((c) => `; ${c.check}: ${c.state}`).join('')}. The report is above. Nothing was run.`); // pagefeather#3304: the reason, for the --json envelope
    return 2;
  };
  function mark(check, state, httpStatus) {
    checks.push({ check, state, ...(httpStatus ? { httpStatus } : {}) });
  }
  if (!env.CLOUDFLARE_API_TOKEN) { err(`error: ${NO_CREDENTIAL}`); return finish('missing-credential'); }
  if (!cfTokenShapeOk(env.CLOUDFLARE_API_TOKEN)) { err(`error: ${BAD_TOKEN_SHAPE}`); return finish('malformed-credential'); }
  if (env.CLOUDFLARE_ACCOUNT_ID && env.ACCOUNT_ID && env.CLOUDFLARE_ACCOUNT_ID !== env.ACCOUNT_ID) {
    return finish('account-mismatch');
  }
  const resolved = await resolveAccount(env, { fetchImpl });
  const account = resolved.value;
  if (!account) {
    mark('account selection', 'set CLOUDFLARE_ACCOUNT_ID or use a token with access to one account');
    return finish('account-unverified');
  }
  if (env.ACCOUNT_ID && env.ACCOUNT_ID !== account) return finish('account-mismatch', account);
  const ctx = { acct: account, token: env.CLOUDFLARE_API_TOKEN, fetchImpl };
  const base = `/accounts/${account}`;
  async function read(check, path, accept = () => true) {
    try {
      const r = await cfFetch(ctx.token, 'GET', path, { fetchImpl, log: () => {} });
      mark(check, r.ok ? accept(r.result) ? 'verified' : 'unverified' : readFailure(r.status), r.status);
      return r.ok ? r.result : null;
    } catch { mark(check, 'unverified'); return null; }
  }
  if (scope === 'worker') {
    if (operation === 'list' || !parsed.name) {
      await read('Worker inventory', `${base}/workers/scripts`, Array.isArray);
    } else if (operation === 'add') {
      const sub = await read('workers.dev subdomain', `${base}/workers/subdomain`, (r) => LABEL.test(r?.subdomain || ''));
      if (LABEL.test(sub?.subdomain || '')) target.hostname = `${parsed.name}.${sub.subdomain}.workers.dev`;
    } else {
      await read('Worker settings', `${base}/workers/scripts/${parsed.name}/settings`, (r) => Array.isArray(r?.tags));
    }
  } else {
    const zone = env.WFP_SAAS_ZONE_ID || '';
    if (!ID.test(zone)) {
      mark('SaaS zone', 'set WFP_SAAS_ZONE_ID to a zone ID');
      return finish('read-checks-failed', account);
    }
    target.zone = zone;
    const z = await read('SaaS zone', `/zones/${zone}`, (r) => DOMAIN_RE.test(r?.name || '') && ID.test(r?.account?.id || ''));
    if (z?.account?.id && z.account.id !== account) return finish('account-mismatch', account);
    if (operation !== 'site list' && DOMAIN_RE.test(z?.name || '') && z.account?.id === account) {
      const selected = env.WP_HOSTNAME || (parsed.name ? `${parsed.name}.${z.name}` : '');
      if ((parsed.zoneName && parsed.zoneName !== z.name) || (selected && (!DOMAIN_RE.test(selected) || !hostInZone(selected, z.name)))) {
        mark('SaaS target', 'hostname-mismatch');
      } else if (selected) target.hostname = selected;
      await read('zone DNS records', `/zones/${zone}/dns_records?per_page=1`, Array.isArray);
    }
    if (operation.startsWith('site ')) {
      if (operation !== 'site list') {
        const namespace = env.WFP_NAMESPACE || 'wp-wfp';
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(namespace)) mark('dispatch namespace', 'invalid WFP_NAMESPACE');
        else {
          target.namespace = namespace;
          await read('dispatch namespace', `${base}/workers/dispatch/namespaces/${encodeURIComponent(namespace)}`, (r) => r?.namespace_name === namespace);
        }
      }
      const kv = env.WFP_KV_ID || (await findKvMapId(ctx)).value;
      if (!ID.test(kv || '')) mark('site map', 'set WFP_KV_ID to the site-map namespace ID');
      else {
        target.siteMap = kv;
        await read('site map keys', `${base}/storage/kv/namespaces/${kv}/keys?limit=10`, Array.isArray);
      }
    }
  }
  if (parsed.hyperdrive && ID.test(parsed.hyperdrive)) {
    target.hyperdrive = parsed.hyperdrive;
    const hd = await read('Hyperdrive configuration', `${base}/hyperdrive/configs/${parsed.hyperdrive}`, (r) => r?.id === parsed.hyperdrive);
    if (hd?.id === parsed.hyperdrive && DOMAIN_RE.test(hd.origin?.host || '')) target.databaseHost = hd.origin.host;
  } else if (parsed.planetscale) {
    target.database = 'new PlanetScale database (token verification, signature, certificate upload and writes unverified)';
    await read('Hyperdrive configurations', base + '/hyperdrive/configs', Array.isArray);
    const mtls = await checkMtlsAccess(ctx);
    if (mtls.ok) mark('mTLS certificates', 'verified');
    else mark(`mTLS certificates (${mtls.reason}). ${mtls.fix}`, readFailure(mtls.status), mtls.status);
  } else if (parsed.kind === 'wp') target.database = 'built-in SQLite';
  const failed = checks.find(({ state }) => state !== 'verified');
  return finish(failed ? failed.httpStatus === 401 || failed.httpStatus === 403 ? failed.state : 'read-checks-failed' : 'read-checks-passed', account);
}
