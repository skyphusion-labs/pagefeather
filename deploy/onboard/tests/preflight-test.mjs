// Offline tests for the onboard preflight (#1742 item 2, #1746). Tools are checked with the REAL runner against a
// fake PATH (a temp dir of tiny scripts); pscale and Cloudflare use an injected runner and fetch. Nothing is
// created, no network, no pscale, no spend. Each check is shown going red with its line.
process.env.CF_RETRY_BASE_S = '0'; // #2078: a stand-in that answers 5xx, 429 or 10002 is retried by cfFetch; no real pause between the tries
import { mkdtemp, mkdir, writeFile, chmod, rm, readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CF_API, cfFetch } from '../../provision/cf.mjs';
import { onboard, parseArgs, makeRunner, describeError } from '../onboard.mjs';
import { preflight, formatReport, loadTools, parseVersion, cmpVersion, GUIDE_ANCHOR } from '../preflight.mjs';

let pass = 0, fail = 0;
async function ok(n, fn) {
  try { const r = await fn(); if (r) { pass++; console.log('PASS', n); } else { fail++; console.log('FAIL', n); } }
  catch (e) { fail++; console.log('FAIL', n, '- threw -', e.message); }
}
async function rejects(fn) { try { await fn(); return false; } catch { return true; } }

const ALL_TOOLS = loadTools();
const TOOLS = ALL_TOOLS.filter((t) => !t.onlyFor || t.onlyFor === 'planetscale'); // the planetscale preflight; the azure tool is in onboard-test.mjs
const GOOD = { git: 'git version 2.43.0', node: 'v22.3.0', python3: 'Python 3.12.1', curl: 'curl 8.4.0', zip: 'Zip 3.0', unzip: 'UnZip 6.00', lsof: 'lsof 4.99', terraform: 'Terraform v1.10.2', pscale: 'pscale version 0.250.0' };

// A fake PATH: a temp dir holding one script per tool, each printing the given text.
async function fakePath(versions) {
  const dir = await mkdtemp(join(tmpdir(), 'pf-onb-path-'));
  for (const [cmd, text] of Object.entries(versions)) {
    const f = join(dir, cmd);
    await writeFile(f, `#!/bin/sh\necho '${text}'\n`);
    await chmod(f, 0o755);
  }
  return dir;
}
const realRun = makeRunner();

// ---- CF and pscale fakes ------------------------------------------------------
const reply = (status, obj) => ({ status, ok: status >= 200 && status < 300, text: async () => JSON.stringify(obj) });
function cfFake(over = {}) {
  const calls = [];
  const impl = async (url, opts) => {
    const path = url.replace(CF_API, '');
    calls.push({ method: opts.method, path, headers: opts.headers });
    if (over[path]) return over[path];
    if (path.endsWith('/tokens/verify')) return reply(200, { success: true, result: { id: 'x', status: 'active' }, errors: [] });
    if (path.endsWith('/hyperdrive/configs')) return reply(200, { success: true, result: [{ id: 'a' }], errors: [] });
    // pagefeather#3103: a real planetscale run reuses or uploads the ISRG Root X1 CA before it makes the database.
    if (path.split('?')[0].endsWith('/mtls_certificates')) return reply(200, { success: true, result: opts.method === 'GET' ? [] : { id: 'ca000000000000000000000000000001', ca: true }, errors: [] });
    if (path.endsWith('/createDatabaseSignature')) return reply(200, { success: true, result: { account_id: 'ACCT', timestamp: 1, signature: 'SIGSECRET' }, errors: [] });
    return reply(404, { success: false, errors: [{ code: 7003, message: 'no route' }] });
  };
  impl.calls = calls;
  return impl;
}
const ORGS = JSON.stringify([{ name: 'my-org' }, { name: 'other' }]);
function psFake(over = {}) {
  const calls = [];
  const f = async (cmd, args, opt) => {
    calls.push({ cmd, args, opt });
    if (cmd === 'pscale' && args[0] === 'org') return over.org || { code: 0, stdout: ORGS, stderr: '' };
    if (cmd === 'pscale' && (args[0] === 'database' || args[0] === 'password')) return { code: 0, stdout: JSON.stringify({ username: 'u', plain_text: 'pw' }), stderr: '' };
    return { code: 0, stdout: GOOD[cmd] || 'v99', stderr: '' };
  };
  f.calls = calls;
  return f;
}
function mkIo(o = {}) {
  return { env: { PSCALE_ORG: 'my-org', ...(o.env || {}) }, run: o.run || psFake(), fetchImpl: o.fetchImpl || cfFake(), acct: 'ACCT', token: 'CFTOKENSECRET', log: () => {}, ...o.rest };
}
const find = (rep, id) => rep.items.find((i) => i.id === id);
const lines = (rep) => formatReport(rep);

// ---- version helpers ----------------------------------------------------------
await ok('parseVersion and cmpVersion read the shapes the tools print', () =>
  parseVersion('v22.1.0')[0] === 22 && parseVersion('Python 3.11.2').join('.') === '3.11.2' && parseVersion('Terraform v1.5.7').join('.') === '1.5.7'
  && parseVersion('no digits') === null && cmpVersion([3, 11], [3, 11, 0]) === 0 && cmpVersion([3, 10, 9], [3, 11]) === -1 && cmpVersion([1, 10], [1, 9]) === 1);

// ---- local tools, real runner, fake PATH ---------------------------------------
await ok('tools: the one list names every tool the issue lists, with both install lines', () => {
  const ids = TOOLS.map((t) => t.id).sort().join(',');
  const my = ALL_TOOLS.find((t) => t.id === 'mysql');
  return ids === 'curl,git,lsof,node,pscale,python3,terraform,unzip,zip'
    && my.onlyFor === 'azure' && /mysql-client/.test(my.apt) && /mysql-client/.test(my.brew)
    && ALL_TOOLS.every((t) => t.brew && t.apt) && TOOLS.find((t) => t.id === 'node').floor === '22'
    && TOOLS.find((t) => t.id === 'python3').floor === '3.11' && TOOLS.find((t) => t.id === 'terraform').floor === '1.5'
    && TOOLS.find((t) => t.id === 'terraform').floorWhen.floor === '1.10';
});
await ok('tools: all present and at the floor gives no tool failure', async () => {
  const dir = await fakePath(GOOD);
  try {
    const rep = await preflight(mkIo({ env: { PATH: dir }, run: realRun, rest: {} }));
    return TOOLS.every((t) => find(rep, `tool:${t.id}`).level === 'pass');
  } finally { await rm(dir, { recursive: true }); }
});
for (const t of TOOLS) {
  await ok(`tools: ${t.id} MISSING goes red with the tool, the floor, and both install lines (only that one fails)`, async () => {
    const dir = await fakePath(Object.fromEntries(Object.entries(GOOD).filter(([k]) => k !== t.cmd)));
    try {
      const rep = await preflight(mkIo({ env: { PATH: dir }, run: realRun }));
      const f = find(rep, `tool:${t.id}`);
      const txt = lines(rep);
      return f.level === 'fail' && f.msg.includes(`${t.id}: not found on PATH`) && (!t.floor || f.msg.includes(`${t.floor} or later`))
        && f.fix.includes(t.brew) && f.fix.includes('Debian/Ubuntu') && txt.includes(GUIDE_ANCHOR)
        && TOOLS.filter((o) => o.id !== t.id).every((o) => find(rep, `tool:${o.id}`).level === 'pass');
    } finally { await rm(dir, { recursive: true }); }
  });
  if (t.floor) {
    await ok(`tools: ${t.id} TOO OLD goes red with the version found and the floor`, async () => {
      const old = { git: '', node: 'v20.9.0', python3: 'Python 3.10.12', terraform: 'Terraform v1.4.6' }[t.id];
      const dir = await fakePath({ ...GOOD, [t.cmd]: old });
      try {
        const rep = await preflight(mkIo({ env: { PATH: dir }, run: realRun }));
        const f = find(rep, `tool:${t.id}`);
        return f.level === 'fail' && f.msg.includes(`found ${parseVersion(old).join('.')}, floor ${t.floor}`) && f.fix.includes(t.brew) && f.fix.includes(t.apt);
      } finally { await rm(dir, { recursive: true }); }
    });
  }
}
await ok('tools: terraform 1.9 passes the 1.5 floor and fails the 1.10 floor when WFP_STATE=r2', async () => {
  const dir = await fakePath({ ...GOOD, terraform: 'Terraform v1.9.8' });
  try {
    const a = await preflight(mkIo({ env: { PATH: dir }, run: realRun }));
    const b = await preflight(mkIo({ env: { PATH: dir, WFP_STATE: 'r2' }, run: realRun }));
    return find(a, 'tool:terraform').level === 'pass' && find(b, 'tool:terraform').level === 'fail' && find(b, 'tool:terraform').msg.includes('floor 1.10');
  } finally { await rm(dir, { recursive: true }); }
});
await ok('tools: an unreadable version on a floored tool fails; every missing tool is reported in ONE run', async () => {
  const dir = await fakePath({ node: 'garbage' });
  try {
    const rep = await preflight(mkIo({ env: { PATH: dir }, run: realRun }));
    const bad = rep.items.filter((i) => i.id.startsWith('tool:') && i.level === 'fail');
    return find(rep, 'tool:node').msg.includes('version not readable') && bad.length === TOOLS.length && rep.ok === false;
  } finally { await rm(dir, { recursive: true }); }
});

// ---- pscale login, service token, org ------------------------------------------
await ok('pscale: logged in and the org visible passes', async () => {
  const rep = await preflight(mkIo());
  return find(rep, 'pscale-auth').level === 'pass' && find(rep, 'pscale-org').level === 'pass';
});
await ok('pscale: not logged in and no service token goes red naming both fixes', async () => {
  const rep = await preflight(mkIo({ run: psFake({ org: { code: 1, stdout: '', stderr: 'not authenticated' } }) }));
  const a = find(rep, 'pscale-auth');
  return a.level === 'fail' && a.msg.includes('not logged in') && a.fix.includes('pscale auth login') && a.fix.includes('PLANETSCALE_SERVICE_TOKEN_ID');
});
await ok('pscale: a service token works the same as a login (accepted when pscale answers)', async () => {
  const rep = await preflight(mkIo({ env: { PLANETSCALE_SERVICE_TOKEN_ID: 'id1', PLANETSCALE_SERVICE_TOKEN: 'SVCSECRET' } }));
  return find(rep, 'pscale-auth').msg.includes('service token accepted');
});
await ok('pscale: a rejected service token goes red and says so', async () => {
  const rep = await preflight(mkIo({ env: { PLANETSCALE_SERVICE_TOKEN_ID: 'id1', PLANETSCALE_SERVICE_TOKEN: 'SVCSECRET' }, run: psFake({ org: { code: 1, stdout: '', stderr: 'x' } }) }));
  return find(rep, 'pscale-auth').level === 'fail' && find(rep, 'pscale-auth').msg.includes('service token was rejected');
});
await ok('pscale: only half a service token goes red naming the missing half', async () => {
  const a = await preflight(mkIo({ env: { PLANETSCALE_SERVICE_TOKEN_ID: 'id1' } }));
  const b = await preflight(mkIo({ env: { PLANETSCALE_SERVICE_TOKEN: 'S' } }));
  const fa = find(a, 'pscale-auth'), fb = find(b, 'pscale-auth');
  return fa.level === 'fail' && fb.level === 'fail' && a.ok === false && b.ok === false
    && fa.msg.includes('PLANETSCALE_SERVICE_TOKEN is missing') && fb.msg.includes('PLANETSCALE_SERVICE_TOKEN_ID is missing');
});
await ok('pscale: PSCALE_ORG unset with SEVERAL orgs goes red and lists them; an org the login cannot see goes red and lists what it sees', async () => {
  const none = await preflight(mkIo({ env: { PSCALE_ORG: '' } }));
  const wrong = await preflight(mkIo({ env: { PSCALE_ORG: 'nope' } }));
  return find(none, 'pscale-org').level === 'fail' && find(none, 'pscale-org').msg.includes('2 organizations') && find(none, 'pscale-org').msg.includes('my-org, other')
    && find(wrong, 'pscale-org').level === 'fail' && find(wrong, 'pscale-org').msg.includes('my-org, other');
});
// ---- psi1205 (#1745): derived account, organization, placement ------------------
const A1 = 'a'.repeat(32), A2 = 'b'.repeat(32);
const acctList = (list) => ({ '/accounts?per_page=50': reply(200, { success: true, result: list, result_info: { total_count: list.length }, errors: [] }) });
await ok('derive: PSCALE_ORG unset with exactly ONE org is derived and passes (--check needs no PSCALE_ORG)', async () => {
  const rep = await preflight(mkIo({ env: { PSCALE_ORG: '' }, run: psFake({ org: { code: 0, stdout: '[{"name":"solo"}]', stderr: '' } }) }));
  const f = find(rep, 'pscale-org');
  return f.level === 'pass' && f.msg.includes('derived solo') && rep.ok === true;
});
await ok('derive: PSCALE_ORG unset with ZERO orgs goes red', async () => {
  const rep = await preflight(mkIo({ env: { PSCALE_ORG: '' }, run: psFake({ org: { code: 0, stdout: '[]', stderr: '' } }) }));
  return find(rep, 'pscale-org').level === 'fail' && find(rep, 'pscale-org').msg.includes('no organization') && rep.ok === false;
});
await ok('derive: no account id, a token that sees ONE account: derived, shown, and used for the calls', async () => {
  const f = cfFake(acctList([{ id: A1, name: 'Acct One' }]));
  const rep = await preflight(mkIo({ fetchImpl: f, rest: { acct: '' } }));
  const it = find(rep, 'cf-account');
  return it.level === 'pass' && it.msg.includes(A1) && rep.ok === true && f.calls.some((c) => c.path === `/accounts/${A1}/tokens/verify`);
});
await ok('derive: no account id, a token that sees SEVERAL accounts goes red and lists them; ZERO goes red', async () => {
  const two = await preflight(mkIo({ fetchImpl: cfFake(acctList([{ id: A1, name: 'One' }, { id: A2, name: 'Two' }])), rest: { acct: '' } }));
  const none = await preflight(mkIo({ fetchImpl: cfFake(acctList([])), rest: { acct: '' } }));
  const t = find(two, 'cf-account');
  return t.level === 'fail' && t.msg.includes(A1) && t.msg.includes(A2) && two.ok === false
    && find(none, 'cf-account').level === 'fail' && none.ok === false;
});
await ok('derive: a given account id is never replaced by a listing (no /accounts call)', async () => {
  const f = cfFake(acctList([{ id: A1, name: 'One' }, { id: A2, name: 'Two' }]));
  await preflight(mkIo({ fetchImpl: f }));
  return !f.calls.some((c) => c.path.startsWith('/accounts?'));
});
await ok('derive: --check reports PLACEMENT derived from the region; an unknown region and a bad PLACEMENT go red; a set PLACEMENT wins', async () => {
  const ok1 = await preflight(mkIo({}));
  const bad = await preflight(mkIo({ env: { PS_REGION: 'mars-1' } }));
  const set = await preflight(mkIo({ env: { PS_REGION: 'mars-1', PLACEMENT: 'aws:eu-west-1' } }));
  const evil = await preflight(mkIo({ env: { PLACEMENT: 'aws:x y' } }));
  return find(ok1, 'placement').level === 'pass' && find(ok1, 'placement').msg.includes('aws:us-east-1')
    && find(bad, 'placement').level === 'fail' && find(set, 'placement').level === 'pass' && find(evil, 'placement').level === 'fail';
});
await ok('pscale: a non-JSON org list is a WARN, not a pass and not a failure', async () => {
  const rep = await preflight(mkIo({ run: psFake({ org: { code: 0, stdout: 'table output', stderr: '' } }) }));
  return find(rep, 'pscale-org').level === 'warn' && rep.ok === true;
});
await ok('pscale: missing pscale skips the login check (the tool line carries the failure)', async () => {
  const dir = await fakePath(Object.fromEntries(Object.entries(GOOD).filter(([k]) => k !== 'pscale')));
  try {
    const rep = await preflight(mkIo({ env: { PATH: dir, PSCALE_ORG: 'my-org' }, run: realRun }));
    return find(rep, 'tool:pscale').level === 'fail' && find(rep, 'pscale-auth').level === 'skip';
  } finally { await rm(dir, { recursive: true }); }
});

// ---- Cloudflare token, Hyperdrive, signature -------------------------------------
// #3535: the CA lookup precedes the first possible write in PlanetScale create.
const certs = '/accounts/ACCT/mtls_certificates?per_page=50&page=1';
await ok('PlanetScale preflight reads every certificate page and labels unchecked writes', async () => {
  const f = cfFake({ [certs]: reply(200, { success: true, result: [{ id: 'private-cert' }], result_info: { total_pages: 2 } }) });
  const report = await onboard('planetscale', { ...mkIo({ fetchImpl: f }), check: true });
  const reads = f.calls.filter(c => c.path.includes('/mtls_certificates'));
  return report.ok && reads.length === 2 && reads.every((c, i) => c.method === 'GET' && c.path === certs.slice(0, -1) + (i + 1))
    && find(report, 'cf-mtls').level === 'pass' && /writes unverified/.test(lines(report)) && !JSON.stringify(report).includes('private-cert');
});
await ok('PlanetScale preflight refuses denied or malformed mTLS lists without leaking provider output', async () => {
  for (const bad of [reply(403, { success: false, errors: [{ code: 10000, message: 'private detail' }] }),
    reply(200, { success: false, result: [] }), reply(200, { result: {} })]) {
    const f = cfFake({ [certs]: bad });
    const rep = await onboard('planetscale', { ...mkIo({ fetchImpl: f }), check: true });
    if (rep.ok || find(rep, 'cf-mtls').level !== 'fail' || lines(rep).includes('private detail')) return false;
    if (bad.status === 403 && !/HTTP 403.*10000/.test(lines(rep))) return false;
    if (bad.status === 403 && !lines(rep).includes('Account: SSL and Certificates, Write')) return false;
  }
  return true;
});
await ok('PlanetScale preflight skips mTLS without usable credentials', async () => {
  for (const token of ['', 'bad token']) {
    const f = cfFake();
    const rep = await preflight(mkIo({ fetchImpl: f, rest: { token } }));
    if (f.calls.length || find(rep, 'cf-mtls')?.level !== 'skip') return false;
  }
  return true;
});
await ok('db create planetscale --preflight and onboard --check agree on mTLS access', async () => {
  const { run } = await import('../../../bin/shell.mjs');
  const original = globalThis.fetch;
  const dir = await fakePath(GOOD);
  try {
    const env = { PATH: dir, HOME: dir, CLOUDFLARE_ACCOUNT_ID: 'ACCT', CLOUDFLARE_API_TOKEN: 'fixture-token', PSCALE_ORG: 'my-org' };
    for (const argv of [['db', 'create', 'planetscale', '--name', 'blog', '--preflight'], ['onboard', 'planetscale', '--check']]) {
      for (const denied of [true, false]) {
        const f = cfFake(denied ? { [certs]: reply(403, { success: false, errors: [{ code: 10000, message: 'private detail' }] }) } : {});
        globalThis.fetch = f;
        const out = [], err = [];
        const code = await run([...argv, '--json'], env, { out: s => out.push(s), err: s => err.push(s) });
        const body = JSON.parse(out.join(''));
        if (code !== (denied ? 1 : 0) || body.ok !== !denied || !f.calls.some(c => c.path === certs && c.method === 'GET')
            || f.calls.some(c => c.method !== 'GET' && !c.path.endsWith('/createDatabaseSignature'))) return false;
        if (denied && !out.join('').includes('Account: SSL and Certificates, Write')) return false;
        if (/private detail|fixture-token|SIGSECRET/.test([...out, ...err].join(''))) return false;
      }
    }
    return true;
  } finally { globalThis.fetch = original; await rm(dir, { recursive: true }); }
});
await ok('site add PlanetScale preflight checks certificate permission using only GETs', async () => {
  const { run } = await import('../../../bin/shell.mjs');
  const acct = 'a'.repeat(32), base = '/accounts/' + acct;
  const original = globalThis.fetch;
  try {
    for (const denied of [true, false]) {
      const path = certs.replace('ACCT', acct);
      const f = cfFake({ [base + '/workers/subdomain']: reply(200, { success: true, result: { subdomain: 'test' } }),
        ...(denied ? { [path]: reply(403, { success: false, errors: [{ code: 10000, message: 'private detail' }] }) } : {}) });
      globalThis.fetch = f;
      const out = [], err = [];
      const code = await run(['site', 'add', 'blog', '--edge', 'cloudflare', '--db', 'mysql', '--create', 'planetscale', '--preflight', '--json'],
        { CLOUDFLARE_ACCOUNT_ID: acct, CLOUDFLARE_API_TOKEN: 'fixture-token' }, { out: s => out.push(s), err: s => err.push(s) });
      const report = JSON.parse(out.join('')).result.report;
      if (code !== (denied ? 2 : 0) || report.writes !== 'unverified' || f.calls.some(c => c.method !== 'GET')
          || !f.calls.some(c => c.path === path) || !f.calls.some(c => c.path === base + '/hyperdrive/configs')) return false;
      if (denied && (report.state !== 'permission-denied' || !out.join('').includes('Account: SSL and Certificates, Write'))) return false;
      if (/private detail|fixture-token/.test([...out, ...err].join(''))) return false;
    }
    return true;
  } finally { globalThis.fetch = original; }
});
await ok('cf: good token, Hyperdrive reachable, signature answers', async () => {
  const rep = await preflight(mkIo());
  return ['cf-token', 'cf-hyperdrive', 'cf-signature'].every((id) => find(rep, id).level === 'pass');
});
await ok('cf: no credentials goes red and skips the dependents', async () => {
  const rep = await preflight({ ...mkIo(), token: undefined });
  return find(rep, 'cf-token').level === 'fail' && find(rep, 'cf-hyperdrive').level === 'skip' && rep.ok === false;
});
await ok('cf: a token that does not verify goes red', async () => {
  const f = cfFake({ '/accounts/ACCT/tokens/verify': reply(401, { success: false, errors: [{ code: 1000, message: 'bad' }] }), '/user/tokens/verify': reply(401, { success: false, errors: [] }) });
  const rep = await preflight(mkIo({ fetchImpl: f }));
  return find(rep, 'cf-token').level === 'fail' && find(rep, 'cf-token').msg.includes('does not verify');
});
await ok('cf: a token that cannot list Hyperdrive goes red with the permission to add', async () => {
  const f = cfFake({ '/accounts/ACCT/hyperdrive/configs': reply(403, { success: false, errors: [{ code: 10000, message: 'Authentication error' }] }) });
  const rep = await preflight(mkIo({ fetchImpl: f }));
  const h = find(rep, 'cf-hyperdrive');
  return h.level === 'fail' && h.msg.includes('10000') && h.fix.includes('Hyperdrive');
});
await ok('cf: a failing signature call names the STEP, says the path is undocumented, and points to the dashboard', async () => {
  const f = cfFake({ '/accounts/ACCT/hyperdrive/integrationsOperations/planetScale/createDatabaseSignature': reply(404, { success: false, errors: [{ code: 7003, message: 'no route' }] }) });
  const rep = await preflight(mkIo({ fetchImpl: f }));
  const s = find(rep, 'cf-signature');
  return s.level === 'fail' && s.msg.includes('createDatabaseSignature') && s.msg.includes('7003') && s.fix.includes('undocumented') && s.fix.includes('dashboard');
});
await ok('cf: the preflight creates nothing (only GETs and the signature POST; pscale only org list and version calls)', async () => {
  const f = cfFake(), run = psFake();
  await preflight(mkIo({ fetchImpl: f, run }));
  const posts = f.calls.filter((c) => c.method !== 'GET');
  return posts.length === 1 && posts[0].path.endsWith('/createDatabaseSignature')
    && run.calls.every((c) => c.cmd !== 'pscale' || (c.args[0] === 'org' && c.args[1] === 'list') || c.args[0] === 'version');
});

// ---- secrets ----------------------------------------------------------------------
await ok('secrets: no token or signature reaches the report or any argv; the CF token is only a header', async () => {
  const f = cfFake(), run = psFake();
  const env = { PLANETSCALE_SERVICE_TOKEN_ID: 'id1', PLANETSCALE_SERVICE_TOKEN: 'SVCSECRET' };
  const rep = await preflight(mkIo({ fetchImpl: f, run, env }));
  const bad = await preflight(mkIo({ fetchImpl: cfFake({ '/accounts/ACCT/hyperdrive/configs': reply(403, { success: false, errors: [] }) }), run: psFake({ org: { code: 1, stdout: '', stderr: 'SVCSECRET' } }), env }));
  const txt = lines(rep) + lines(bad);
  const argv = run.calls.map((c) => c.args.join(' ')).join(' ');
  return !/CFTOKENSECRET|SVCSECRET|SIGSECRET/.test(txt) && !/CFTOKENSECRET|SVCSECRET|SIGSECRET/.test(argv)
    && f.calls.every((c) => c.headers.authorization === 'Bearer CFTOKENSECRET');
});

// ---- wiring: --check, and the preflight before create -------------------------------
await ok('parseArgs: --check is planetscale and azure only, and excludes --dry-run and --out', () => {
  const a = parseArgs(['planetscale', '--check']);
  const bad = (argv) => { try { parseArgs(argv); return false; } catch { return true; } };
  return a.opts.check === true && !bad(['azure', '--check']) && bad(['external', '--check']) && bad(['vultr', '--check']) && bad(['azure', '--check', '--out', '/x']) && bad(['planetscale', '--check', '--dry-run']) && bad(['planetscale', '--check', '--out', '/x']);
});
await ok('onboard --check: runs only the preflight, needs no --name, creates nothing, reports ok', async () => {
  const f = cfFake(), run = psFake();
  const io = { ...mkIo({ fetchImpl: f, run }), check: true, name: undefined };
  const r = await onboard('planetscale', io);
  return r.check === true && r.ok === true && !f.calls.some((c) => c.path.endsWith('/hyperdrive/configs') && c.method === 'POST')
    && !run.calls.some((c) => c.cmd === 'pscale' && (c.args[0] === 'database' || c.args[0] === 'password'));
});
await ok('onboard --check: reports ok:false when a check fails, and formatReport says so', async () => {
  const io = { ...mkIo({ run: psFake({ org: { code: 1, stdout: '', stderr: '' } }) }), check: true };
  const r = await onboard('planetscale', io);
  return r.ok === false && formatReport(r).includes('check failed; nothing was created') && formatReport(r).includes(GUIDE_ANCHOR);
});
await ok('onboard planetscale: a failing preflight stops BEFORE any database, password or Hyperdrive config, and lists every failure', async () => {
  const f = cfFake({ '/accounts/ACCT/hyperdrive/configs': reply(403, { success: false, errors: [{ code: 10000, message: 'Authentication error' }] }) });
  const run = psFake({ org: { code: 1, stdout: '', stderr: '' } });
  const io = { ...mkIo({ fetchImpl: f, run, env: { PSCALE_ORG: 'my-org', PS_DB_NAME: 'd' } }), name: 'wp-x', mysqlTfDir: '/nonexistent' };
  let msg = '';
  try { await onboard('planetscale', io); } catch (e) { msg = e.message; }
  return msg.includes('not logged in') && msg.includes('Hyperdrive') && msg.includes('nothing was created')
    && !run.calls.some((c) => c.cmd === 'pscale' && (c.args[0] === 'database' || c.args[0] === 'password'))
    && !f.calls.some((c) => c.method === 'POST' && c.path.endsWith('/hyperdrive/configs'));
});
await ok('onboard planetscale: a passing preflight lets the run create (and a real run checks only the onboard tools)', async () => {
  const run = psFake();
  const f = cfFake({ '/accounts/ACCT/hyperdrive/configs': reply(200, { success: true, result: [], errors: [] }) });
  const wrapped = async (url, opts) => (opts.method === 'POST' && url.endsWith('/hyperdrive/configs')
    ? reply(200, { success: true, result: { id: '0123456789abcdef0123456789abcdef', origin: {} }, errors: [] }) : f(url, opts));
  const io = { ...mkIo({ fetchImpl: wrapped, run, env: { PSCALE_ORG: 'my-org', PS_DB_NAME: 'd' } }), name: 'wp-x', mysqlTfDir: '/nonexistent' };
  const r = await onboard('planetscale', io);
  const checkedCmds = run.calls.filter((c) => c.args[0] === '--version' || c.args[0] === 'version').map((c) => c.cmd);
  return r.hyperdrive_id === '0123456789abcdef0123456789abcdef' && checkedCmds.sort().join(',') === 'node,pscale';
});


// ---- the Cloudflare token shape, and error text (review of #1755, finding 1) ----------
// A fetch that validates headers the way a real Request does: a line feed, carriage return or NUL in a value throws an
// error that QUOTES the value (node's own text), as the real fetch does.
function strictFetch(inner) {
  const f = async (url, opts) => {
    f.attempts++;
    new Request(url, { method: opts.method, headers: opts.headers });
    return inner(url, opts);
  };
  f.attempts = 0;
  return f;
}
const BADTOKENS = { LF: 'DUMMYTOK\nEN', CR: 'DUMMYTOK\rEN', NUL: 'DUMMYTOK\u0000EN' };
await ok('control: the strict fetch really throws, and quotes the value, on a bad header', async () => {
  try { await strictFetch(async () => reply(200, {}))('https://x.test/', { method: 'GET', headers: { authorization: 'Bearer DUMMYTOK\nEN' } }); return false; }
  catch (e) { return /DUMMYTOK/.test(e.message); }
});
for (const [kind, tok] of Object.entries(BADTOKENS)) {
  await ok(`token ${kind}: the preflight fails cf-token with a fixed line, skips the rest, makes no request, and shows no token text`, async () => {
    const f = strictFetch(cfFake());
    const rep = await preflight(mkIo({ fetchImpl: f, rest: { token: tok } }));
    const all = JSON.stringify(rep) + lines(rep);
    return find(rep, 'cf-token').level === 'fail' && find(rep, 'cf-token').msg.includes('malformed') && find(rep, 'cf-hyperdrive').level === 'skip'
      && find(rep, 'cf-signature').level === 'skip' && rep.ok === false && f.attempts === 0 && !/DUMMYTOK/.test(all);
  });
  await ok(`token ${kind}: a real onboard planetscale run refuses before any call, and the thrown message has no token text`, async () => {
    const f = strictFetch(cfFake()), run = psFake();
    const io = { ...mkIo({ fetchImpl: f, run, env: { PSCALE_ORG: 'my-org', PS_DB_NAME: 'd' }, rest: { token: tok } }), name: 'wp-x', mysqlTfDir: '/nonexistent' };
    let msg = null;
    try { await onboard('planetscale', io); } catch (e) { msg = e.message; }
    return msg !== null && msg.includes('malformed') && !msg.includes('DUMMYTOK') && f.attempts === 0 && run.calls.length === 0;
  });
  for (const provider of ['azure', 'external', 'vultr']) {
    await ok(`token ${kind}: onboard ${provider} refuses before any provider step or request, with no token text`, async () => {
      const f = strictFetch(cfFake());
      const run = async () => { throw new Error('a provider step ran'); };
      // Keep the reuse ID valid so Azure reaches the malformed token check.
      const env = { HYPERDRIVE_ID: 'a'.repeat(32), MYSQL_HOST: 'h', MYSQL_USER: 'u', MYSQL_PASSWORD: 'p', MYSQL_DATABASE: 'd', AZ_MYSQL_PASSWORD: 'p', VULTR_API_KEY: 'k', MYSQL_ZONE_ID: 'z', PLACEMENT: 'azure:westus2' };
      const io = { env, run, fetchImpl: f, acct: 'ACCT', token: tok, log: () => {}, name: 'wp-x', mysqlTfDir: '/nonexistent' };
      let msg = null;
      try { await onboard(provider, io); } catch (e) { msg = e.message; }
      return msg !== null && msg.includes('malformed') && !msg.includes('DUMMYTOK') && !msg.includes('provider step') && f.attempts === 0;
    });
  }
}
await ok('cfFetch alone: a bad token shape throws a fixed text without the value, before fetch is called', async () => {
  const f = strictFetch(cfFake());
  let msg = null;
  try { await cfFetch('DUMMYTOK\nEN', 'GET', '/x', { fetchImpl: f }); } catch (e) { msg = e.message; }
  return msg !== null && !msg.includes('DUMMYTOK') && f.attempts === 0;
});
await ok('cfFetch: an error thrown by fetch (valid token) is reported as a fixed text and a safe code, never its message', async () => {
  const boom = async () => { const e = new TypeError('Headers.append: "Bearer GOODTOKEN123" is an invalid header value.'); e.cause = { code: 'ECONNRESET' }; throw e; };
  let err = null;
  try { await cfFetch('GOODTOKEN123', 'GET', '/x', { fetchImpl: boom }); } catch (e) { err = e; }
  return err !== null && err.message === 'Cloudflare request failed (ECONNRESET)' && !err.message.includes('GOODTOKEN123') && err.cause === undefined;
});
await ok('preflight: a fetch that throws gives fixed text and a safe code on the Hyperdrive and signature lines, not the message', async () => {
  const boom = async () => { const e = new TypeError('quote "Bearer CFTOKENSECRET" inside'); e.cause = { code: 'ECONNRESET' }; throw e; };
  const rep = await preflight(mkIo({ fetchImpl: boom }));
  const h = find(rep, 'cf-hyperdrive'), g = find(rep, 'cf-signature');
  return h.level === 'fail' && h.msg.includes('the request failed (ECONNRESET)') && g.level === 'fail' && g.msg.includes('the request failed (ECONNRESET)')
    && !/CFTOKENSECRET|quote/.test(lines(rep));
});
await ok('describeError: removes the token, each piece of a multi-line token, and the pscale token from any message', () => {
  const env = { CLOUDFLARE_API_TOKEN: 'AAAAA\nBBBBB', PLANETSCALE_SERVICE_TOKEN: 'SVCSECRET', PLANETSCALE_SERVICE_TOKEN_ID: 'idid1' };
  const m = describeError(new Error('x AAAAA y BBBBB z SVCSECRET w idid1 end'), env);
  return !/AAAAA|BBBBB|SVCSECRET|idid1/.test(m) && m.includes('end') && describeError(new Error('plain'), env) === 'plain';
});
const ONBOARD = join(fileURLToPath(new URL('..', import.meta.url)), 'onboard.mjs');
for (const [kind, tok] of [['LF', 'DUMMYTOK\nEN'], ['CR', 'DUMMYTOK\rEN']]) {
  await ok(`CLI with a ${kind} token (azure reuse path, real fetch): exit 1, stdout and stderr have no token text`, () => {
    const r = spawnSync(process.execPath, [ONBOARD, 'azure', '--name', 'wp-x'], {
      env: { PATH: process.env.PATH, CLOUDFLARE_ACCOUNT_ID: 'ACCT', CLOUDFLARE_API_TOKEN: tok, HYPERDRIVE_ID: '84ab72d4ef5d479a99348b436b44f717', PLACEMENT: 'azure:westus2' }, encoding: 'utf8',
    });
    return r.status === 1 && r.stderr.includes('malformed') && !/DUMMYTOK/.test(r.stdout + r.stderr);
  });
}
await ok('CLI: a secret value on argv is refused by the shell guard at the direct door (exit 2, value absent)', () => {
  // The direct door runs the shell secret-on-argv guard before any command code, so the value never reaches the config-name error.
  const r = spawnSync(process.execPath, [ONBOARD, 'azure', '--name', 'Abc123SECRETxyz'], {
    env: { PATH: process.env.PATH, CLOUDFLARE_ACCOUNT_ID: 'ACCT', CLOUDFLARE_API_TOKEN: 'Abc123SECRETxyz' }, encoding: 'utf8', // gitleaks:allow (a dummy value, not a credential)
  });
  return r.status === 2 && !/Abc123SECRETxyz/.test(r.stdout + r.stderr);
});
await ok('CLI: a thrown error at the direct door is scrubbed (the token is in the env, not on argv, and the message echoes it)', () => {
  // The unknown option echoes its own text. The token is a short dummy, under the guard's length floor, so it reaches the error and only the scrub hides it.
  const r = spawnSync(process.execPath, [ONBOARD, 'azure', '--name', 'wp-x', '--tokval'], {
    env: { PATH: process.env.PATH, CLOUDFLARE_ACCOUNT_ID: 'ACCT', CLOUDFLARE_API_TOKEN: 'tokval' }, encoding: 'utf8',
  });
  return r.status === 1 && r.stderr.includes('unknown option') && !r.stderr.includes('tokval') && /\[hidden\]/.test(r.stderr);
});

// ---- version probes get a minimal environment (review of #1755, finding 2) -------------
await ok('probes: a fake tool that dumps its env sees PATH, HOME and LANG and NO credential name', async () => {
  const dir = await fakePath(GOOD);
  const dump = join(dir, 'envdump.txt');
  await writeFile(join(dir, 'git'), `#!/bin/sh\n/usr/bin/env > '${dump}'\necho 'git version 2.43.0'\n`);
  await chmod(join(dir, 'git'), 0o755);
  try {
    const env = { PATH: dir, HOME: '/h', LANG: 'C', CLOUDFLARE_API_TOKEN: 'CFTOKENSECRET', PLANETSCALE_SERVICE_TOKEN_ID: 'idx', PLANETSCALE_SERVICE_TOKEN: 'SVCSECRET', PSCALE_ORG: 'o', PS_DB_NAME: 'd', MYSQL_PASSWORD: 'p' };
    await preflight(mkIo({ env, run: realRun }));
    const seen = (await readFile(dump, 'utf8')).split('\n').map((l) => l.split('=')[0]);
    return seen.includes('PATH') && seen.includes('HOME') && !seen.some((k) => /TOKEN|PLANETSCALE|PSCALE|PS_DB|MYSQL|CLOUDFLARE/.test(k));
  } finally { await rm(dir, { recursive: true }); }
});
await ok('probes: `pscale org list` gets the two service token names and no Cloudflare or MySQL name', async () => {
  const run = psFake();
  const env = { PATH: '/p', HOME: '/h', PLANETSCALE_SERVICE_TOKEN_ID: 'idx', PLANETSCALE_SERVICE_TOKEN: 'SVCSECRET', CLOUDFLARE_API_TOKEN: 'CFTOKENSECRET', MYSQL_PASSWORD: 'p', PSCALE_ORG: 'my-org' };
  await preflight(mkIo({ env, run }));
  const org = run.calls.find((c) => c.cmd === 'pscale' && c.args[0] === 'org');
  const keys = Object.keys(org.opt.env).sort().join(',');
  return keys === 'HOME,PATH,PLANETSCALE_SERVICE_TOKEN,PLANETSCALE_SERVICE_TOKEN_ID' && run.calls.filter((c) => c.opt && c.opt.env).every((c) => !('CLOUDFLARE_API_TOKEN' in c.opt.env));
});

// ---- the signature call and its wording (review of #1755, finding 3) -------------------
const sigCalls = (f) => f.calls.filter((c) => c.path.endsWith('/createDatabaseSignature')).length;
await ok('signature: --check calls createDatabaseSignature once', async () => {
  const f = cfFake();
  await onboard('planetscale', { ...mkIo({ fetchImpl: f }), check: true });
  return sigCalls(f) === 1;
});
await ok('signature: a REAL planetscale run calls createDatabaseSignature exactly once (the create step)', async () => {
  const f = cfFake();
  const wrapped = async (url, opts) => (opts.method === 'POST' && url.endsWith('/hyperdrive/configs')
    ? reply(200, { success: true, result: { id: '0123456789abcdef0123456789abcdef', origin: {} }, errors: [] }) : f(url, opts));
  wrapped.calls = f.calls;
  const io = { ...mkIo({ fetchImpl: wrapped, env: { PSCALE_ORG: 'my-org', PS_DB_NAME: 'd' } }), name: 'wp-x', mysqlTfDir: '/nonexistent' };
  await onboard('planetscale', io);
  return sigCalls(f) === 1;
});
await ok('signature: the pass line and the README say "creates nothing" is MEASURED and cite the measurement (#1742 comment 7442019038), not "read from the vendor flow"', async () => {
  const rep = await preflight(mkIo());
  const msg = find(rep, 'cf-signature').msg;
  const readme = await readFile(join(fileURLToPath(new URL('..', import.meta.url)), 'README.md'), 'utf8');
  return msg.includes('signs a payload for a later create') && msg.includes('measured live') && msg.includes('7442019038') && !/not measured|vendor flow/.test(msg)
    && readme.includes('is measured') && readme.includes('7442019038') && !/read from the vendor flow|not measured\)/.test(readme);
});

console.log(fail === 0 ? `all passed (${pass})` : `${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
