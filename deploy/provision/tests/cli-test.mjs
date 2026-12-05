// Offline test of the CLI arg parsing (#154 stage 2). Pure, no IO.
import assert from 'node:assert';
import { parseArgs, genSecret, operatorSiteRefusal, spikeTokenFor } from '../cli.mjs';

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
console.log(fail === 0 ? `all passed (${pass})` : `${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
