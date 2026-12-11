// #328 PR 2: wranglerToml emitter for a b-dosql deploy/wfp user Worker.
// render_user in deploy/wfp/lib.sh is a thin call into this module (--toml).
// Fragments that still live in bash helpers (mail-from.mjs, http-allow.mjs,
// turnstile, obs, ...) arrive via render_user_parts. Derived resource names
// come from siteNames (#328 PR 1). Every golden must stay byte-identical.

import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { siteNames } from './wp-site-config.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '../..');
const LIB = join(ROOT, 'deploy/wfp/lib.sh');

export class WranglerTomlError extends Error {
  constructor(message, { exitCode = 1, stderr = '' } = {}) {
    super(message);
    this.exitCode = exitCode;
    this.stderr = stderr;
  }
}

// #2251: the render child (deploy/wfp/lib.sh render_user_parts) gets only these names, never the whole caller
// environment. It reads settings (OBSERVABILITY, HTTP_ALLOW_HOSTS, the recorded ones) and no credential: the Cloudflare
// token, the database and R2 secrets, the Turnstile secret and the spike token are not here. A new setting that
// render_user_parts reads is added to this list (the render tests fail until it is); the same test file fails when a
// credential name is added. The list is every upper case name in lib.sh and the files it sources, less the credentials.
export const RENDER_ENV_ALLOW = [
  'PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'XDG_CACHE_HOME', 'http_allow_mode', 'ACCESS_AUD',
  'ACCESS_GATE_DERIVED', 'ACCESS_TEAM', 'ACCOUNT_ID', 'ADOPTED', 'ADOPTS', 'ADOPT_HD_ID', 'ADOPT_PS_DB',
  'ADOPT_PS_ORG', 'AFTER', 'ALLOWED_RE', 'ALLOW_DIRTY', 'ALLOW_KIND_A_CUSTOM_DOMAIN', 'ALLOW_PLAIN_BUILD', 'ALSO',
  'ANOTHER', 'APP_PASSWORD_HEADROOM', 'ASSETS', 'BASHPID', 'BASH_REMATCH', 'BASH_SOURCE', 'BEFORE', 'BEGIN',
  'BEHIND', 'BOOT_GATE', 'BOOT_TEST_DELAY_AT', 'BOOT_TEST_DELAY_MS', 'BOTH', 'BROWSER', 'BUCKET', 'BUILD',
  'BUILD_EVICT_AFTER', 'BUILD_ID', 'BUILD_ID_OVERRIDE', 'BUILD_POLL_S', 'BUILD_WAIT', 'BUNDLE_MAX_MIB',
  'CACHE_PROBE', 'CALLER', 'CF_RETRY_AFTER_MAX_S', 'CF_RETRY_BASE_S', 'CF_RETRY_TRIES', 'CHECK', 'CLOSED',
  'CLOUDFLARE_ACCOUNT_ID', 'CODE_ONLY', 'COMMENT_HEADROOM', 'COMPAT', 'CONFIG', 'CONFORMANCE', 'CONFORMANCE_MARKER',
  'CONFORMANCE_PLUGINS', 'CONFORMANCE_TURNSTILE_SITEKEY', 'CONTENT', 'CRON_INTERVAL_MS', 'CROSS_OUTBOUND',
  'CUSTOM_DOMAIN', 'DATABASE', 'DB_QUERY_TIMEOUT_MS', 'DEFAULT', 'DEFAULT_HTTP_ALLOW_HOSTS', 'DELETE', 'DELETED',
  'DELETES', 'DEMO_LOCK', 'DERIVE_CF_API', 'DEV_ENV', 'DEV_LOCAL', 'DIFFERENT', 'DISPATCHER_WAIT_S',
  'DISPATCHER_WAIT_STEP', 'DISPATCH_PERF_LOG', 'DOCS', 'DROPPED', 'DROP_SETTINGS', 'EACH', 'EMAIL', 'EMAIL_FAULT',
  'EMPTY', 'ENGINE', 'ENGINE_RECYCLE_MIB', 'ENGINE_TAG', 'ERNST', 'EVERY', 'EXISTING', 'EXISTS', 'EXIT', 'FAIL',
  'FAILED', 'FAULT_INJECT', 'FI1211', 'FIRST', 'FOOTPRINT_KIND_A', 'FORCE_UPLOAD', 'FROM', 'GONE_LAST',
  'GONE_POLL_S', 'GONE_READS', 'GONE_WAITED', 'GONE_WAIT_S', 'GRANTS_RETRY_S', 'HB1202', 'HEAD', 'HEADROOM_GATES',
  'HEADROOM_PROBE', 'HEAP_PROBE', 'HOLD', 'HOST', 'HTTP', 'HTTP_ALLOW_HOSTS', 'HYPERDRIVE_CONFIG_LIMIT',
  'HYPERDRIVE_ID', 'HYPERDRIVE_PROVIDER', 'HYPERDRIVE_SQL_MODE', 'IGNORED', 'IMPORT_', 'IMPORT_CONTENT',
  'IMPORT_MU_PLUGINS', 'IMPORT_PLUGINS', 'IMPORT_THEMES', 'INSERT', 'JSON', 'KIND', 'KIND_A_RECORDED_PLACEMENT',
  'KNOWN', 'KV_ID', 'KV_READY_S', 'KV_READY_STEP', 'LAST', 'LAZY_ARENA', 'LAZY_ARENA_MB', 'LAZY_CACHE_BYTES',
  'LAZY_CACHE_MB', 'LEADING', 'LEAN_BASE_URL', 'LEAN_JS_ASSET', 'LEAN_JS_SHA256', 'LEAN_TAG', 'LEAN_WASM_ASSET',
  'LEAN_WASM_SHA256', 'LEFT', 'LIVE', 'LOCATION', 'MAIL_ALLOWED_TO', 'MAIL_FROM', 'MAIL_FROM_NAME', 'MEASUREMENT',
  'MEMORY', 'MEM_LEDGER', 'MORE', 'MYSQL_', 'MYSQL_DATABASE', 'MYSQL_HOST', 'MYSQL_PORT', 'MYSQL_USER', 'NAME',
  'NAMES', 'NAMESPACE', 'NAV_HEADROOM', 'NEVER', 'NEXT', 'OBJECT', 'OBJECT_CACHE_VERSIONS', 'OBJECT_CALL_DEADLINE_S',
  'OBJECT_DISCONNECT_SHED', 'OBJECT_START_BY_S', 'OBSERVABILITY', 'ONBOARD_ENV', 'ONCE', 'ONLY', 'OPCACHE_A',
  'OPCACHE_MC', 'OPCACHE_REMOTE', 'OPCACHE_SPLIT', 'OPEN', 'OPTIONS', 'OUTBOUND', 'OUTPUTS', 'O_CREAT', 'O_TRUNC',
  'O_WRONLY', 'PAGEFEATHER_DEMO_STORE', 'PAGE_CACHE_PRODUCT_TTL', 'PAGE_CACHE_TTL', 'PARSED', 'PATCH', 'PDF_INVOICE',
  'PENDING', 'PF_ENGINE_BASE_URL', 'PF_ENGINE_CACHE', 'PF_ENGINE_JS', 'PF_ENGINE_WASM', 'PF_PROFILE_VARIANT',
  'PHP_ENGINE', 'PHP_ENGINE_DEFAULT', 'PHP_ENGINE_RESOLVED', 'PHP_INI', 'PHP_LOCATION', 'PHP_MEMORY_REUSE',
  'PHP_RECYCLE', 'PLACEMENT', 'PLUGINS', 'POLLS', 'PORT', 'POSITIVE', 'POST', 'PPID', 'PRESENT', 'PRODUCT_HEADROOM',
  'PROFILE_HOT', 'PROVIDER', 'PS_DATABASE', 'PS_ORG', 'PURGE_BUDGET', 'PURGE_BUDGET_API', 'PURGE_BUDGET_BIND',
  'PURGE_BUDGET_SCRIPT', 'PYTHONDONTWRITEBYTECODE', 'QUIT', 'R2_EMPTY', 'R2_TEMP_TTL', 'RANDOM', 'READ', 'README',
  'REASON_NOT_ALLOWED', 'REASON_UNDELIVERABLE', 'RECORDED', 'RECORDS', 'RECYCLE_WASM_BYTES', 'RECYCLE_WASM_MIB',
  'REC_CD', 'REC_HD_ID', 'REC_HOST', 'REC_KIND', 'REC_SITE', 'REC_STATE_LISTED', 'REC_TREE', 'REC_VARS', 'REFUSAL',
  'REFUSED', 'REMOTE_FETCH_CAP', 'REMOTE_HOLD_KIB', 'RENDER_SCRIPT', 'RENDER_WFP', 'REPLACE_INPUTS',
  'REQUEST_FRAMES', 'RESERVED_SITE_NAMES', 'REST', 'ROOT', 'RU_BROWSER', 'RU_COMPAT', 'RU_HTTP_ALLOW',
  'RU_MAIL_BINDING', 'RU_MAIL_VARS', 'RU_MEDIA', 'RU_NAMESPACE', 'RU_OBS', 'RU_ORIGIN', 'RU_PHP_ENV',
  'RU_PHP_LOCATION', 'RU_PURGE_SUFFIX', 'RU_SCRIPT', 'RU_SEARCH', 'RU_SITE', 'RU_SPLIT_ASSETS', 'RU_TS_VARS',
  'SAAS_OLD_ADDRS', 'SAME', 'SC1090', 'SC2034', 'SC2064', 'SCRIPTDIR', 'SEARCH_EMBED_PRESET', 'SEARCH_INDEX',
  'SEARCH_UNCHECKED_FILE', 'SECONDS', 'SETTINGS', 'SETTINGS_RECORDED', 'SHARED', 'SHARED_DESTROY_POLL_S',
  'SHARED_DESTROY_WAIT_S', 'SHARED_DISPATCHER', 'SHARED_WORKER_SITE_NAMES', 'SIGINT', 'SITE', 'SITE_B_KNOWN',
  'SITE_FETCH_CAP', 'SITE_HD_ID', 'SITE_HOLD_KIB', 'SITE_KIND', 'SITE_NAME', 'SITE_ORIGIN', 'SITE_REMOTE',
  'SITE_RETRY_MS', 'SITE_SETTINGS', 'SITE_TITLE', 'SITE_WAIT', 'SITE_WAIT_STEP', 'SNAPSHOT_CRON',
  'SNAPSHOT_TIMEOUT_MS', 'SQL_MODE', 'STATE_BUCKET_WFP', 'STILL', 'STOP', 'STORE', 'STRING', 'SUITE', 'TERM',
  'TF_WORKSPACE', 'THAN', 'THAT', 'THEMES', 'THEME_SUITE', 'THIS', 'THROWAWAY', 'TOML', 'TRACE', 'TURNSTILE',
  'TURNSTILE_', 'TURNSTILE_COMMENTS', 'TURNSTILE_LOGIN', 'TURNSTILE_LOSTPASSWORD', 'TURNSTILE_REGISTER',
  'TURNSTILE_SITEKEY', 'TURNSTILE_WOO', 'TURNSTILE_WOO_REGISTER', 'UNDELIVERABLE', 'USER', 'USE_ZEND_ALLOC',
  'VARIANT', 'WARM', 'WARNING', 'WASM', 'WFP_API', 'WFP_CUSTOM_DOMAIN', 'WFP_DISPATCH_GRACE', 'WFP_OUTBOUND',
  'WFP_PHP_ENV', 'WFP_PLACEMENT_RUN', 'WFP_SAAS_DOWN', 'WFP_SAAS_FALLBACK', 'WFP_SAAS_ZONE_ID',
  'WFP_SEARCH_REPLACE_INDEX', 'WFP_SITEMAP_TITLE', 'WFP_STATE', 'WFP_STATE_BUCKET', 'WFP_SUBDOMAIN', 'WFP_ZONE_ID',
  'WHOLE', 'WITH', 'WITHOUT', 'WOO_ACTIVE', 'WOO_EXTRAS', 'WORKERS_DEV', 'WP_CLI_ENDPOINT', 'WP_CLI_SLOW_MS',
  'WP_CLI_WALL_MS', 'WP_SALT', 'WP_SQL_MODE', 'WP_VECTORIZE_SEARCH', 'WRANGLER_RETRIES', 'WRANGLER_RETRY_S', 'XPOST',
  'XXXXXX',
];

// The allowlisted names of `env`, with PATH and HOME falling back to this process (the old behaviour for those two).
export function renderChildEnv(env = process.env) {
  const out = {};
  for (const k of RENDER_ENV_ALLOW) if (env[k] !== undefined) out[k] = env[k];
  out.PATH = out.PATH || process.env.PATH;
  out.HOME = out.HOME || process.env.HOME || '';
  return out;
}

// Collect fragments from lib.sh render_user_parts (same helpers, same refusals).
export function renderUserParts(site, origin, env = process.env) {
  const r = spawnSync(
    'bash',
    ['-c', '. "$1" >/dev/null; render_user_parts "$2" "$3"', 'x', LIB, site, origin],
    {
      cwd: ROOT,
      encoding: 'utf8',
      env: renderChildEnv(env),
    },
  );
  if (r.status !== 0) {
    throw new WranglerTomlError(r.stderr || `render_user_parts exit ${r.status}`, {
      exitCode: r.status == null ? 1 : r.status,
      stderr: r.stderr || '',
    });
  }
  try {
    return JSON.parse(r.stdout);
  } catch (e) {
    throw new WranglerTomlError(`render_user_parts: bad JSON: ${e.message}\n${r.stdout}`, {
      exitCode: 1,
      stderr: r.stderr || '',
    });
  }
}

// #1479: every interpolated value passes through here. A TOML basic string needs
// backslash, double quote and control characters escaped; escaping leaves a plain value unchanged.
function tomlBasic(v) {
  if (typeof v !== 'string') throw new WranglerTomlError(`a value to write is not a string (got ${typeof v})`);
  return v.replace(/[\\"\u0000-\u001f\u007f]/g, (c) => {
    if (c === '\\') return '\\\\';
    if (c === '"') return '\\"';
    if (c === '\n') return '\\n';
    if (c === '\r') return '\\r';
    if (c === '\t') return '\\t';
    return '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0');
  });
}
// A TOML literal string (single quotes) has no escapes: refuse what it cannot hold.
function tomlLiteral(label, v) {
  if (typeof v !== 'string') throw new WranglerTomlError(`${label} is not a string (got ${typeof v})`);
  const t = v;
  if (/['\u0000-\u001f\u007f]/.test(t)) {
    throw new WranglerTomlError(`${label} cannot be written as a TOML literal string (single quote or control character)`);
  }
  return t;
}


// #1479 A1/A4: the names that sit in comments, strings and resource names are checked by shape, not escaped.
const SITE_RE = /^[a-z0-9]([a-z0-9-]{0,28}[a-z0-9])?$/;
const NAMESPACE_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/;
const COMPAT_RE = /^\d{4}-\d{2}-\d{2}$/;
const LOCATION_RE = /^[a-z]{2,10}$/;
function refuseName(label, value, re) {
  if (typeof value !== 'string' || !re.test(value)) {
    throw new WranglerTomlError(`${label} is not a valid name for a generated config (a control character, quote or backslash is refused)`);
  }
}

// #1479 A2 (T15): the emitter reads its own output. Fragments from the shell helpers are ready-made TOML, so the
// final text is checked line by line against what a b-dosql user Worker may contain: the tables, the keys of each table
// and the [vars] names. A table, key or var that is not listed, or a value that does not close on its own line, is refused
// whoever produced it. A new fragment that adds a table, key or var must add it here too.
const ALLOWED_TABLES = new Set([
  'assets', 'cache', 'exports.default', 'exports.default.cache', 'exports.Pages', 'exports.Pages.cache', 'vars', 'images',
  '[r2_buckets]', '[durable_objects.bindings]', '[migrations]', 'observability', 'observability.logs', 'ai', '[vectorize]', 'browser',
]);
const ALLOWED_KEYS = {
  '': ['name', 'main', 'compatibility_date', 'compatibility_flags', 'rules', 'send_email'],
  assets: ['directory', 'binding', 'run_worker_first'],
  cache: ['enabled'],
  'exports.default': ['type'], 'exports.default.cache': ['enabled'], 'exports.Pages': ['type'], 'exports.Pages.cache': ['enabled'],
  images: ['binding'],
  '[r2_buckets]': ['binding', 'bucket_name'],
  '[durable_objects.bindings]': ['name', 'class_name', 'script_name'],
  '[migrations]': ['tag', 'new_sqlite_classes'],
  observability: ['enabled', 'head_sampling_rate'], 'observability.logs': ['enabled', 'invocation_logs'],
  ai: ['binding'], '[vectorize]': ['binding', 'index_name'], browser: ['binding'],
};
const ALLOWED_VARS = new Set([
  'PHP_ENV', 'SITE_ORIGIN', 'SITE_NAME', 'SITE_TITLE', 'HTTP_ALLOW_HOSTS', 'PHP_IN_DO', 'PHP_LOCATION', 'PHP_DO_POOL', 'DB_IN_DO',
  'MAIL_FROM', 'MAIL_FROM_NAME', 'MAIL_ALLOWED_TO',
  'TURNSTILE_SITEKEY', 'TURNSTILE_WOO', 'TURNSTILE_LOGIN', 'TURNSTILE_COMMENTS', 'TURNSTILE_REGISTER', 'TURNSTILE_WOO_REGISTER', 'TURNSTILE_LOSTPASSWORD',
  'PHP_INI', 'LAZY_CACHE_MB', 'LAZY_ARENA', 'LAZY_ARENA_MB', 'HEADROOM_PROBE', 'PHP_RECYCLE', 'RECYCLE_WASM_MIB', 'PHP_MEMORY_REUSE', 'BOOT_GATE',
  'MEM_LEDGER', 'PAGE_CACHE_PRODUCT_TTL', 'PAGE_CACHE_TTL', 'OPCACHE_MC', 'CRON_INTERVAL_MS',
  'OPCACHE_REMOTE', 'SITE_REMOTE', 'REMOTE_FETCH_CAP', 'REMOTE_HOLD_KIB', 'SITE_FETCH_CAP', 'SITE_HOLD_KIB', 'SITE_RETRY_MS',
  'REQUEST_FRAMES', 'WOO_EXTRAS', 'DEMO_LOCK', 'FAULT_INJECT', 'EMAIL_FAULT',
  'OBJECT_CALL_DEADLINE_S', 'OBJECT_START_BY_S', 'OBJECT_DISCONNECT_SHED',
  'HEAP_PROBE', 'APP_PASSWORD_HEADROOM', 'PRODUCT_HEADROOM', 'COMMENT_HEADROOM', 'NAV_HEADROOM',
  'ACCESS_AUD', 'ACCESS_TEAM', // #1700: the Access token check in the Worker (deploy/wfp/lib.sh access_gate_vars)
]);
// A value must open and close on its own line: strings (basic with backslash escapes, literal), arrays and inline tables
// balanced, no multi-line strings, no comment.
function valueCloses(v) {
  if (v.includes('"""') || v.includes("'''")) return false;
  let depth = 0; let q = '';
  for (let i = 0; i < v.length; i++) {
    const c = v[i];
    if (q === '"') { if (c === '\\') i++; else if (c === '"') q = ''; continue; }
    if (q === "'") { if (c === "'") q = ''; continue; }
    if (c === '"' || c === "'") q = c;
    else if (c === '[' || c === '{') depth++;
    else if (c === ']' || c === '}') { depth--; if (depth < 0) return false; }
    else if (c === '#') return false;
  }
  return q === '' && depth === 0;
}
// How many times a table may open. A list-table header repeated (a second [[r2_buckets]]) adds a binding, so it is counted.
const MAX_TABLES = { '[r2_buckets]': 1, '[durable_objects.bindings]': 2, '[migrations]': 1, '[vectorize]': 1 };
export function lintRendered(text) {
  let table = '';
  const opened = new Map();
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const at = `line ${i + 1}`;
    if (line === '' || line.startsWith('#')) continue;
    const h = /^(\[\[?)([A-Za-z0-9_.]+)\]\]?$/.exec(line);
    if (h) {
      const id = h[1] === '[[' ? `[${h[2]}]` : h[2];
      if (!ALLOWED_TABLES.has(id)) throw new WranglerTomlError(`generated config ${at}: the table ${line} is not on the allow list`);
      opened.set(id, (opened.get(id) || 0) + 1);
      if (opened.get(id) > (MAX_TABLES[id] || 1)) throw new WranglerTomlError(`generated config ${at}: the table ${line} opens more often than it may`);
      table = id;
      continue;
    }
    const k = /^([A-Za-z_][A-Za-z0-9_]*) = (.+)$/.exec(line);
    if (!k) throw new WranglerTomlError(`generated config ${at}: not a table header or a key = value line`);
    const allowed = table === 'vars' ? ALLOWED_VARS : new Set(ALLOWED_KEYS[table] || []);
    if (!allowed.has(k[1])) throw new WranglerTomlError(`generated config ${at}: ${table === 'vars' ? 'the [vars] name' : 'the key'} ${k[1]} is not on the allow list${table && table !== 'vars' ? ` for [${table}]` : ''}`);
    if (!valueCloses(k[2])) throw new WranglerTomlError(`generated config ${at}: the value of ${k[1]} does not close on its own line`);
  }
}

// Assemble the TOML text. Shape matches the former render_user heredoc byte for byte.
// Bash $(...) strips trailing newlines from helper output, so $mail_vars / $ts_vars on their
// own heredoc lines get exactly one terminating newline from the heredoc line itself.
export function assembleWranglerToml(parts) {
  refuseName('site', parts.site, SITE_RE);
  refuseName('namespace', parts.namespace, NAMESPACE_RE);
  const names = siteNames(parts.site);
  if (parts.script && parts.script !== names.script) {
    throw new WranglerTomlError(`script drift: parts=${parts.script} siteNames=${names.script}`);
  }
  if (parts.media && parts.media !== names.mediaBucket) {
    throw new WranglerTomlError(`media drift: parts=${parts.media} siteNames=${names.mediaBucket}`);
  }
  // script and media must equal the names derived from the (shape-checked) site, so they need no check of their own.
  const script = parts.script || names.script;
  const media = parts.media || names.mediaBucket;
  const phpLocation = parts.php_location || 'enam';
  refuseName('compat', parts.compat, COMPAT_RE);
  refuseName('php_location', phpLocation, LOCATION_RE);
  const mailVars = parts.mail_vars || '';
  const tsVars = parts.ts_vars || '';

  let out = '';
  out += `# Generated by deploy/wfp for site ${parts.site} (b-dosql in namespace ${parts.namespace}). Do not edit.\n`; // both refused by shape above
  out += `name = "${script}"\n`;
  out += `main = "index.js"\n`;
  out += `compatibility_date = "${parts.compat}"\n`;
  out += `compatibility_flags = ["nodejs_compat", "enable_request_signal"]\n`;
  out += `rules = [{ type = "Data", globs = ["**/*.zip"], fallthrough = false }]\n`;
  out += `${parts.mail_binding}\n`;
  out += `[assets]\n`;
  out += `directory = "build/public"${parts.split_assets || ''}\n`;
  out += `[cache]\n`;
  out += `enabled = true\n`;
  out += `[exports.default]\n`;
  out += `type = "worker"\n`;
  out += `[exports.default.cache]\n`;
  out += `enabled = false\n`;
  out += `[exports.Pages]\n`;
  out += `type = "worker"\n`;
  out += `[exports.Pages.cache]\n`;
  out += `enabled = true\n`;
  out += `[vars]\n`;
  out += `PHP_ENV = '${tomlLiteral('PHP_ENV', parts.php_env)}'\n`;
  out += `SITE_ORIGIN = "${tomlBasic(parts.origin)}"\n`;
  out += `SITE_NAME = "${parts.site}"\n`;
  out += `${mailVars}\n`;
  out += `HTTP_ALLOW_HOSTS = "${tomlBasic(parts.http_allow)}"\n`;
  out += `${tsVars}\n`;
  out += `PHP_IN_DO = "on"\n`;
  out += `PHP_LOCATION = "${phpLocation}"\n`;
  out += `PHP_DO_POOL = "1"\n`;
  out += `DB_IN_DO = "on"\n`;
  out += `[images]\n`;
  out += `binding = "IMAGES"\n`;
  out += `[[r2_buckets]]\n`;
  out += `binding = "MEDIA"\n`;
  out += `bucket_name = "${media}"\n`;
  out += `[[durable_objects.bindings]]\n`;
  out += `name = "PHP_RUNTIME"\n`;
  out += `class_name = "PhpRuntime"${parts.purge_suffix || ''}\n`;
  out += `[[migrations]]\n`;
  out += `tag = "v1"\n`;
  out += `new_sqlite_classes = ["PhpRuntime"]\n`;
  out += parts.obs || '';
  out += parts.search || '';
  out += parts.browser || '';
  lintRendered(out);
  return out;
}

export function wranglerToml({ site, origin, env = process.env } = {}) {
  if (!site || !origin) throw new WranglerTomlError('wranglerToml: site and origin are required');
  const parts = renderUserParts(site, origin, env);
  return assembleWranglerToml(parts);
}

function main(argv) {
  if (argv[2] !== '--toml' || !argv[3] || !argv[4]) {
    process.stderr.write('usage: wrangler-toml.mjs --toml <site> <origin>\n');
    process.exit(2);
  }
  try {
    process.stdout.write(wranglerToml({ site: argv[3], origin: argv[4], env: process.env }));
  } catch (e) {
    if (e instanceof WranglerTomlError) {
      if (e.stderr) process.stderr.write(e.stderr);
      else process.stderr.write(`${e.message}\n`);
      process.exit(e.exitCode || 1);
    }
    throw e;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv);
}
