// #1721: the provider-capabilities table and the sql_mode allowlist (provider-caps.mjs), and the doors that read them in
// deploy/provision: aVars, aBindings, aCacheInputs, cli.mjs parseArgs, server-config.mjs parseOperatorApproachA.
// One table: planetscale gives the mode and turns versions off; a provider is looked up in a Map, so `__proto__` and
// `constructor` are not providers; a mode is a list of NAMES, so NO_BACKSLASH_ESCAPES, ANSI_QUOTES and PIPES_AS_CONCAT
// are refused where the old character class passed them.
//   node deploy/provision/tests/provider-caps-test.mjs
import { readFileSync } from 'node:fs';
import { ALLOWED_SQL_MODES, PROVIDER_CAPS, WP_SQL_MODE, providerCaps, providerSqlMode, sqlModeOk, providerFromHost, resolveProvider, managedMysqlOrigin } from '../provider-caps.mjs';
import { aVars, aBindings, aCacheInputs } from '../wp-site-config.mjs';
import { parseArgs } from '../cli.mjs';
import { parseOperatorApproachA } from '../server-config.mjs';
import { providerSqlMode as onboardMode, WP_SQL_MODE as onboardWp } from '../../onboard/hyperdrive.mjs';

let pass = 0, fail = 0;
const ok = (n, c) => { if (c) { pass++; console.log('PASS', n); } else { fail++; console.log('FAIL', n); } };
const throws = (f) => { try { f(); return false; } catch { return true; } };
const varsOf = (o) => Object.fromEntries(aVars({ siteOrigin: 'https://x.example', ...o }).map((v) => [v.name, v.text]));

// 1. the table
ok('planetscale: the WordPress mode, no triggers', providerCaps('planetscale').sqlMode === WP_SQL_MODE && providerCaps('planetscale').triggers === false);
ok('WP_SQL_MODE is the measured pair', WP_SQL_MODE === 'ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION');
ok('azure, vultr, external: no mode, triggers on', ['azure', 'vultr', 'external'].every((p) => providerCaps(p).sqlMode === '' && providerCaps(p).triggers === true));
ok('onboard reads the SAME table (providerSqlMode, WP_SQL_MODE re-exported)', onboardMode('planetscale') === WP_SQL_MODE && onboardWp === WP_SQL_MODE && onboardMode('azure') === '' && providerSqlMode('vultr') === '');
ok('the table is a Map (a plain object would answer for constructor)', PROVIDER_CAPS instanceof Map);
for (const p of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf', 'PlanetScale', 'planetscale ', '', ' ', ['planetscale'], { toString: () => 'planetscale' }, 'x'.repeat(10240), null, undefined, 1]) {
  ok(`provider ${typeof p === 'string' ? JSON.stringify(p.slice(0, 20)) : Object.prototype.toString.call(p)} is not a provider`, providerCaps(p) === null);
}
ok('an unknown provider has no mode (never a default)', providerSqlMode('__proto__') === '');
// the frozen entries cannot be edited by a caller
const caps = providerCaps('planetscale'); try { caps.triggers = true; } catch { /* strict mode throws */ }
ok('a capability entry cannot be changed by a caller', providerCaps('planetscale').triggers === false);

const managedCa = '01234567-89ab-cdef-0123-456789abcdef';
const cloudSql = (host) => managedMysqlOrigin('gcp', host, '3306', managedCa);
ok('Cloud SQL DNS origins verify the server identity', cloudSql('mysql.example.com').mtls.sslmode === 'VERIFY_IDENTITY');
ok('Cloud SQL dotted-decimal IPv4 origins verify the instance CA', cloudSql('203.0.113.10').mtls.sslmode === 'VERIFY_CA');
for (const host of ['127.0.0.1', '10.0.0.5', '169.254.169.254', '0x7f.1', '0177.0.0.1', '127.1', '2130706433', '172.16.0.1', '192.168.0.1']) {
  ok(`Cloud SQL refuses a local or non-canonical IP: ${host}`, throws(() => cloudSql(host)));
}

// 2. the allowlist
ok('the PlanetScale mode passes', sqlModeOk(WP_SQL_MODE));
ok('empty passes (no mode)', sqlModeOk(''));
ok('every allowed name passes alone and all together', ALLOWED_SQL_MODES.every((m) => sqlModeOk(m)) && sqlModeOk(ALLOWED_SQL_MODES.join(',')));
for (const m of ['NO_BACKSLASH_ESCAPES', 'ANSI_QUOTES', 'PIPES_AS_CONCAT', 'ANSI', 'IGNORE_SPACE', 'HIGH_NOT_PRECEDENCE', 'NO_ZERO_DATE,NO_BACKSLASH_ESCAPES',
  'ANSI_QUOTES,NO_ZERO_DATE', "A'B", 'A"B', 'NO_ZERO_DATE NO_ZERO_DATE', 'no_zero_date', 'NO_ZERO_DATE,', ',NO_ZERO_DATE', 'NO_ZERO_DATE,,NO_ENGINE_SUBSTITUTION',
  'NO_ZERO_DATE,NO_ZERO_DATE', 'NO_ZERO_DATE\nANSI_QUOTES', 'NO_ZERO_DATE\n', 'DROP TABLE x; --', 'A'.repeat(500), null, undefined, 5, ['NO_ZERO_DATE']]) {
  ok(`refused: ${JSON.stringify(typeof m === 'string' ? m.slice(0, 40) : m)}`, sqlModeOk(m) === false);
}
ok('the three string-literal modes are not on the list', !['NO_BACKSLASH_ESCAPES', 'ANSI_QUOTES', 'PIPES_AS_CONCAT'].some((m) => ALLOWED_SQL_MODES.includes(m)));
// a reachable world where the OLD class passes and the list refuses (the instrument can go red)
ok('the old [A-Za-z_,]* class passed NO_BACKSLASH_ESCAPES, the list does not', /^[A-Za-z_,]*$/.test('NO_BACKSLASH_ESCAPES') && !sqlModeOk('NO_BACKSLASH_ESCAPES'));

// 3. aVars: derive from the provider
let v = varsOf({ provider: 'planetscale' });
ok('aVars planetscale: the mode is derived, versions off', v.HYPERDRIVE_SQL_MODE === WP_SQL_MODE && !('OBJECT_CACHE_VERSIONS' in v));
v = varsOf({});
ok('aVars with no provider: versions on (the #296 default), the WordPress mode (#4514)', v.OBJECT_CACHE_VERSIONS === 'on' && v.HYPERDRIVE_SQL_MODE === WP_SQL_MODE);
v = varsOf({ provider: 'azure' });
ok('aVars azure: versions on, the WordPress mode (#4514)', v.OBJECT_CACHE_VERSIONS === 'on' && v.HYPERDRIVE_SQL_MODE === WP_SQL_MODE);
v = varsOf({ provider: 'planetscale', hyperdriveSqlMode: 'STRICT_TRANS_TABLES' });
ok('aVars: a mode the caller sets wins over the provider\'s', v.HYPERDRIVE_SQL_MODE === 'STRICT_TRANS_TABLES');
ok('aVars planetscale + objectCacheVersions true is refused', throws(() => varsOf({ provider: 'planetscale', objectCacheVersions: true })));
v = varsOf({ provider: 'planetscale', objectCacheVersions: false });
ok('aVars planetscale + objectCacheVersions false is fine', !('OBJECT_CACHE_VERSIONS' in v));
v = varsOf({ objectCacheVersions: false });
ok('aVars: an explicit false still turns versions off with no provider', !('OBJECT_CACHE_VERSIONS' in v));
for (const p of ['__proto__', 'constructor', 'PlanetScale', 'nope', ['planetscale'], {}]) ok(`aVars refuses provider ${JSON.stringify(p)}`, throws(() => varsOf({ provider: p })));
for (const m of ['NO_BACKSLASH_ESCAPES', 'ANSI_QUOTES', 'PIPES_AS_CONCAT', "x'y", 'A\nB', 'DROP TABLE x; --']) ok(`aVars refuses mode ${JSON.stringify(m)}`, throws(() => varsOf({ hyperdriveSqlMode: m })));
ok('aVars refuses a bad mode even with a provider', throws(() => varsOf({ provider: 'planetscale', hyperdriveSqlMode: 'ANSI_QUOTES' })));
// #4514: a NEW approach A site gets the WordPress mode for every provider and for none; an explicit mode wins, an empty one too
const modeOf = (o) => aBindings({ mediaBucket: 'b', hyperdriveId: 'HD', siteOrigin: 'https://x.example', ...o }).find((x) => x.name === 'HYPERDRIVE_SQL_MODE')?.text;
for (const p of [undefined, null, ...PROVIDER_CAPS.keys()]) ok(`#4514 aBindings provider ${p}: the WordPress mode`, modeOf({ provider: p }) === WP_SQL_MODE);
for (const p of [undefined, ...PROVIDER_CAPS.keys()]) {
  ok(`#4514 aBindings provider ${p}: an explicit mode wins`, modeOf({ provider: p, hyperdriveSqlMode: 'NO_ENGINE_SUBSTITUTION' }) === 'NO_ENGINE_SUBSTITUTION');
  ok(`#4514 aBindings provider ${p}: an explicit empty mode gives no binding`, modeOf({ provider: p, hyperdriveSqlMode: '' }) === undefined);
}
ok('#4514 aBindings: undefined and null are "not given"', modeOf({ hyperdriveSqlMode: undefined }) === WP_SQL_MODE && modeOf({ hyperdriveSqlMode: null }) === WP_SQL_MODE);
// aBindings carries the provider
const b = aBindings({ mediaBucket: 'b', hyperdriveId: 'HD', siteOrigin: 'https://x.example', provider: 'planetscale' });
ok('aBindings planetscale: the mode binding, no versions binding', b.some((x) => x.name === 'HYPERDRIVE_SQL_MODE' && x.text === WP_SQL_MODE) && !b.some((x) => x.name === 'OBJECT_CACHE_VERSIONS'));
ok('aBindings refuses an unknown provider', throws(() => aBindings({ mediaBucket: 'b', hyperdriveId: 'HD', siteOrigin: 'https://x.example', provider: 'constructor' })));

// 4. aCacheInputs: unset is derived, not forced on
ok('aCacheInputs unset: undefined (aVars derives it)', aCacheInputs({}).objectCacheVersions === undefined && aCacheInputs({ OBJECT_CACHE_VERSIONS: '' }).objectCacheVersions === undefined);
ok('aCacheInputs 0 and 1 are explicit', aCacheInputs({ OBJECT_CACHE_VERSIONS: '0' }).objectCacheVersions === false && aCacheInputs({ OBJECT_CACHE_VERSIONS: '1' }).objectCacheVersions === true);
const viaEnv = (env, provider) => aBindings({ mediaBucket: 'b', hyperdriveId: 'HD', siteOrigin: 'https://x.example', provider, ...aCacheInputs(env) });
ok('env path, planetscale, nothing set: versions off', !viaEnv({}, 'planetscale').some((x) => x.name === 'OBJECT_CACHE_VERSIONS'));
ok('env path, planetscale, OBJECT_CACHE_VERSIONS=1: refused', throws(() => viaEnv({ OBJECT_CACHE_VERSIONS: '1' }, 'planetscale')));
ok('env path, no provider, nothing set: versions on', viaEnv({}, undefined).some((x) => x.name === 'OBJECT_CACHE_VERSIONS'));

// 5. cli.mjs and the provisioning Worker use the same allowlist
const add = (...a) => parseArgs(['add', '--kind', 'a', 'astore', '--hyperdrive', 'id', '--placement', 'none', ...a]);
ok('cli: --hyperdrive-sql-mode takes the PlanetScale mode', add('--hyperdrive-sql-mode', WP_SQL_MODE).hyperdriveSqlMode === WP_SQL_MODE);
for (const m of ['NO_BACKSLASH_ESCAPES', 'ANSI_QUOTES', 'PIPES_AS_CONCAT']) ok(`cli: --hyperdrive-sql-mode ${m} is refused`, throws(() => add('--hyperdrive-sql-mode', m)));
ok('cli: --provider planetscale is parsed', add('--provider', 'planetscale').provider === 'planetscale');
for (const p of ['__proto__', 'constructor', 'nope']) ok(`cli: --provider ${p} is refused`, throws(() => add('--provider', p)));
const HDID = '0123456789abcdef0123456789abcdef';
const pathA = (m) => parseOperatorApproachA({ database: HDID, placement: 'none', hyperdriveSqlMode: m }, 'x');
ok('Path A: the PlanetScale mode passes', pathA(WP_SQL_MODE).hyperdriveSqlMode === WP_SQL_MODE);
for (const m of ['NO_BACKSLASH_ESCAPES', 'ANSI_QUOTES', 'PIPES_AS_CONCAT', 'A\nB', "A'B", 'NO_ZERO_DATE ANSI']) ok(`Path A: hyperdriveSqlMode ${JSON.stringify(m)} is refused`, throws(() => pathA(m)));
ok('#4514 Path A: an explicit empty mode stays empty', pathA('').hyperdriveSqlMode === '');
ok('#4514 cli: --hyperdrive-sql-mode with an empty value stays empty', add('--hyperdrive-sql-mode', '').hyperdriveSqlMode === '');
ok('Path A: a non-string mode is refused', throws(() => pathA(['NO_ZERO_DATE'])) && throws(() => pathA({})) && throws(() => pathA(5)));
const sc = readFileSync(new URL('../server-config.mjs', import.meta.url), 'utf8');
ok('server-config.mjs (Path A) no longer carries the character class', !/\[A-Za-z_,\]\*/.test(sc) && /sqlModeOk\(body\.hyperdriveSqlMode\)/.test(sc));
const cl = readFileSync(new URL('../cli.mjs', import.meta.url), 'utf8');
ok('cli.mjs no longer carries the character class', !/\[A-Za-z_,\]\*/.test(cl));
ok('cli.mjs passes provider into aBindings', /provider: parsed\.provider \|\| env\.HYPERDRIVE_PROVIDER/.test(cl));

// #1722: a provider from the Hyperdrive origin host, and the stated/host cross-check
ok('1722: x.connect.psdb.cloud is planetscale', providerFromHost('aws-us-east-1-1.connect.psdb.cloud') === 'planetscale');
for (const h of ['connect.psdb.cloud', '.connect.psdb.cloud', 'evil-psdb.cloud', 'xconnect.psdb.cloud', 'a-connect.psdb.cloud', 'a.connect.psdb.cloud.example.com', 'a.connect.psdb.cloud..', 'a.connect.psdb.cloud/x', 'a b.connect.psdb.cloud', 'a\nb.connect.psdb.cloud', 'a.connect.psdb.cloud\u0000', '', null, undefined, 5, ['a.connect.psdb.cloud'], 'a'.repeat(300) + '.connect.psdb.cloud']) {
  ok(`1722: host ${JSON.stringify(h)} is not a provider host`, providerFromHost(h) === null);
}
// #1753: a capital, one trailing dot, or white space around the host is still a PlanetScale host (and the cross-check applies)
for (const h of ['US-EAST.connect.psdb.cloud', 'us-east.connect.psdb.cloud.', ' us-east.connect.psdb.cloud ', 'A.CONNECT.PSDB.CLOUD', 'a.connect.psdb.cloud\n', '\tUs-East.Connect.PSDB.cloud.\n']) {
  ok(`1753: host ${JSON.stringify(h)} is planetscale`, providerFromHost(h) === 'planetscale');
  ok(`1753: host ${JSON.stringify(h)}: stated azure is refused, nothing stated resolves`, throws(() => resolveProvider('azure', h)) && resolveProvider(undefined, h) === 'planetscale');
}
const MALFORMED_HOSTS = ['ｕs-east.connect.psdb.cloud', 'us-east。connect。psdb。cloud', 'us-east．connect．psdb．cloud', 'us-east.connect.psdb.cloud​', 'us-east.connect.psdb.cloud..', 'us-east.connect.psdb.cloud. .', 'us-east.connect.psdb.cloud .', 'us-east .connect.psdb.cloud', 'us-east\t.connect.psdb.cloud', 'us-east.connect.psdb.cloud\u0000', 'us-east\u0000.connect.psdb.cloud', 'us-east.connect.psdb.cloud:3306', 'us-east%2Econnect.psdb.cloud', 'us-east.connect.psdb.cloud%20', 'mysql://us-east.connect.psdb.cloud', 'u@us-east.connect.psdb.cloud', '[us-east.connect.psdb.cloud]', 'us-east.connect.psdb.cloud\u0085', 'us_east.connect.psdb.cloud', 'a'.repeat(300) + '.connect.psdb.cloud', '.connect.psdb.cloud', 'us-east..connect.psdb.cloud'];
// #1753: a malformed host is REFUSED, never read as "not known" (every stated provider, and nothing stated)
for (const h of MALFORMED_HOSTS) {
  const label = JSON.stringify(h.length > 60 ? h.slice(0, 20) + '...' + h.length : h);
  ok(`1753: malformed host ${label} is refused: stated azure, vultr, external, planetscale and nothing stated`,
    ['azure', 'vultr', 'external', 'planetscale', undefined, '', null].every((st) => throws(() => resolveProvider(st, h))));
}
ok('1753: 300 spaces after a plain PlanetScale host are trimmed: planetscale (length is judged after the trim)', providerFromHost('us-east.connect.psdb.cloud' + ' '.repeat(300)) === 'planetscale' && throws(() => resolveProvider('azure', 'us-east.connect.psdb.cloud' + ' '.repeat(300))));
for (const [host, code] of [
  ['invalid host.example', 'MALFORMED_HYPERDRIVE_HOST'],
  ['sql.example.com', 'HYPERDRIVE_PROVIDER_MISMATCH'],
]) {
  let error;
  try { resolveProvider('planetscale', host); } catch (e) { error = e; }
  ok(`2826: ${code} is a stable refusal code`, error?.code === code);
}
ok('1753: the refusal text holds no host', (() => { try { resolveProvider('azure', 'secret-host\u200b.example.com'); } catch (e) { return !/secret|example/.test(e.message) && /not in plain form/.test(e.message); } return false; })());
ok('1753: an empty or non-string host is "not known", not a refusal', resolveProvider(undefined, '') === undefined && resolveProvider('azure', '') === 'azure' && resolveProvider(undefined, undefined) === undefined && resolveProvider('azure', null) === 'azure' && resolveProvider(undefined, 5) === undefined);
const PSH = 'x.connect.psdb.cloud';
ok('1722: resolve: nothing stated, PlanetScale host -> planetscale', resolveProvider(undefined, PSH) === 'planetscale' && resolveProvider('', PSH) === 'planetscale' && resolveProvider(null, PSH) === 'planetscale');
ok('1722: resolve: nothing stated, unknown host -> undefined', resolveProvider(undefined, 'db.example.com') === undefined);
ok('1722: resolve: agreeing', resolveProvider('planetscale', PSH) === 'planetscale' && resolveProvider('azure', 'x.mysql.database.azure.com') === 'azure' && resolveProvider('external', 'db.example.com') === 'external');
const RDS = 'wp.abc123.us-east-1.rds.amazonaws.com';
const AURORA = 'wp.cluster-abc123.us-east-1.rds.amazonaws.com';
const READER = 'wp.cluster-ro-abc123.us-east-1.rds.amazonaws.com';
ok('AWS MySQL and Aurora writer endpoints resolve to aws', [RDS, AURORA].every((host) => resolveProvider(undefined, host) === 'aws' && resolveProvider('aws', host) === 'aws'));
ok('AWS supports the versions triggers and uses the server SQL mode', providerCaps('aws')?.triggers === true && providerSqlMode('aws') === '');
ok('AWS reader and custom cluster endpoints are refused', [READER, 'wp.cluster-custom-abc123.us-east-1.rds.amazonaws.com'].every((host) => throws(() => resolveProvider('aws', host))));
ok('AWS stated on another host is refused, including lookalike suffixes', ['db.example.com', RDS + '.example.com'].every((host) => throws(() => resolveProvider('aws', host))));
ok('AWS origin remains usable by an existing external provider selection', resolveProvider('external', RDS) === 'external');
// #2306 (ernst F11): the Azure MySQL suffix is in the table, matched exactly with its leading dot, both directions.
const AZH = 'srv1.mysql.database.azure.com';
ok('2306 F11: an Azure host is azure, with nothing stated and with azure stated', providerFromHost(AZH) === 'azure' && resolveProvider(undefined, AZH) === 'azure' && resolveProvider('azure', AZH) === 'azure');
ok('2306 F11: planetscale stated on an Azure host is refused', throws(() => resolveProvider('planetscale', AZH)));
ok('2306 F11: azure stated on a PlanetScale host, and on a plain non-Azure host, is refused', throws(() => resolveProvider('azure', PSH)) && throws(() => resolveProvider('azure', 'db.example.com')));
ok('2306 F11: external or vultr stated on an Azure host: external is kept (same capabilities), vultr is refused', resolveProvider('external', AZH) === 'external' && throws(() => resolveProvider('vultr', AZH)));
for (const h of ['mysql.database.azure.com', '.mysql.database.azure.com', 'x.mysql.database.azure.com.example.com', 'evil-mysql.database.azure.com', 'xmysql.database.azure.com', 'a.mysql.database.azure.com..', 'x.mysql.database.azure.com/x']) {
  ok(`2306 F11: look-alike ${JSON.stringify(h)} is not Azure`, providerFromHost(h) === null);
}
for (const h of ['SRV1.MYSQL.DATABASE.AZURE.COM', 'srv1.mysql.database.azure.com.', ' srv1.mysql.database.azure.com\n']) {
  ok(`2306 F11: ${JSON.stringify(h)} is azure after the same normalising`, providerFromHost(h) === 'azure' && throws(() => resolveProvider('planetscale', h)));
}
ok('2306 F11: the azure refusal text holds no host', (() => { try { resolveProvider('azure', 'secret-db.example.com'); } catch (e) { return !/secret|example/.test(e.message) && /not an Azure MySQL host/.test(e.message); } return false; })());
ok('1722: resolve: disagreeing is refused both ways', throws(() => resolveProvider('azure', PSH)) && throws(() => resolveProvider('planetscale', 'db.example.com')));
for (const p of ['__proto__', 'constructor', 'PlanetScale', 5, ['planetscale'], {}, true]) ok(`1722: resolve: stated ${JSON.stringify(p)} is refused`, throws(() => resolveProvider(p, PSH)));

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
