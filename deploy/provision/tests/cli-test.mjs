// Offline test of the CLI arg parsing (#154 stage 2). Pure, no IO.
import assert from 'node:assert';
import { parseArgs, genSecret, operatorSiteRefusal, resolveCliProvider, resolveCliKindA, spikeTokenFor } from '../cli.mjs';

let pass = 0, fail = 0;
const ok = (n, c) => { if (c) { pass++; console.log('PASS', n); } else { fail++; console.log('FAIL', n); } };
const throws = (fn) => { try { fn(); return false; } catch { return true; } };

ok('add --kind wp <name>', (() => { const a = parseArgs(['add', '--kind', 'wp', 'blog']); return a.cmd === 'add' && a.kind === 'wp' && a.name === 'blog'; })());
ok('site add --kind wp saves the token to <name>.token by default (#3040)', parseArgs(['add', '--kind', 'wp', 'blog']).tokenFile === 'blog.token');
ok('site add --kind a saves the token to <name>.token by default (#3040)', parseArgs(['add', '--kind', 'a', 'astore', '--hyperdrive', 'd'.repeat(32), '--placement', 'none']).tokenFile === 'astore.token');
ok('site add keeps a --token-file it is given', parseArgs(['add', '--kind', 'wp', 'blog', '--token-file', '/x/t.token']).tokenFile === '/x/t.token');
ok('add --kind shop is REJECTED (c1 store path retired #214)', throws(() => parseArgs(['add', 'store', '--kind', 'shop'])));
ok('4557: --kind store sends a store to kind a, and calls b-dosql WooCommerce unsupported', (() => { try { parseArgs(['add', 'x', '--kind', 'store']); } catch (e) { return /for a store use --kind a \(MySQL\).*experimental and unsupported/.test(e.message); } return false; })());
ok('add rejects a bad kind', throws(() => parseArgs(['add', '--kind', 'db', 'x'])));
ok('add rejects a bad name', throws(() => parseArgs(['add', '--kind', 'wp', 'Bad_Name'])));
ok('add rejects a demo-lane name (caller cannot pick the demo lane)', throws(() => parseArgs(['add', '--kind', 'wp', 'demo-abc123def45678'])));
ok('add rejects a missing name', throws(() => parseArgs(['add', '--kind', 'wp'])));
ok('unknown command rejected', throws(() => parseArgs(['frobnicate'])));
ok('list and remove are recognized commands', parseArgs(['list']).cmd === 'list' && parseArgs(['remove', 'x']).cmd === 'remove');
ok('update <name> parses, with an optional placement', (() => { const a = parseArgs(['update', 'acme']); const b = parseArgs(['update', 'acme', '--placement', 'azure:westus2']); return a.cmd === 'update' && a.name === 'acme' && a.placement === undefined && b.placement === 'azure:westus2'; })());
// pagefeather#3154: --flag=value, as deploy/provision/standalone.mjs parseArgs reads it (split at the first =).
{
  const sp = parseArgs(['add', '--kind', 'a', 'astore', '--hyperdrive', 'd'.repeat(32), '--placement', 'aws:us-east-1', '--token-file', '/x/t.token']);
  const eq = parseArgs(['add', '--kind=a', 'astore', `--hyperdrive=${'d'.repeat(32)}`, '--placement=aws:us-east-1', '--token-file=/x/t.token']);
  ok('--flag=value parses to the same result as --flag value (add)', JSON.stringify(eq) === JSON.stringify(sp) && eq.kind === 'a' && eq.hyperdrive === 'd'.repeat(32));
  ok('--flag=value keeps a later = in the value (split at the first =)', parseArgs(['add', '--kind=wp', 'blog', '--token-file=/x/a=b.token']).tokenFile === '/x/a=b.token');
  ok('--flag=value works on update and remove', parseArgs(['update', 'acme', '--placement=azure:westus2', '--compat-date=2025-01-01']).placement === 'azure:westus2' && parseArgs(['remove', 'x', '--delete-data', '--confirm', 'x']).deleteData === true);
  ok('an empty value after = is refused like a missing value (--kind=)', throws(() => parseArgs(['add', '--kind=', 'blog'])) && throws(() => parseArgs(['add', '--kind', 'wp', 'blog', '--token-file='])));
  ok('an empty --hyperdrive= is refused for --kind a like a missing one', throws(() => parseArgs(['add', '--kind=a', 'astore', '--hyperdrive=', '--placement=none'])));
  ok('a switch with =value is refused, not read as a name', throws(() => parseArgs(['remove', 'x', '--delete-data=yes'])) && throws(() => parseArgs(['remove', 'x', '--no-entry=1'])));
  ok('an unknown --flag=value is still refused', throws(() => parseArgs(['add', '--kind=wp', 'blog', '--bogus=1'])));
}
ok('update refuses a bad name', throws(() => parseArgs(['update', 'Bad_Name'])));
ok('genSecret is hex of the requested length', /^[0-9a-f]{64}$/.test(genSecret(32)) && /^[0-9a-f]{48}$/.test(genSecret(24)));
ok('two genSecret calls differ', genSecret() !== genSecret());
// #1481: PF_HARNESS_SPIKE_TOKEN lets the round trip harness supply the site's token; anything else is generated.
const TH = 'pfthrow-x';
ok('#1481 spikeTokenFor: unset or empty generates a 48-hex token', /^[0-9a-f]{48}$/.test(spikeTokenFor({})) && /^[0-9a-f]{48}$/.test(spikeTokenFor({ PF_HARNESS_SPIKE_TOKEN: '' })));
{ const w = []; const v = spikeTokenFor({ PF_HARNESS_SPIKE_TOKEN: 'ab'.repeat(24), WFP_NAMESPACE: TH }, (m) => w.push(m));
  ok('#1481 spikeTokenFor: a harness token is used as given in a pfthrow- namespace, and a line says so without the value', v === 'ab'.repeat(24) && w.length === 1 && /PF_HARNESS_SPIKE_TOKEN/.test(w[0]) && !w[0].includes('ab'.repeat(24))); }
ok('#1481 spikeTokenFor: a short or non-hex token is refused', throws(() => spikeTokenFor({ PF_HARNESS_SPIKE_TOKEN: 'abc', WFP_NAMESPACE: TH }, () => {})) && throws(() => spikeTokenFor({ PF_HARNESS_SPIKE_TOKEN: 'Z'.repeat(40), WFP_NAMESPACE: TH }, () => {})));
ok('#1481 B2 spikeTokenFor: a harness token outside a pfthrow- namespace is refused (default refuse)', throws(() => spikeTokenFor({ PF_HARNESS_SPIKE_TOKEN: 'ab'.repeat(24), WFP_NAMESPACE: 'wp-wfp' }, () => {})) && throws(() => spikeTokenFor({ PF_HARNESS_SPIKE_TOKEN: 'ab'.repeat(24) }, () => {})));
ok('#1481 B2 spikeTokenFor: the old PF_SPIKE_TOKEN name is ignored, so a leftover export from be-run.mjs gives a generated token', spikeTokenFor({ PF_SPIKE_TOKEN: 'ab'.repeat(24), WFP_NAMESPACE: 'wp-wfp' }) !== 'ab'.repeat(24));

ok('add --kind a <name> --hyperdrive <id> parses (approach A)', (() => { const a = parseArgs(['add', '--kind', 'a', 'astore', '--hyperdrive', 'abc123', '--placement', 'azure:westus2']); return a.kind === 'a' && a.name === 'astore' && a.hyperdrive === 'abc123'; })());
ok('add --kind a REQUIRES --hyperdrive (the onboarding config id)', throws(() => parseArgs(['add', '--kind', 'a', 'astore'])));
// #1063: --placement for kind a: required, a region or none.
ok('#1766 add --kind a parses with no --placement (it is derived, or required, once the Hyperdrive host is read)', parseArgs(['add', '--kind', 'a', 'astore', '--hyperdrive', 'abc123']).placement === undefined);
ok('#1063 add --kind a --placement azure:westus2 parses', parseArgs(['add', '--kind', 'a', 'astore', '--hyperdrive', 'abc123', '--placement', 'azure:westus2']).placement === 'azure:westus2');
ok('#1063 add --kind a --placement none parses (none on purpose)', parseArgs(['add', '--kind', 'a', 'astore', '--hyperdrive', 'abc123', '--placement', 'none']).placement === 'none');
ok('#1063 a bad --placement is refused', throws(() => parseArgs(['add', '--kind', 'a', 'astore', '--hyperdrive', 'abc123', '--placement', 'westus2'])));
ok('#1063 --placement on --kind wp is refused', throws(() => parseArgs(['add', '--kind', 'wp', 'blog', '--placement', 'azure:westus2'])));
ok('add --kind a accepts and parses --hyperdrive-sql-mode', (() => { const a = parseArgs(['add', '--kind', 'a', 'astore', '--hyperdrive', 'id', '--placement', 'none', '--hyperdrive-sql-mode', 'ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION']); return a.hyperdriveSqlMode === 'ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION'; })());
ok('add --kind a rejects a bad --hyperdrive-sql-mode (charset guard against injection)', throws(() => parseArgs(['add', '--kind', 'a', 'astore', '--hyperdrive', 'id', '--hyperdrive-sql-mode', 'DROP TABLE x; --'])));
ok('add rejects an unknown flag (a typo must fail loudly, not drop the value)', throws(() => parseArgs(['add', '--kind', 'wp', 'blog', '--bogus', 'x'])));
// One operator surface (#294): a workers.dev site with no SaaS zone is deploy/wfp/site's.
const ref = operatorSiteRefusal('add', 'blog', { WFP_SUBDOMAIN: 'sub' });
ok('add of a no-zone site is REFUSED and names WFP_SAAS_ZONE_ID and --edge cloudflare', typeof ref === 'string' && ref.includes('WFP_SAAS_ZONE_ID') && ref.includes('--edge cloudflare') && !ref.includes('deploy/') && ref.includes('Nothing was changed'));
ok('remove and list with no zone name the setting too', operatorSiteRefusal('remove', 'blog', { WFP_SUBDOMAIN: 'sub' }).startsWith('site remove: ') && operatorSiteRefusal('list', undefined, { WFP_SUBDOMAIN: 'sub' }).includes('WFP_SAAS_ZONE_ID'));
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
  ok('2306 F11: --provider azure on a host that is not an Azure MySQL host is refused', /disagrees/.test(await rej(() => resolveCliProvider(ctxFor('db.example.com'), parsed({ provider: 'azure' }), {})) || ''));
  ok('2306 F11: --provider azure on an Azure MySQL host is kept; nothing stated derives azure; planetscale on it is refused',
    await resolveCliProvider(ctxFor('srv1.mysql.database.azure.com'), parsed({ provider: 'azure' }), {}) === 'azure'
    && await resolveCliProvider(ctxFor('srv1.mysql.database.azure.com'), parsed(), {}) === 'azure'
    && /disagrees/.test(await rej(() => resolveCliProvider(ctxFor('srv1.mysql.database.azure.com'), parsed({ provider: 'planetscale' }), {})) || ''));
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

// --- #1766: cli add --kind a derives --placement (and says what it derived) ---
{
  const HD = 'd'.repeat(32);
  const hdFetch = (host) => async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ success: true, result: { id: HD, name: 'hd', origin: { scheme: 'mysql', host, database: 'd' }, caching: { disabled: true } } }) });
  const ctxFor = (host) => ({ acct: 'ACCT', token: 'TOK', fetchImpl: hdFetch(host) });
  const parsed = (extra = {}) => ({ cmd: 'add', kind: 'a', name: 'psite', hyperdrive: HD, ...extra });
  const rej = async (f) => { try { await f(); return null; } catch (e) { return e.message; } };
  const run = async (host, extra, env = {}) => { const logs = []; const r = await resolveCliKindA(ctxFor(host), parsed(extra), env, (m) => logs.push(m)); return { ...r, logs }; };
  const a = await run('us-east.connect.psdb.cloud');
  ok('1766: a PlanetScale us-east host gives provider planetscale AND placement aws:us-east-1 with no flag', a.provider === 'planetscale' && a.placement === 'aws:us-east-1');
  ok('1766: both derived values are printed', a.logs.some((l) => l.includes('provider planetscale')) && a.logs.some((l) => l.includes('--placement aws:us-east-1')));
  const g = await run('GCP-US-CENTRAL1.connect.psdb.cloud.');
  ok('1766: the host is normalised before the region lookup (case, trailing dot), and a GCP region maps to gcp:', g.placement === 'gcp:us-central1');
  const e1 = await run('us-east.connect.psdb.cloud', { placement: 'aws:eu-west-1' });
  ok('1766: an explicit --placement wins and nothing is derived for it', e1.placement === 'aws:eu-west-1' && !e1.logs.some((l) => l.includes('--placement')));
  const e2 = await run('us-east.connect.psdb.cloud', { placement: 'none' });
  ok('1766: --placement none stays none on purpose', e2.placement === 'none');
  const e3 = await run('us-east.connect.psdb.cloud', { provider: 'planetscale' });
  ok('1766: an explicit provider is not announced as derived', e3.provider === 'planetscale' && !e3.logs.some((l) => l.includes('provider planetscale')));
  for (const h of ['db.example.com', 'srv1.mysql.database.azure.com', 'us-east.connect.psdb.cloud.example.com', 'evil-psdb.cloud', 'connect.psdb.cloud', 'a.b.connect.psdb.cloud']) {
    const m = await rej(() => run(h, {}));
    ok(`1766: host ${h} gives no placement: the flag stays required, with today's message`, /add --kind a needs --placement <aws\|gcp\|azure>:<region>/.test(m || '') && /--placement none/.test(m || ''));
  }
  for (const h of ['aws.connect.psdb.cloud', 'mars-1.connect.psdb.cloud', 'aws-us-east-1-1.connect.psdb.cloud', 'constructor.connect.psdb.cloud']) {
    const m = await rej(() => run(h, {}));
    ok(`1766: PlanetScale host ${h} not in the region table: required, and the reason is given`, /needs --placement/.test(m || '') && /not in the placement table/.test(m || ''));
  }
  ok('1766: a provider that disagrees with the host is still refused (before any placement)', /disagrees/.test(await rej(() => run('us-east.connect.psdb.cloud', { provider: 'azure' })) || ''));
  ok('1766: resolveCliProvider alone never needs a placement (the #1722 callers)', await resolveCliProvider(ctxFor('db.example.com'), parsed(), {}) === undefined);
}

// pagefeather#3207: the 0/1/2/3 contract. A refusal before any write is exit code 2, never 1 (the API reads the code).
{
  const codeOf = (argv) => { try { parseArgs(argv); return null; } catch (e) { return e.exitCode; } };
  ok('3207: a switch with = (--delete-data=) is a refusal, exit 2', codeOf(['remove', 'blog', '--delete-data=', '--confirm', 'blog']) === 2 && codeOf(['remove', 'x', '--no-entry=1']) === 2);
  ok('3207: an unknown flag is a refusal, exit 2', codeOf(['remove', 'blog', '--bogus']) === 2 && codeOf(['add', '--kind', 'wp', 'blog', '--bogus']) === 2);
  ok('3207: a bad or missing name is a refusal, exit 2', codeOf(['remove', 'Bad_Name']) === 2 && codeOf(['remove']) === 2 && codeOf(['add', '--kind', 'wp', 'Bad_Name']) === 2 && codeOf(['update', 'Bad_Name']) === 2);
  ok('3207: a bad usage (unknown command, list with an argument, bad hostname use) is exit 2', codeOf(['frobnicate']) === 2 && codeOf(['list', 'x']) === 2 && codeOf(['hostname', 'add', 'blog']) === 2);
  ok('3207: a bad value (--placement, --compat-date, --compat-flags, --kind) is exit 2', codeOf(['update', 'acme', '--placement', 'mars']) === 2 && codeOf(['update', 'acme', '--compat-date', '2025-02-31']) === 2 && codeOf(['update', 'acme', '--compat-flags', '']) === 2 && codeOf(['add', '--kind', 'db', 'x']) === 2);
  ok('3207: --keep-data still parses (the refusal is the remove, with the plan)', parseArgs(['remove', 'blog', '--keep-data']).keepData === true);
}

console.log(fail === 0 ? `all passed (${pass})` : `${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
