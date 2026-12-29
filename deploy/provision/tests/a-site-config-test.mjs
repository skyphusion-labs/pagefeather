// Drift guard (#241): the provisioning path for an "approach A" site (#218) must
// deploy the SAME binding + var set as the authoritative generator, which for
// approach A is the b2-wordpress spike's wrangler.toml [env.a-paid-lean] (lean
// MySQL client, object cache + L2 KV, lazy nodes, opcache). This test reads that
// block and checks the shared wp-site-config.mjs (aVars / aBindings) against it,
// so a change to the spike that is not mirrored here fails CI WITHOUT a live
// deploy. It is the approach-A parallel of wp-site-config-test.mjs (b-dosql vs
// lib.sh render_user).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { aVars, aBindings, mediaBucketName, ocKvNamespaceName } from '../wp-site-config.mjs';
import { providerCaps, providerFromHost } from '../provider-caps.mjs';

let pass = 0, fail = 0;
const ok = (n, c) => { if (c) { pass++; console.log('PASS', n); } else { fail++; console.log('FAIL', n); } };
const throws = (fn) => { try { fn(); return false; } catch { return true; } };

// The authoritative approach-A env: the [env.a-paid-lean] block of the spike
// wrangler, sliced to the next env table.
const here = dirname(fileURLToPath(import.meta.url));
const toml = readFileSync(join(here, '../../../runtime/wrangler.toml'), 'utf8');
const start = toml.indexOf('[env.a-paid-lean]');
const end = toml.indexOf('[env.a-paid-do-lean]');
const aLean = start >= 0 && end > start ? toml.slice(start, end) : '';
ok('the [env.a-paid-lean] block was found in the spike wrangler (the instrument can read its source)', aLean.length > 0);

const b = aBindings({ mediaBucket: mediaBucketName('alean'), hyperdriveId: 'HDID', siteOrigin: 'https://alean.skyphusionwp.dev' });
const byType = (t) => b.filter((x) => x.type === t);
const varOf = (n) => byType('plain_text').find((x) => x.name === n);

// 1. The static approach-A vars match [env.a-paid-lean] byte for byte (the values
// that are not per-site). SITE_ORIGIN is per-site, so only its presence is checked.
ok('PHP_ENV carries USE_ZEND_ALLOC off AND the WP table prefix, matching a-paid-lean',
  varOf('PHP_ENV').text === '{"USE_ZEND_ALLOC":"0","WP_TABLE_PREFIX":"wp_"}' &&
  aLean.includes('PHP_ENV = \'{"USE_ZEND_ALLOC":"0","WP_TABLE_PREFIX":"wp_"}\''));
ok('OBJECT_CACHE = on matches a-paid-lean', varOf('OBJECT_CACHE').text === 'on' && aLean.includes('OBJECT_CACHE = "on"'));
ok('OBJECT_CACHE_GROUPS matches a-paid-lean, without options (#491) or terms (#494)', varOf('OBJECT_CACHE_GROUPS').text === 'theme_json' && aLean.includes('OBJECT_CACHE_GROUPS = "theme_json"'));
ok('OBJECT_CACHE_TTL matches a-paid-lean', varOf('OBJECT_CACHE_TTL').text === '10' && aLean.includes('OBJECT_CACHE_TTL = "10"'));
// #1078: the KV L2 is OFF by default on approach A. Measured on cf759hl (Hyperdrive, westus2): a KV miss about 95 to 125 ms
// (a cold or absent key at the central store), a hit about 6 to 8 ms, a Hyperdrive query about 12 ms; any options write renames
// every options key, so after a write each isolate pays a cold KV read per key. A list page took 14 to 17 s with L2 on and
// 3.9 to 4.9 s with it off.
ok('OBJECT_CACHE_L2 = off by default (#1078), matching a-paid-lean', varOf('OBJECT_CACHE_L2').text === 'off' && aLean.includes('OBJECT_CACHE_L2 = "off"'));
ok('LAZY_NODES = on matches a-paid-lean', varOf('LAZY_NODES').text === 'on' && aLean.includes('LAZY_NODES = "on"'));
ok('LAZY_CACHE_MB matches a-paid-lean', varOf('LAZY_CACHE_MB').text === '4' && aLean.includes('LAZY_CACHE_MB = "4"'));
ok('SITE_ORIGIN is emitted (WP_HOME correctness, issue #33)', !!varOf('SITE_ORIGIN'));

// 2. The resource bindings match a-paid-lean.
ok('HYPERDRIVE binding is emitted with the given config id ([[hyperdrive]] binding = "HYPERDRIVE")',
  byType('hyperdrive').some((x) => x.name === 'HYPERDRIVE' && x.id === 'HDID') && /binding = "HYPERDRIVE"/.test(aLean));
ok('MEDIA r2_bucket is the site own bucket wp-wfp-<name>-media',
  byType('r2_bucket').some((x) => x.name === 'MEDIA' && x.bucket_name === 'wp-wfp-alean-media') && aLean.includes('binding = "MEDIA"'));
ok('IMAGES binding matches a-paid-lean ([images] binding = "IMAGES")',
  byType('images').some((x) => x.name === 'IMAGES') && /\[env\.a-paid-lean\.images\]\s*\n\s*binding = "IMAGES"/.test(aLean));
ok('OC_KV kv_namespace is emitted (the object-cache L2 store)',
  byType('kv_namespace').some((x) => x.name === 'OC_KV') && aLean.includes('binding = "OC_KV"'));
ok('EMAIL send_email is emitted', byType('send_email').some((x) => x.name === 'EMAIL') && aLean.includes('send_email'));

// 3. The DEFINING difference from b-dosql: approach A runs PHP in the WORKER, so
// there is NO Durable Object and NO SQLite database var. These negatives are the
// whole reason kind 'a' needs its own binding set.
ok('approach A binds NO PHP_RUNTIME durable object (PHP runs in the Worker)', byType('durable_object_namespace').length === 0);
ok('approach A sets NO PHP_IN_DO var (not the DO engine)', !varOf('PHP_IN_DO'));
ok('approach A sets NO DB_IN_DO var (the database is external MySQL, not the object SQLite)', !varOf('DB_IN_DO'));
ok('a-paid-lean itself declares no PHP_IN_DO / DB_IN_DO (so the negatives above are faithful to the source)',
  !aLean.includes('PHP_IN_DO = ') && !aLean.includes('DB_IN_DO = '));

// 4. HYPERDRIVE_SQL_MODE: the WordPress mode by default (#4514: the MySQL 8 default sql_mode refuses the WordPress
// tables), none only for an explicit empty value, and validated.
ok('HYPERDRIVE_SQL_MODE is the WordPress mode by default (#4514)', aVars({ siteOrigin: 'https://x' }).some((v) => v.name === 'HYPERDRIVE_SQL_MODE' && v.text === 'ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION'));
ok('HYPERDRIVE_SQL_MODE omitted for an explicit empty value (#4514)', !aVars({ siteOrigin: 'https://x', hyperdriveSqlMode: '' }).some((v) => v.name === 'HYPERDRIVE_SQL_MODE'));
ok('HYPERDRIVE_SQL_MODE carried when set (strict backend)',
  aVars({ siteOrigin: 'https://x', hyperdriveSqlMode: 'ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION' })
    .some((v) => v.name === 'HYPERDRIVE_SQL_MODE' && v.text === 'ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION'));
ok('HYPERDRIVE_SQL_MODE rejects a value outside index.js charset [A-Za-z_,]* (injection guard)',
  throws(() => aVars({ siteOrigin: 'https://x', hyperdriveSqlMode: 'DROP TABLE x; --' })));

// 5. Required inputs: the two pieces that are NOT derivable (the Hyperdrive config
// id from onboarding, and the media bucket) are required; siteOrigin is required
// in aVars; MAIL_FROM is optional.
ok('aVars requires siteOrigin', throws(() => aVars({})));
ok('aBindings requires mediaBucket', throws(() => aBindings({ hyperdriveId: 'HDID', siteOrigin: 'https://x' })));
ok('aBindings requires hyperdriveId (the onboarding config id)', throws(() => aBindings({ mediaBucket: 'm', siteOrigin: 'https://x' })));
ok('MAIL_FROM omitted by default', !aVars({ siteOrigin: 'https://x' }).some((v) => v.name === 'MAIL_FROM'));
ok('MAIL_FROM set to the base sender when provided (the #186 rule, approach A too)',
  aVars({ siteOrigin: 'https://x', mailFrom: 'wordpress@skyphusionwp.dev', mailFromName: 'alean' })
    .some((v) => v.name === 'MAIL_FROM' && v.text === 'wordpress@skyphusionwp.dev'));

// 6. OC_KV namespace title is the one name the create and the id lookup share.
ok('ocKvNamespaceName is wp-wfp-<name>-oc (the reserved wp-wfp- prefix)', ocKvNamespaceName('alean') === 'wp-wfp-alean-oc');

// 7. The OC_KV binding carries no namespace_id by default (the core injects it
// after creating the namespace), but accepts one on a re-provision.
ok('OC_KV binding has NO namespace_id by default (injected by the core)',
  !byType('kv_namespace').find((x) => x.name === 'OC_KV').namespace_id);
ok('OC_KV binding carries namespace_id when the caller already knows it',
  aBindings({ mediaBucket: 'm', hyperdriveId: 'HDID', siteOrigin: 'https://x', ocKvNamespaceId: 'OCKVID' })
    .some((x) => x.type === 'kv_namespace' && x.name === 'OC_KV' && x.namespace_id === 'OCKVID'));

// 8. Negative control: the instrument can FAIL. A var the spike does NOT carry is
// absent, so the exact-match checks above are discriminating.
ok('negative control: a-paid-lean does not carry a bogus var name', !aLean.includes('NOT_A_REAL_VAR ='));
ok('negative control: a-paid-lean does not set OBJECT_CACHE = off', !aLean.includes('OBJECT_CACHE = "off"'));

// #697, #296: WooCommerce HPOS Data Caching for approach A, ON by default (the step 3 series); an explicit false is off.
{
  const plain = aVars({ siteOrigin: 'https://x' });
  ok('aVars: WOO_HPOS_CACHE=on by default (#296)', plain.some((b) => b.type === 'plain_text' && b.name === 'WOO_HPOS_CACHE' && b.text === 'on'));
  ok('aVars: wooHposCache false renders none', !aVars({ siteOrigin: 'https://x', wooHposCache: false }).some((b) => b.name === 'WOO_HPOS_CACHE'));
  const on = aVars({ siteOrigin: 'https://x', wooHposCache: true });
  ok('aVars: wooHposCache true renders WOO_HPOS_CACHE=on', on.some((b) => b.type === 'plain_text' && b.name === 'WOO_HPOS_CACHE' && b.text === 'on'));
  ok('aVars: a value that is not a boolean is refused', (() => { try { aVars({ siteOrigin: 'https://x', wooHposCache: 'yes' }); return false; } catch { return true; } })());
}

// #1078: OBJECT_CACHE_L2 is a real knob on approach A (it was hard-coded on): objectCacheL2 true turns the KV L2 on, anything
// but a boolean throws, and deploy.sh's OBJECT_CACHE_L2=1 reaches it through a-vars-toml.mjs.
{
  const on = aVars({ siteOrigin: 'https://x', objectCacheL2: true }).find((v) => v.name === 'OBJECT_CACHE_L2');
  ok('#1078: objectCacheL2 true renders OBJECT_CACHE_L2 = on', on && on.text === 'on');
  let threw = false;
  try { aVars({ siteOrigin: 'https://x', objectCacheL2: 'on' }); } catch { threw = true; }
  ok('#1078: a non-boolean objectCacheL2 throws', threw);
  const { execFileSync } = await import('node:child_process');
  const toml = (env) => execFileSync(process.execPath, [new URL('../a-vars-toml.mjs', import.meta.url).pathname, 'vars'], { env: { ...process.env, SITE_ORIGIN: 'https://x', ...env } }).toString();
  ok('#1078: deploy.sh default (OBJECT_CACHE_L2 unset) renders off', /^OBJECT_CACHE_L2 = "off"$/m.test(toml({ OBJECT_CACHE_L2: '' })));
  ok('#1078: deploy.sh OBJECT_CACHE_L2=1 renders on', /^OBJECT_CACHE_L2 = "on"$/m.test(toml({ OBJECT_CACHE_L2: '1' })));
}

// skyphusion-labs/pagefeather#2307: the versions cache is on for Azure; only a provider with no triggers turns it off.
{
  const has = (o) => aVars({ siteOrigin: 'https://x', ...o }).some((v) => v.name === 'OBJECT_CACHE_VERSIONS' && v.text === 'on');
  ok('#2307: provider azure keeps OBJECT_CACHE_VERSIONS on', has({ provider: 'azure' }));
  ok('#2307: no provider at all keeps it on', has({}));
  ok('#2306: an Azure host names the azure provider, which keeps it on', providerFromHost('wpref.mysql.database.azure.com') === 'azure' && has({ provider: providerFromHost('wpref.mysql.database.azure.com') }));
  ok('#2307: planetscale turns it off', !has({ provider: 'planetscale' }));
  ok('#2307: an explicit true on planetscale is refused', throws(() => aVars({ siteOrigin: 'https://x', provider: 'planetscale', objectCacheVersions: true })));
  ok('#2307: azure can make the versions triggers (the provider table says so)', providerCaps('azure').triggers === true && providerCaps('planetscale').triggers === false);
  ok('#2307: the removed objectCacheSeqlock input renders no OBJECT_CACHE_SEQLOCK var', !aVars({ siteOrigin: 'https://x', objectCacheSeqlock: true }).some((v) => v.name === 'OBJECT_CACHE_SEQLOCK'));
}

console.log(fail === 0 ? `all passed (${pass})` : `${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
