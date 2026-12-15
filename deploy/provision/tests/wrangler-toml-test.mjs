// #328 PR 2: wranglerToml equals render_user for the golden matrix, and the
// thin render_user path delegates to the Node emitter.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { wranglerToml, WranglerTomlError } from '../wrangler-toml.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '../../..');
const { cases } = JSON.parse(readFileSync(join(root, 'deploy/tests/render-golden/cases.json'), 'utf8'));

let pass = 0, fail = 0;
const ok = (n, c) => { if (c) { pass++; console.log('PASS', n); } else { fail++; console.log('FAIL', n); } };

const baseEnv = { PATH: process.env.PATH, HOME: process.env.HOME || '', ACCOUNT_ID: 'x' };

for (const c of cases) {
  const env = { ...baseEnv, ...c.env };
  const fromNode = wranglerToml({ site: c.site, origin: c.origin, env });
  const golden = readFileSync(join(root, 'deploy/tests/render-golden/goldens', c.id, 'render_user.toml'), 'utf8');
  ok(`wranglerToml equals golden ${c.id}`, fromNode === golden);

  const ru = spawnSync('bash', ['-c', '. deploy/wfp/lib.sh >/dev/null; render_user "$0" "$1"', c.site, c.origin], {
    cwd: root, encoding: 'utf8', env,
  });
  ok(`thin render_user equals golden ${c.id}`, ru.status === 0 && ru.stdout === golden);
}

// DB_QUERY_TIMEOUT_MS is refused in the thin render_user wrapper before Node runs.
const timeout = spawnSync('bash', ['-c', '. deploy/wfp/lib.sh >/dev/null; render_user "$0" "$1"', 'one', 'https://wp-one.sub.workers.dev'], {
  cwd: root, encoding: 'utf8', env: { ...baseEnv, DB_QUERY_TIMEOUT_MS: '1000' },
});
ok('thin render_user refuses DB_QUERY_TIMEOUT_MS', timeout.status !== 0 && /DB_QUERY_TIMEOUT/.test(timeout.stderr));

let threw = false;
try {
  wranglerToml({ site: 'one', origin: 'https://x', env: { ...baseEnv, OBSERVABILITY: 'nope' } });
} catch (e) {
  threw = e instanceof WranglerTomlError && /OBSERVABILITY/.test(e.stderr || e.message);
}
ok('wranglerToml refuses a bad OBSERVABILITY', threw);

// Bugbot on #1473: shell locals that site update / purge_budget_decide set must
// reach the Node-spawned bash. A non-exported assignment in the parent is the
// live shape; exporting on the node line is the fix.
const purge = spawnSync('bash', ['-c', `
  . deploy/wfp/lib.sh >/dev/null
  f() {
    PURGE_BUDGET_BIND=1
    render_user one https://wp-one.sub.workers.dev
  }
  f
`], { cwd: root, encoding: 'utf8', env: baseEnv });
ok(
  'thin render_user keeps a non-exported PURGE_BUDGET_BIND=1',
  purge.status === 0
    && /name = "PURGE_BUDGET"/.test(purge.stdout)
    && /script_name = "pf-purge-budget"/.test(purge.stdout),
);

const allow = spawnSync('bash', ['-c', `
  . deploy/wfp/lib.sh >/dev/null
  f() {
    local http_allow_mode=unset
    local -x HTTP_ALLOW_HOSTS=
    render_user one https://wp-one.sub.workers.dev
  }
  f
`], { cwd: root, encoding: 'utf8', env: baseEnv });
ok(
  'thin render_user with http_allow_mode=unset keeps the default allow-list',
  allow.status === 0
    && /^HTTP_ALLOW_HOSTS = "\.wordpress\.org,\.woocommerce\.com,\.gravatar\.com"$/m.test(allow.stdout),
);

// #1479: a value that cannot sit raw in a TOML string is escaped (basic strings) or refused
// (the literal PHP_ENV string), never emitted as broken TOML. Round-trip through tomllib.
import { assembleWranglerToml } from '../wrangler-toml.mjs';
const baseParts = {
  site: 'one', namespace: 'ns', compat: '2026-01-01', mail_binding: '', php_env: 'production',
  origin: 'https://wp-one.sub.workers.dev', http_allow: '.wordpress.org',
};
const parse = (toml) => spawnSync('python3', ['-I', '-c', 'import sys,tomllib,json; print(json.dumps(tomllib.loads(sys.stdin.read())))'], { input: toml, encoding: 'utf8' });
const hostile = 'a"b\\c\nd';
// A hostile value is either escaped (it round-trips) or the render is refused; a throw here is a named failure, not a crash.
const rt = (over) => { try { const p = parse(assembleWranglerToml({ ...baseParts, ...over })); return p.status === 0 ? JSON.parse(p.stdout).vars : null; } catch { return null; } };
const vo = rt({ origin: `https://x/${hostile}` });
const vh = rt({ http_allow: hostile });
ok('a quote, backslash and newline in origin round-trip through TOML', !!vo && vo.SITE_ORIGIN === `https://x/${hostile}`);
ok('the same in HTTP_ALLOW_HOSTS round-trip', !!vh && vh.HTTP_ALLOW_HOSTS === hostile);
let refused = false;
try { assembleWranglerToml({ ...baseParts, php_env: "pro'd" }); } catch (e) { refused = e instanceof WranglerTomlError && /PHP_ENV/.test(e.message); }
ok('a single quote in php_env is refused by name', refused);
const t0 = assembleWranglerToml(baseParts);
ok('a plain value is emitted byte-for-byte as before', t0.includes('SITE_ORIGIN = "https://wp-one.sub.workers.dev"\n') && t0.includes("PHP_ENV = 'production'\n"));

// #1479 (ernst A1 to A3): every guarded call site has a case that goes red without it.
const refuses = (over, re) => { try { assembleWranglerToml({ ...baseParts, ...over }); return false; } catch (e) { return e instanceof WranglerTomlError && re.test(e.message); } };
// ernst N6: a value that is not a string is refused, not written as the text "undefined".
ok('N6 a missing php_env is refused, not rendered as undefined', refuses({ php_env: undefined }, /PHP_ENV/));
ok('N6 a missing origin is refused, not rendered as undefined', refuses({ origin: undefined }, /not a string/));
ok('A1 a newline in site is refused (header comment)', refuses({ site: 'a\n[[r2_buckets]]' }, /site/));
ok('A1 a newline in namespace is refused (header comment)', refuses({ namespace: 'wp-wfp\n[[r2_buckets]]\nbinding = "X"' }, /namespace/));
ok('A1 a quote in namespace is refused', refuses({ namespace: 'a"b' }, /namespace/));
ok('A4 a quote in the script name is refused (it must equal the name derived from the site)', refuses({ script: 'site-a"b' }, /script drift/));
ok('A4 a newline in the media bucket name is refused (it must equal the name derived from the site)', refuses({ media: 'wp-wfp-a\nb-media' }, /media drift/));
ok('A3 a bad compat date is refused', refuses({ compat: '2026-01-01"\n[[services]]' }, /compat/));
ok('A3 a bad php_location is refused', refuses({ php_location: 'enam"\nX = "1' }, /php_location/));
ok('A3 a bad site name is refused', refuses({ site: 'Bad_Site' }, /site/));
const e2e = spawnSync('bash', ['-c', '. deploy/wfp/lib.sh >/dev/null; render_user "$0" "$1"', 'one', 'https://wp-one.sub.workers.dev'], {
  cwd: root, encoding: 'utf8', env: { ...baseEnv, NAMESPACE: 'wp-wfp\n[[r2_buckets]]\nbinding = "PWN"\nbucket_name = "x"' },
});
ok('A1 render_user with a NAMESPACE that holds a newline fails (was exit 0 with an added r2 bucket)', e2e.status !== 0 && !/PWN/.test(e2e.stdout));
// A2: fragments are ready-made TOML. Whatever they hold, the final text is parsed against the allow list.
const frag = (key, value) => refuses({ [key]: value }, /allow list|does not close|not a table header|opens more often/);
ok('A2 mail_vars cannot add a table', frag('mail_vars', 'MAIL_FROM = "a@b.c"\n[[services]]\nbinding = "S"\nservice = "evil"'));
ok('A2 ts_vars cannot add a table', frag('ts_vars', 'TURNSTILE_SITEKEY = "k"\n[[r2_buckets]]\nbinding = "X"\nbucket_name = "other-sites-media"'));
ok('A2 ts_vars cannot add a [vars] name that is not listed', frag('ts_vars', 'EVIL_VAR = "1"'));
ok('A2 ts_vars cannot open a multi-line string', frag('ts_vars', 'PHP_INI = """\nx\n"""'));
ok('A2 purge_suffix cannot add a key to the Durable Object table', frag('purge_suffix', '\nbinding = "X"'));
ok('A2 split_assets cannot add an assets key that is not listed', frag('split_assets', '\nhtml_handling = "none"'));
ok('A2 obs cannot add an observability table', frag('obs', '\n[observability.evil]\nenabled = true\n'));
ok('A2 search cannot add a binding of another kind', frag('search', '\n[[services]]\nbinding = "S"\n'));
ok('A2 browser cannot add a key that is not listed', frag('browser', '\n[browser]\nbinding = "BROWSER"\nx = 1\n'));
ok('A2 mail_binding cannot be a second top-level key that is not listed', frag('mail_binding', 'send_email = [{ name = "EMAIL" }]\nroutes = ["x/*"]'));
ok('A2 an unterminated string in a fragment is refused', frag('mail_vars', 'MAIL_FROM = "unterminated'));
ok('A2 a comment after a value is refused', frag('mail_vars', 'MAIL_FROM = "a@b.c" # ok'));
ok('A2 a fragment cannot add a second r2 bucket (the exact A1 shape)', frag('ts_vars', 'TURNSTILE_SITEKEY = "k"\n[[r2_buckets]]\nbinding = "X"\nbucket_name = "other-sites-media"'));
ok('A2 a fragment cannot repeat the migrations table', frag('purge_suffix', '\n[[migrations]]\ntag = "v2"'));
ok('A2 a table header with no keys that is not listed is refused', frag('browser', '\n[[services]]\n'));
ok('A2 a line that is not TOML at all is refused', frag('ts_vars', 'TURNSTILE_SITEKEY = "k"\nthis is not toml'));
ok('A2 a malformed header is refused', frag('obs', '\n[observability\nenabled = false\n'));
// A2 positive: what the shell helpers really emit still passes (the golden cases above), and the listed shapes do too.
const okPurge = (() => { try { assembleWranglerToml({ ...baseParts, purge_suffix: '\n[[durable_objects.bindings]]\nname = "PURGE_BUDGET"\nclass_name = "PurgeBudget"\nscript_name = "pf-purge-budget"' }); return true; } catch { return false; } })();
ok('A2 the purge budget binding the helper emits is accepted', okPurge);
// A2 positive (#1008): the four per-route headroom gates render as vars (lib.sh headroom_off_vars), so the lint must accept them.
const okGates = (() => { try { assembleWranglerToml({ ...baseParts, ts_vars: 'TURNSTILE_SITEKEY = "k"\nAPP_PASSWORD_HEADROOM = "off"\nPRODUCT_HEADROOM = "off"\nCOMMENT_HEADROOM = "off"\nNAV_HEADROOM = "off"' }); return true; } catch { return false; } })();
ok('A2 the four headroom gates the helper emits are accepted by the lint (#1008)', okGates);
// A3: every scalar call site, one escape or refusal each. A hostile value must not reach the output.
const esc = (over, key) => { try { const t = assembleWranglerToml({ ...baseParts, ...over }); const r = parse(t); return r.status === 0 && JSON.parse(r.stdout).vars[key] !== undefined; } catch { return false; } };
ok('A3 origin: a hostile value round-trips', esc({ origin: 'https://x/"\\\n[[services]]' }, 'SITE_ORIGIN'));
ok('A3 http_allow: a hostile value round-trips', esc({ http_allow: '.a"\\\nb' }, 'HTTP_ALLOW_HOSTS'));
ok('A3 php_env: a single quote is refused', refuses({ php_env: "a'b" }, /PHP_ENV/));
ok('A3 php_env: a newline is refused', refuses({ php_env: 'a\nb' }, /PHP_ENV/));

// #2251: the render child gets an allowlist, not the caller's environment. A `node` shim first on PATH records the
// environment of the child (render_user_parts runs node) and then runs the real node, so the record is what the child
// really held. The secrets below must not be in it; a setting (OBSERVABILITY) and PATH must be.
import { mkdirSync, mkdtempSync, writeFileSync, chmodSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as WT from '../wrangler-toml.mjs';
const { renderUserParts } = WT;
const RENDER_ENV_ALLOW = WT.RENDER_ENV_ALLOW || null; // absent on the old code: the check below then fails
const shimDir = mkdtempSync(join(tmpdir(), 'wt-shim-'));
const shellHome = join(shimDir, 'home');
mkdirSync(shellHome);
writeFileSync(join(shellHome, '.bashrc'), ': > "$HOME/bashrc-ran"\n');
writeFileSync(join(shimDir, 'bash'), '#!/bin/sh\nprintf "%s\\n" "$1" > "$HOME/bash-first-arg"\nexec /bin/bash "$@"\n', { mode: 0o755 });
const STARTUP_ENV = {
  BASH_ENV: join(shellHome, '.bashrc'), ENV: join(shellHome, '.bashrc'),
  SHELLOPTS: 'xtrace', BASHOPTS: 'extdebug', PS4: 'startup-trace', NODE_OPTIONS: '--trace-warnings',
};
const childEnv = WT.renderChildEnv(STARTUP_ENV);
for (const key of Object.keys(STARTUP_ENV)) ok(`the render environment drops ${key}`, !Object.hasOwn(childEnv, key));
const record = join(shimDir, 'child-env.txt');
writeFileSync(join(shimDir, 'node'), `#!/bin/sh\nenv >> '${record}'\nexec '${process.execPath}' "$@"\n`);
chmodSync(join(shimDir, 'node'), 0o755);
const SECRETS = {
  CLOUDFLARE_API_TOKEN: 'sentinel-cf-token', CF_CURL_TOKEN: 'sentinel-cf-curl', AWS_SECRET_ACCESS_KEY: 'sentinel-aws',
  AWS_ACCESS_KEY_ID: 'sentinel-aws-id', WP_SALT: 'sentinel-wp-salt', TF_VAR_mysql_password: 'sentinel-tfvar', MYSQL_PASSWORD: 'sentinel-mysql',
  SPIKE_TOKEN: 'sentinel-spike', TURNSTILE_SECRET: 'sentinel-turnstile', GITHUB_TOKEN: 'sentinel-gh', NPM_TOKEN: 'sentinel-npm',
};
try {
  renderUserParts('one', 'https://wp-one.sub.workers.dev', {
    ...baseEnv, ...STARTUP_ENV, HOME: shellHome, PATH: `${shimDir}:${process.env.PATH}`, OBSERVABILITY: '1', ...SECRETS,
  });
} catch (e) { console.log('render for the env record threw:', e.message); }
const shellArgs = join(shellHome, 'bash-first-arg');
ok('the render child starts Bash with --norc', existsSync(shellArgs) && readFileSync(shellArgs, 'utf8') === '--norc\n');
ok('the render child leaves the .bashrc marker absent', !existsSync(join(shellHome, 'bashrc-ran')));
const seen = existsSync(record) ? readFileSync(record, 'utf8') : '';
ok('the render child ran (the shim recorded an environment)', /^PATH=/m.test(seen));
ok('the render child keeps the setting it reads (OBSERVABILITY)', /^OBSERVABILITY=1$/m.test(seen));
for (const [k, v] of Object.entries(SECRETS)) ok(`the render child does not get ${k}`, seen !== '' && !seen.includes(v));
// Conformance (ernst, #2269): a conformance render compares TURNSTILE_SECRET with the public always-pass test value inside the
// child. The value is read from deploy/conformance.sh (one source). A real-looking value is never passed to the child.
const confSrc = readFileSync(join(root, 'deploy/conformance.sh'), 'utf8');
const TEST_SECRET = /^CONFORMANCE_TURNSTILE_SECRET=(\S+)$/m.exec(confSrc)[1];
const TEST_SITEKEY = /^CONFORMANCE_TURNSTILE_SITEKEY=(\S+)$/m.exec(confSrc)[1];
const confEnv = (secret) => ({
  ...baseEnv, PATH: `${shimDir}:${process.env.PATH}`, CONFORMANCE: 'on', THROWAWAY: '1', IMPORT_MU_PLUGINS: 'pf-conformance-throwaway.php',
  TURNSTILE_LOGIN: 'off', TURNSTILE_LOSTPASSWORD: 'off', TURNSTILE_SITEKEY: TEST_SITEKEY, TURNSTILE_SECRET: secret,
});
let confOk = false;
try { renderUserParts('one', 'https://wp-one.sub.workers.dev', confEnv(TEST_SECRET)); confOk = true; } catch (e) { console.log('conformance render threw:', (e.stderr || e.message).slice(0, 200)); }
ok('a conformance render with the always-pass test pair renders (ernst repro)', confOk);
const REAL = 'sentinel-real-turnstile-secret-0x4AAAAAAA';
rmSync(record, { force: true });
let realRefused = false;
try { renderUserParts('one', 'https://wp-one.sub.workers.dev', confEnv(REAL)); } catch (e) { realRefused = /always-pass TURNSTILE_SECRET/.test(e.stderr || e.message); }
const seenReal = existsSync(record) ? readFileSync(record, 'utf8') : '';
ok('a conformance render with a real-looking TURNSTILE_SECRET is refused', realRefused);
ok('the real-looking TURNSTILE_SECRET never reaches the child', !seenReal.includes(REAL));
ok('the test value is the public always-pass constant read from conformance.sh', /^1x0+AA$/.test(TEST_SECRET));
// A credential-shaped name is refused on the list. The named exceptions are settings, not secrets.
const CRED_SHAPE = /PASSWORD|PASSWD|(^|_)(TOKEN|SECRET|SALT|PWD|CRED|CREDS|CREDENTIALS?|PRIVATE|DSN|CLIENT_ID)(_|$)|(^|_)KEYS?(_|$)|API_KEY|_B64$|_URL$|^AWS_|^TF_VAR_|^PLANETSCALE|^MYSQL_PWD$/;
const CRED_OK = new Set(['APP_PASSWORD_HEADROOM', 'TURNSTILE_LOSTPASSWORD', 'LEAN_BASE_URL', 'PF_ENGINE_BASE_URL']);
const shaped = RENDER_ENV_ALLOW ? RENDER_ENV_ALLOW.filter((k) => CRED_SHAPE.test(k) && !CRED_OK.has(k)) : null;
ok(`no credential-shaped name is on the render allowlist (found: ${shaped ? shaped.join(' ') || 'none' : 'no list'})`, !!shaped && shaped.length === 0);
// The names left out by hand are asserted by exact name, so the guard above is not the only line.
// TURNSTILE_SECRET is not on the list by name: renderChildEnv passes it only when it equals the public always-pass test value
// (checked below). It is absent from this list on purpose, and conditional in code.
const MUST_NOT = ['TURNSTILE_SECRET', 'WP_SALT', 'WP_CLI_DEV_KEYS_B64', 'R2_CRED_FILE', 'MYSQL_ACCESS_CLIENT_ID', 'MYSQL_ACCESS_CLIENT_SECRET', 'MYSQL_PASSWORD', 'MYSQL_PWD',
  'CLOUDFLARE_API_TOKEN', 'CF_CURL_TOKEN', 'SPIKE_TOKEN', 'INVOICE_TOKEN', 'SNAPSHOT_TOKEN', 'TURNSTILE_SECRET', 'CONFORMANCE_TURNSTILE_SECRET',
  'ADMIN_PASSWORD', 'PGPASSWORD', 'DATABASE_URL', 'SSH_PRIVATE_KEY', 'GITHUB_TOKEN', 'NPM_TOKEN'];
for (const k of MUST_NOT) ok(`${k} is not on the render allowlist`, !!RENDER_ENV_ALLOW && !RENDER_ENV_ALLOW.includes(k));
// Every entry is a name the render path can read: a variable shape, none of the prose, shellcheck or bash-special words.
ok('every allowlist entry is a plain variable name', !!RENDER_ENV_ALLOW && RENDER_ENV_ALLOW.every((k) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && !/^SC\d+$|_$/.test(k)));
// The guard itself: it flags WP_SALT and the other shapes (so it would have failed with WP_SALT on the list).
ok('the credential guard flags WP_SALT and the other credential shapes', ['WP_SALT', 'WP_CLI_DEV_KEYS_B64', 'R2_CRED_FILE', 'MYSQL_ACCESS_CLIENT_ID', 'ADMIN_PASSWORD', 'PGPASSWORD', 'DATABASE_URL', 'SSH_PRIVATE_KEY', 'STRIPE_KEY']
  .every((k) => CRED_SHAPE.test(k) && !CRED_OK.has(k)));
rmSync(shimDir, { recursive: true, force: true });

if (fail) {
  console.error(`${fail} failed, ${pass} passed`);
  process.exit(1);
}
console.log(`all passed (${pass})`);
