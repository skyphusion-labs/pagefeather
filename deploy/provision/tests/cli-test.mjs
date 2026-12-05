// Offline test of the CLI arg parsing (#154 stage 2). Pure, no IO.
import assert from 'node:assert';
import { parseArgs, genSecret, operatorSiteRefusal, resolveCliProvider } from '../cli.mjs';

let pass = 0, fail = 0;
const ok = (n, c) => { if (c) { pass++; console.log('PASS', n); } else { fail++; console.log('FAIL', n); } };
const throws = (fn) => { try { fn(); return false; } catch { return true; } };

ok('add --kind wp <name>', (() => { const a = parseArgs(['add', '--kind', 'wp', 'blog']); return a.cmd === 'add' && a.kind === 'wp' && a.name === 'blog'; })());
ok('add --kind shop is REJECTED (c1 store path retired #214)', throws(() => parseArgs(['add', 'store', '--kind', 'shop'])));
ok('add rejects a bad kind', throws(() => parseArgs(['add', '--kind', 'db', 'x'])));
ok('add rejects a bad name', throws(() => parseArgs(['add', '--kind', 'wp', 'Bad_Name'])));
ok('add rejects a demo-lane name (caller cannot pick the demo lane)', throws(() => parseArgs(['add', '--kind', 'wp', 'demo-abc123def45678'])));
ok('add rejects a missing name', throws(() => parseArgs(['add', '--kind', 'wp'])));
ok('unknown command rejected', throws(() => parseArgs(['frobnicate'])));
ok('list and remove are recognized commands', parseArgs(['list']).cmd === 'list' && parseArgs(['remove', 'x']).cmd === 'remove');
ok('update <name> parses, with an optional placement', (() => { const a = parseArgs(['update', 'acme']); const b = parseArgs(['update', 'acme', '--placement', 'azure:westus2']); return a.cmd === 'update' && a.name === 'acme' && a.placement === undefined && b.placement === 'azure:westus2'; })());
ok('update refuses a bad name', throws(() => parseArgs(['update', 'Bad_Name'])));
ok('genSecret is hex of the requested length', /^[0-9a-f]{64}$/.test(genSecret(32)) && /^[0-9a-f]{48}$/.test(genSecret(24)));
ok('two genSecret calls differ', genSecret() !== genSecret());

ok('add --kind a <name> --hyperdrive <id> parses (approach A)', (() => { const a = parseArgs(['add', '--kind', 'a', 'astore', '--hyperdrive', 'abc123', '--placement', 'azure:westus2']); return a.kind === 'a' && a.name === 'astore' && a.hyperdrive === 'abc123'; })());
ok('add --kind a REQUIRES --hyperdrive (the onboarding config id)', throws(() => parseArgs(['add', '--kind', 'a', 'astore'])));
// #1063: --placement for kind a: required, a region or none.
ok('#1063 add --kind a REQUIRES --placement', throws(() => parseArgs(['add', '--kind', 'a', 'astore', '--hyperdrive', 'abc123'])));
ok('#1063 add --kind a --placement azure:westus2 parses', parseArgs(['add', '--kind', 'a', 'astore', '--hyperdrive', 'abc123', '--placement', 'azure:westus2']).placement === 'azure:westus2');
ok('#1063 add --kind a --placement none parses (none on purpose)', parseArgs(['add', '--kind', 'a', 'astore', '--hyperdrive', 'abc123', '--placement', 'none']).placement === 'none');
ok('#1063 a bad --placement is refused', throws(() => parseArgs(['add', '--kind', 'a', 'astore', '--hyperdrive', 'abc123', '--placement', 'westus2'])));
ok('#1063 --placement on --kind wp is refused', throws(() => parseArgs(['add', '--kind', 'wp', 'blog', '--placement', 'azure:westus2'])));
ok('add --kind a accepts and parses --hyperdrive-sql-mode', (() => { const a = parseArgs(['add', '--kind', 'a', 'astore', '--hyperdrive', 'id', '--placement', 'none', '--hyperdrive-sql-mode', 'ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION']); return a.hyperdriveSqlMode === 'ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION'; })());
ok('add --kind a rejects a bad --hyperdrive-sql-mode (charset guard against injection)', throws(() => parseArgs(['add', '--kind', 'a', 'astore', '--hyperdrive', 'id', '--hyperdrive-sql-mode', 'DROP TABLE x; --'])));
ok('add rejects an unknown flag (a typo must fail loudly, not drop the value)', throws(() => parseArgs(['add', '--kind', 'wp', 'blog', '--bogus', 'x'])));
// One operator surface (#294): a workers.dev site with no SaaS zone is deploy/wfp/site's.
const ref = operatorSiteRefusal('add', 'blog', { WFP_SUBDOMAIN: 'sub' });
ok('add of a no-zone site is REFUSED and names deploy/wfp/site add <name>', typeof ref === 'string' && ref.includes('deploy/wfp/site add blog') && ref.includes('Nothing was changed'));
ok('remove and list with no zone name deploy/wfp/site too', operatorSiteRefusal('remove', 'blog', { WFP_SUBDOMAIN: 'sub' }).includes('deploy/wfp/site remove blog') && operatorSiteRefusal('list', undefined, { WFP_SUBDOMAIN: 'sub' }).includes('deploy/wfp/site list'));
ok('a SaaS-zone site is the core path (no refusal)', operatorSiteRefusal('add', 'blog', { WFP_SUBDOMAIN: 'sub', WFP_SAAS_ZONE_ID: 'z1' }) === null);
ok('a custom WP_HOSTNAME with NO SaaS zone is refused too (the core places no route for it)', typeof operatorSiteRefusal('add', 'blog', { WP_HOSTNAME: 'blog.example.com' }) === 'string');
ok('a custom WP_HOSTNAME WITH a SaaS zone is the core path', operatorSiteRefusal('add', 'blog', { WP_HOSTNAME: 'blog.skyphusionwp.dev', WFP_SAAS_ZONE_ID: 'z1' }) === null);
// --- #1722: cli add --kind a derives the provider from the Hyperdrive origin host ---
{
  const HD = 'd'.repeat(32);
  const hdFetch = (host) => async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ success: true, result: { id: HD, name: 'hd', origin: { scheme: 'mysql', host, database: 'd' }, caching: { disabled: true } } }) });
  const ctxFor = (host) => ({ acct: 'ACCT', token: 'TOK', fetchImpl: hdFetch(host) });
  const parsed = (extra = {}) => ({ cmd: 'add', kind: 'a', name: 'psite', hyperdrive: HD, ...extra });
  const rej = async (f) => { try { await f(); return null; } catch (e) { return e.message; } };
  const PS = 'aws-us-east-1-1.connect.psdb.cloud';
  ok('1722: a PlanetScale host gives planetscale with no flag', await resolveCliProvider(ctxFor(PS), parsed(), {}) === 'planetscale');
  ok('1722: --provider planetscale on a PlanetScale host agrees', await resolveCliProvider(ctxFor(PS), parsed({ provider: 'planetscale' }), {}) === 'planetscale');
  ok('1722: HYPERDRIVE_PROVIDER planetscale on a PlanetScale host agrees', await resolveCliProvider(ctxFor(PS), parsed(), { HYPERDRIVE_PROVIDER: 'planetscale' }) === 'planetscale');
  ok('1722: an unknown host and no flag: no provider (as before)', await resolveCliProvider(ctxFor('db.example.com'), parsed(), {}) === undefined);
  ok('1722: --provider azure on a non-PlanetScale host is kept', await resolveCliProvider(ctxFor('db.example.com'), parsed({ provider: 'azure' }), {}) === 'azure');
  const d1 = await rej(() => resolveCliProvider(ctxFor(PS), parsed({ provider: 'azure' }), {}));
  ok('1722: --provider azure on a PlanetScale host is refused, no host in the text', /disagrees/.test(d1 || '') && !(d1 || '').includes('psdb'));
  ok('1722: HYPERDRIVE_PROVIDER azure on a PlanetScale host is refused', /disagrees/.test(await rej(() => resolveCliProvider(ctxFor(PS), parsed(), { HYPERDRIVE_PROVIDER: 'azure' })) || ''));
  ok('1722: --provider planetscale on a non-PlanetScale host is refused', /disagrees/.test(await rej(() => resolveCliProvider(ctxFor('db.example.com'), parsed({ provider: 'planetscale' }), {})) || ''));
  for (const h of ['evil-psdb.cloud', 'x.connect.psdb.cloud.example.com', 'connect.psdb.cloud', 'a-connect.psdb.cloud']) {
    ok(`1722: look-alike host ${JSON.stringify(h)} is not PlanetScale`, await resolveCliProvider(ctxFor(h), parsed(), {}) === undefined);
  }
  for (const h of ['x.CONNECT.PSDB.CLOUD', 'A.connect.psdb.cloud', 'x.connect.psdb.cloud.', ' x.connect.psdb.cloud ']) {
    ok(`1753: host ${JSON.stringify(h)} is PlanetScale`, await resolveCliProvider(ctxFor(h), parsed(), {}) === 'planetscale');
    ok(`1753: --provider azure on host ${JSON.stringify(h)} is refused`, /disagrees/.test(await rej(() => resolveCliProvider(ctxFor(h), parsed({ provider: 'azure' }), {})) || ''));
  }
  for (const h of ['ｕs-east.connect.psdb.cloud', 'us-east。connect。psdb。cloud', 'us-east．connect．psdb．cloud', 'us-east.connect.psdb.cloud​', 'us-east.connect.psdb.cloud..', 'us-east.connect.psdb.cloud. .', 'us-east.connect.psdb.cloud .', 'us-east .connect.psdb.cloud', 'us-east\t.connect.psdb.cloud', 'us-east.connect.psdb.cloud\u0000', 'us-east\u0000.connect.psdb.cloud', 'us-east.connect.psdb.cloud:3306', 'us-east%2Econnect.psdb.cloud', 'us-east.connect.psdb.cloud%20', 'mysql://us-east.connect.psdb.cloud', 'u@us-east.connect.psdb.cloud', '[us-east.connect.psdb.cloud]', 'us-east.connect.psdb.cloud\u0085', 'us_east.connect.psdb.cloud', 'a'.repeat(300) + '.connect.psdb.cloud', '.connect.psdb.cloud', 'us-east..connect.psdb.cloud']) {
    for (const parsedArg of [parsed(), parsed({ provider: 'azure' }), parsed({ provider: 'planetscale' })]) {
      const d = await rej(() => resolveCliProvider(ctxFor(h), parsedArg, {}));
      ok(`1753: malformed host ${JSON.stringify(h.length > 60 ? h.length : h)} is refused, no host in the text`, /not in plain form/.test(d || '') && !(d || '').includes('psdb'));
    }
  }
  for (const p of ['__proto__', 'constructor', 'PlanetScale']) {
    ok(`1722: HYPERDRIVE_PROVIDER ${p} is refused`, /provider must be one of/.test(await rej(() => resolveCliProvider(ctxFor(PS), parsed(), { HYPERDRIVE_PROVIDER: p })) || ''));
    ok(`1722: --provider ${p} is refused at parse`, throws(() => parseArgs(['add', '--kind', 'a', 'x', '--hyperdrive', 'id', '--placement', 'none', '--provider', p])));
  }
  ok('1722: a Hyperdrive config that cannot be read stops the add (fail closed)', /BLOCKED|could not read|No Hyperdrive/.test(await rej(() => resolveCliProvider({ acct: 'A', token: 'T', fetchImpl: async () => ({ ok: false, status: 403, text: async () => '{"success":false,"errors":[]}' }) }, parsed(), {})) || ''));
}

console.log(fail === 0 ? `all passed (${pass})` : `${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
