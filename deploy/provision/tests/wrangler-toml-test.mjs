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
const t1 = assembleWranglerToml({ ...baseParts, origin: `https://x/${hostile}`, http_allow: hostile });
const p1 = parse(t1);
const v1 = p1.status === 0 ? JSON.parse(p1.stdout).vars : null;
ok('a quote, backslash and newline in origin round-trip through TOML', !!v1 && v1.SITE_ORIGIN === `https://x/${hostile}`);
ok('the same in HTTP_ALLOW_HOSTS round-trip', !!v1 && v1.HTTP_ALLOW_HOSTS === hostile);
let refused = false;
try { assembleWranglerToml({ ...baseParts, php_env: "pro'd" }); } catch (e) { refused = e instanceof WranglerTomlError && /PHP_ENV/.test(e.message); }
ok('a single quote in php_env is refused by name', refused);
const t0 = assembleWranglerToml(baseParts);
ok('a plain value is emitted byte-for-byte as before', t0.includes('SITE_ORIGIN = "https://wp-one.sub.workers.dev"\n') && t0.includes("PHP_ENV = 'production'\n"));

if (fail) {
  console.error(`${fail} failed, ${pass} passed`);
  process.exit(1);
}
console.log(`all passed (${pass})`);
