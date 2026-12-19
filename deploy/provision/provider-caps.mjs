// The ONE provider-capabilities table (#1721) and the ONE sql_mode allowlist, for every door that
// takes a provider or a HYPERDRIVE_SQL_MODE: deploy/onboard, deploy/wfp (site add, site update,
// render-conf.sh), deploy.sh, aVars, cli.mjs and the provisioning Worker. Pure and dependency-free,
// so it runs in node, in a Worker and from bash (the CLI below).
//
// provider is a FIXED SET, looked up with Map.has/get: a plain object lookup answers for
// `constructor` and `__proto__`. An unknown provider is refused, never defaulted.
//
// HYPERDRIVE_SQL_MODE is a list of mode NAMES, not a character class. `[A-Za-z_,]*` passes
// NO_BACKSLASH_ESCAPES, ANSI_QUOTES and PIPES_AS_CONCAT, which change how the server reads the
// site's own string literals (php/hyperdrive-literals.php assumes backslash escapes are on);
// ANSI is the combination that carries the last two. IGNORE_SPACE and HIGH_NOT_PRECEDENCE change
// how the engine's own statements parse. None of the five is on the list.

import sqlModes from './hyperdrive-sql-modes.json' with { type: 'json' };

// The sql_mode WordPress needs on a STRICT server that will not keep a session SET: carried per
// statement by runtime/php/hyperdrive-sql-mode.php.
export const WP_SQL_MODE = 'ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';

export const ALLOWED_SQL_MODES = Object.freeze(sqlModes);
const ALLOWED = new Set(ALLOWED_SQL_MODES);

// sqlMode: the per-statement mode the provider needs ('' none). triggers: whether the backend can
// make the options-versions triggers (Vitess cannot, so versions are off: with the flag on, every
// request reads a table that does not exist and the page cache never stores, ps1204 #1713).
// inPackage (pagefeather#3154): `npx pagefeather onboard <provider>` runs from the npm package. vultr is the one that does
// not: it runs Terraform in deploy/mysql, which the package does not ship. bin/shell.mjs reads this flag; it keeps no list.
export const PROVIDER_CAPS = new Map([
  ['planetscale', Object.freeze({ sqlMode: WP_SQL_MODE, triggers: false, inPackage: true })],
  ['aws', Object.freeze({ sqlMode: '', triggers: true, inPackage: true })],
  ['gcp', Object.freeze({ sqlMode: '', triggers: true, inPackage: true })],
  ['azure', Object.freeze({ sqlMode: '', triggers: true, inPackage: true })],
  ['vultr', Object.freeze({ sqlMode: '', triggers: true, inPackage: false })],
  ['external', Object.freeze({ sqlMode: '', triggers: true, inPackage: true })],
]);
export const PROVIDER_NAMES = Object.freeze([...PROVIDER_CAPS.keys()]);

// The capabilities of a provider, or null for anything not in the set (a non-string, an array,
// `constructor`, `__proto__`, a different case).
export function providerCaps(provider) {
  return typeof provider === 'string' && PROVIDER_CAPS.has(provider) ? PROVIDER_CAPS.get(provider) : null;
}

export function providerSqlMode(provider) {
  const c = providerCaps(provider);
  return c ? c.sqlMode : '';
}

// #1722, #1753: a provider read from a Hyperdrive origin host. The host is normalised in ONE place before the match (trim,
// lower case, strip ONE trailing dot: a DNS name spelled `US-EAST.connect.psdb.cloud.` or with white space around it is the
// same host), then judged for form (non-empty labels of `[a-z0-9-]` joined by single dots: no `/`, no inner space, no line break, no empty label). The host is only ever matched
// here, never written back. A non-empty host that fails the form check is REFUSED by resolveProvider (#1753): it is not
// "not known", because a far resolver may read it as a PlanetScale host (a full-width letter or full stop, a zero-width
// space). The length rule (255) runs after the trim. An EXACT suffix match with the leading dot follows:
// `connect.psdb.cloud.example.com`, `evil-psdb.cloud` and `connect.psdb.cloud` itself are not PlanetScale. Returns
// a provider name or null (null is "a plain host with no known suffix", never a default; also null for a malformed host, which resolveProvider refuses).
// #2306 (ernst F11): the Azure Database for MySQL suffix is known too, so `planetscale` stated on an Azure host is refused, and `azure`
// stated on a PlanetScale host is refused. Each suffix is matched exactly, with its leading dot: `x.mysql.database.azure.com.example.com`
// and the bare `mysql.database.azure.com` are not Azure.
const HOST_SUFFIXES = Object.freeze([['.connect.psdb.cloud', 'planetscale'], ['.mysql.database.azure.com', 'azure'], ['.rds.amazonaws.com', 'aws']]);
export function normalizeHost(host) {
  if (typeof host !== 'string') return null;
  let h = host.trim().toLowerCase();
  if (h.endsWith('.')) h = h.slice(0, -1);
  return h.length <= 255 && /^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(h) ? h : null;
}
export function providerFromHost(host) {
  const h = normalizeHost(host);
  if (h === null) return null;
  for (const [suffix, provider] of HOST_SUFFIXES) {
    if (h.length > suffix.length && h.endsWith(suffix)) return provider;
  }
  return null;
}

export const MALFORMED_HYPERDRIVE_HOST = 'MALFORMED_HYPERDRIVE_HOST';
export const HYPERDRIVE_PROVIDER_MISMATCH = 'HYPERDRIVE_PROVIDER_MISMATCH';

function providerHostError(code, message) {
  return Object.assign(new Error(message), { code });
}

// #1722: the provider of a kind a site from what the caller said and what the Hyperdrive origin host shows. Returns a
// provider name, or undefined when neither knows one. THROWS a plain Error (the caller wraps it for its own door) when
// the two disagree: a body that says `azure` on a PlanetScale host, or `planetscale` on a host that is not one. The text
// holds no host and no value, only provider names from the fixed set.
export function resolveProvider(stated, host) {
  // #1753: a non-empty host that is not in plain form is refused, not "not known". An empty or non-string host is "not known".
  if (typeof host === 'string' && host !== '' && normalizeHost(host) === null) throw providerHostError(MALFORMED_HYPERDRIVE_HOST, 'the Hyperdrive origin host is not in plain form; refused');
  const fromHost = providerFromHost(host);
  const inferred = stated === undefined || stated === null || stated === '';
  if ((stated === 'aws' || (inferred && fromHost === 'aws')) && host) checkAwsMysqlHost(host);
  if (inferred) return fromHost === null ? undefined : fromHost;
  if (!providerCaps(stated)) throw new Error(`provider must be one of: ${PROVIDER_NAMES.join(' ')}`);
  // `external` on an Azure host is kept: an Azure server is also "your own MySQL", and the two have the same capabilities (no mode, triggers on).
  if (fromHost !== null && fromHost !== stated && !(['azure', 'aws'].includes(fromHost) && stated === 'external')) throw providerHostError(HYPERDRIVE_PROVIDER_MISMATCH, `provider ${stated} disagrees with the provider of the Hyperdrive origin host (${fromHost}); refused`);
  if (fromHost === null && stated === 'planetscale') throw providerHostError(HYPERDRIVE_PROVIDER_MISMATCH, 'provider planetscale disagrees with the Hyperdrive origin host (not a PlanetScale host); refused');
  // #2306 (ernst F11): `azure` on a plain host that is not an Azure MySQL host is refused. An empty host is "not known", as before.
  if (fromHost === null && stated === 'azure' && typeof host === 'string' && host.trim() !== '') throw providerHostError(HYPERDRIVE_PROVIDER_MISMATCH, 'provider azure disagrees with the Hyperdrive origin host (not an Azure MySQL host); refused');
  return stated;
}

function checkAwsMysqlHost(host) {
  const name = normalizeHost(host);
  if (!name || !/^[a-z0-9-]+\.[a-z0-9-]+\.[a-z]{2}(?:-[a-z0-9]+)+-\d+\.rds\.amazonaws\.com$/.test(name)) {
    throw new Error('MYSQL_HOST must be an RDS MySQL instance or Aurora MySQL writer endpoint');
  }
  if (/^(cluster-ro-|cluster-custom-|proxy-)/.test(name.split('.')[1])) {
    throw new Error('MYSQL_HOST must use an RDS instance or Aurora writer endpoint');
  }
  return name;
}

const DOTTED_IPV4 = /^(?:[0-9]{1,3}\.){3}[0-9]{1,3}$/;

// DNS origins verify the server name. Cloud SQL IPv4 origins need a per-instance CA.
export function managedMysqlTlsMode(provider, host) {
  return provider === 'gcp' && DOTTED_IPV4.test(host) ? 'VERIFY_CA' : 'VERIFY_IDENTITY';
}

function checkCloudSqlHost(name) {
  const message = 'MYSQL_HOST must be a Cloud SQL DNS name or an IPv4 address in dotted decimal';
  let parsed;
  try { parsed = new URL(`http://${name}`).hostname; }
  catch { throw new Error(message); }
  // URL parsing normalizes abbreviated, octal and hexadecimal IPv4 forms.
  if (parsed !== name || /(^|\.)sql-psc\.goog$/.test(name)) throw new Error(message);
  if (!DOTTED_IPV4.test(name)) return;

  const [a, b] = name.split('.').map(Number);
  if (a === 0 || a === 10 || a === 127 || a >= 224
      || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) {
    throw new Error('MYSQL_HOST must be reachable by Hyperdrive. A local IPv4 address is not supported');
  }
}

export function managedMysqlOrigin(provider, host, port, caId) {
  if (provider !== 'aws' && provider !== 'gcp') throw new Error('expected the aws or gcp MySQL provider');
  resolveProvider(provider, host);
  const name = normalizeHost(host);
  if (!name || name !== host.toLowerCase() || name.length > 253
      || name.split('.').some((label) => label.length > 63 || label.startsWith('-') || label.endsWith('-'))) {
    throw new Error('MYSQL_HOST must be a plain DNS name or IPv4 address');
  }
  if (provider === 'gcp') checkCloudSqlHost(name);
  if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) throw new Error('MYSQL_PORT must be from 1 to 65535');
  if (!/^(?:[0-9a-f]{32}|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/i.test(caId || '')) {
    throw new Error('MYSQL_CA_CERTIFICATE_ID must be the ID of the database CA uploaded to Hyperdrive');
  }
  const sslmode = managedMysqlTlsMode(provider, name);
  return { host: name, port: Number(port), mtls: { sslmode, ca_certificate_id: caId } };
}

// true when the value is a comma list of names from ALLOWED_SQL_MODES: no space, no empty item, no
// repeat, no quote, no newline. The empty string is "no mode" and is true; callers decide whether an
// empty value is allowed to be written.
export function sqlModeOk(v) {
  if (typeof v !== 'string' || v.length > 400) return false;
  if (v === '') return true;
  const parts = v.split(',');
  return new Set(parts).size === parts.length && parts.every((p) => ALLOWED.has(p));
}

// The runtime accepts ASCII mode names in either case and carries the canonical form.
export function normalizeSqlMode(value) {
  if (typeof value !== 'string' || value.length > 400 || !/^[A-Za-z_,]*$/.test(value)) return null;
  const mode = value.toUpperCase();
  return sqlModeOk(mode) ? mode : null;
}

// The refusal text for a bad mode. The value is JSON-quoted and cut, so a newline or a quote in it
// cannot forge a line in a log.
export function sqlModeRefusal(v, name = 'HYPERDRIVE_SQL_MODE') {
  return `${name} must be a comma list of these mode names: ${ALLOWED_SQL_MODES.join(' ')} (got ${JSON.stringify(String(v).slice(0, 80))})`;
}

// The bash and Python door is provider-caps-cli.mjs, a separate file that always runs: no "am I the main module" test here
// (that test is false for a path with a space or a symlink, and the callers then read silence as a pass).
