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

// The sql_mode WordPress needs on a STRICT server that will not keep a session SET: carried per
// statement by spikes/b2-wordpress/php/hyperdrive-sql-mode.php.
export const WP_SQL_MODE = 'ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';

export const ALLOWED_SQL_MODES = Object.freeze([
  'ALLOW_INVALID_DATES',
  'ERROR_FOR_DIVISION_BY_ZERO',
  'NO_AUTO_VALUE_ON_ZERO',
  'NO_DIR_IN_CREATE',
  'NO_ENGINE_SUBSTITUTION',
  'NO_UNSIGNED_SUBTRACTION',
  'NO_ZERO_DATE',
  'NO_ZERO_IN_DATE',
  'ONLY_FULL_GROUP_BY',
  'PAD_CHAR_TO_FULL_LENGTH',
  'REAL_AS_FLOAT',
  'STRICT_ALL_TABLES',
  'STRICT_TRANS_TABLES',
  'TIME_TRUNCATE_FRACTIONAL',
  'TRADITIONAL',
]);
const ALLOWED = new Set(ALLOWED_SQL_MODES);

// sqlMode: the per-statement mode the provider needs ('' none). triggers: whether the backend can
// make the options-versions triggers (Vitess cannot, so versions are off: with the flag on, every
// request reads a table that does not exist and the page cache never stores, ps1204 #1713).
export const PROVIDER_CAPS = new Map([
  ['planetscale', Object.freeze({ sqlMode: WP_SQL_MODE, triggers: false })],
  ['azure', Object.freeze({ sqlMode: '', triggers: true })],
  ['vultr', Object.freeze({ sqlMode: '', triggers: true })],
  ['external', Object.freeze({ sqlMode: '', triggers: true })],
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

// true when the value is a comma list of names from ALLOWED_SQL_MODES: no space, no empty item, no
// repeat, no quote, no newline. The empty string is "no mode" and is true; callers decide whether an
// empty value is allowed to be written.
export function sqlModeOk(v) {
  if (typeof v !== 'string' || v.length > 400) return false;
  if (v === '') return true;
  const parts = v.split(',');
  return new Set(parts).size === parts.length && parts.every((p) => ALLOWED.has(p));
}

// The refusal text for a bad mode. The value is JSON-quoted and cut, so a newline or a quote in it
// cannot forge a line in a log.
export function sqlModeRefusal(v, name = 'HYPERDRIVE_SQL_MODE') {
  return `${name} must be a comma list of these mode names: ${ALLOWED_SQL_MODES.join(' ')} (got ${JSON.stringify(String(v).slice(0, 80))})`;
}

// bash door: node provider-caps.mjs <cmd> <arg>
//   check-provider <p>   exit 0 when p is in the set, else 2 (names the set)
//   mode-for <p>         the provider's sql_mode (prints it, may be empty)
//   triggers <p>         prints 1 or 0
//   check-mode <v>       exit 0 when v passes sqlModeOk, else 2 (names the list)
if (import.meta.url === `file://${process.argv[1]}`) {
  const [cmd, arg = ''] = process.argv.slice(2);
  if (cmd === 'check-provider') {
    if (!providerCaps(arg)) { console.error(`provider must be one of: ${PROVIDER_NAMES.join(' ')} (got ${JSON.stringify(arg.slice(0, 40))})`); process.exit(2); }
  } else if (cmd === 'mode-for') {
    if (!providerCaps(arg)) { console.error(`provider must be one of: ${PROVIDER_NAMES.join(' ')}`); process.exit(2); }
    process.stdout.write(providerSqlMode(arg));
  } else if (cmd === 'triggers') {
    const c = providerCaps(arg);
    if (!c) { console.error(`provider must be one of: ${PROVIDER_NAMES.join(' ')}`); process.exit(2); }
    process.stdout.write(c.triggers ? '1' : '0');
  } else if (cmd === 'check-mode') {
    if (!sqlModeOk(arg)) { console.error(sqlModeRefusal(arg)); process.exit(2); }
  } else {
    console.error('usage: provider-caps.mjs check-provider <p> | mode-for <p> | triggers <p> | check-mode <v>'); process.exit(2);
  }
}
