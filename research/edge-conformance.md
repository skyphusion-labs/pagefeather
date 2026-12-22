# Disposable WordPress preparation on Wasmer and FastEdge

These checkout-only jobs exercise the WordPress seed and preparation contract.
They do not run upstream tests or produce a score. Use a fresh site, empty
database, private job directory and a unique name for each job. Both sites
serve public requests during the rehearsal. Keep the deployment receipts,
passwords and client logs private. Set umask 077, CONFORMANCE=on and THROWAWAY=1.
Use the Twenty Twenty-One ZIP pinned in tests/conformance/themes-wp.txt.

## Wasmer

Run research/wasmer-edge/prepare-conformance.py RUN --engine ENGINE --theme ZIP
--owner OWNER --name pf-wp-SUFFIX with a new lowercase alphanumeric suffix
of 5 to 16 characters. ENGINE is the extracted Wasmer engine from the
0.7.2 operator. Use deploy-example.py deploy RUN with its token file.
This job requests managed MySQL and persistent uploads in fr-roub1.
Use the generated HTTPS origin without a trailing slash and the initial
pagefeather account password.

## Gcore FastEdge

Use research/wasi-edge/wordpress.py stage ARCHIVE FIXTURE --binary-seed
--sqlite-checkout SQLITE --wp-rehearsal-theme ZIP. Use this stripped tree for PHP.
For the browser fixture, repeat the stage command with a new output directory
and --browser-site. With --wp-rehearsal-theme, this produces a static-only
tree of gzip-encoded assets. Use the same 12-digit hexadecimal WASI_BUILD_ID,
WordPress archive, SQLite checkout and theme ZIP for both components. Use the
matching PHP sources for WASI_COMPACT_FILEINFO_SOURCE and WASI_OPCACHE_SOURCE.
Follow the WASI build instructions with these additions.

1. Build with WASI_OPCACHE_PRIME=1 and no FastEdge host imports. Run
   prime-woo-opcache.py --wp --wasmtime WASMTIME --artifact PRIME_COMPONENT
   --sdk PHP_SDK --fixture FIXTURE --cache CACHE to seal the local file cache.
2. Unset WASI_OPCACHE_PRIME. Build the same fixture with WASI_OPCACHE_CACHE=CACHE
   and the normal FastEdge secrets and cache imports. Build the separate
   asset tree with those imports and neither OPcache cache nor prime flags.
   Validate both components with wasm-tools validate.
3. Provision a dedicated empty SQLite snapshot relay with durable-worker.mjs,
   fixture and asset tables and site-login-budget.sql. This path uses D1.
   Wait for authenticated GET /fixture to return 204 with ETag "0".
4. Run site-deploy.py add RUN --kind sqlite --bridge-config CONFIG
   --artifact COMPONENT --build BUILD_ID --wordpress FIXTURE/wordpress
   --wp-rehearsal --assets-artifact ASSETS --gcore-token-file TOKEN_FILE.
   Terraform creates two apps in separate state directories. The asset origin
   must refuse anonymous direct reads. Check the binding, matching build and
   public theme, admin CSS and editor JS through site-deploy.py check.
   Recreate both components together to change the build. Use the generated HTTPS
   origin with /site appended. Read login_password from private owner.json
   for the fixture account. The setup password changes during seeding.

FastEdge starts with the fixture theme and plain permalinks. For a separate
settings rehearsal before seeding, set B to the generated HTTPS origin plus
/site and ADMIN_PASSWORD to the private setup password. With both throwaway
flags still set, run `python3 -I research/wasi-edge/check-wp-settings.py`.
It checks the marker, logs in, submits the permalink form and activates
the other pinned theme through its nonce-bearing link. Each operation
requires a 302 to the expected admin URL and an independent readback.
Run it twice to leave the fixture theme active and a date-based permalink
structure for the seed to change. Keep both cases in the upstream suite.

## Provider job

Pass ADMIN_PASSWORD through the job environment. Run
`python3 -I research/edge-conformance.py EDGE --base-url URL --run-dir NEW`
with EDGE set to wasmer or fastedge. The client runs seed.py with SEED_NO_WOO=1
and then runner.py prepare --suite wp --cache off. Exit zero requires both.
The last line reports edge, suite, seed, prepare and upstream (null).
On failure, stop the job. Preserve only sanitized diagnostics. NEW/seed and
NEW/env contain credentials and must never be published.

## Cache-off browser rehearsal

Report this condition with every FastEdge editor result, including upstream
results. The FastEdge rehearsal fixture adds `wp.apiFetch` middleware on
`post-new.php` and `post.php`. Within one editor document, each write waits
for the previous write to finish. Stock WordPress does not order these
writes. Reads can still run in parallel. Two separate clients can write
against the same SQLite revision, so one can still receive HTTP 409.

Run `node research/edge-browser.cjs` with Playwright available through
NODE_PATH from the WordPress test checkout. Use its Chromium installation
or specify the matching executable in PF_CHROMIUM. Keep the throwaway flags,
pass B as the exact job URL, and supply WP_USERNAME and WP_PASSWORD from
the private seed output. Use a separate process without provider credentials.
The browser blocks other origins and disables its cache. It checks the marker,
theme, login, dashboard, posts, media, profile, general settings and editor.
It checks each admin destination for its own markup and reports missing
screens before opening the editor. It saves a draft and reads it back over
REST. Exit zero requires a successful read and no recorded HTTP errors.
This is a preparation check. It does not create an upstream result.

## Teardown

Always run provider cleanup, including after a partial failure. For Wasmer use
deploy-example.py remove RUN --confirm OWNER/NAME --discard-uploads
--discard-database. For FastEdge use site-deploy.py remove RUN with the token
file. This removes the PHP app, then the asset app and the shared secrets.
Then remove the dedicated relay and database. Verify absence against
the provider APIs. The shared workflow owns START, COLLECT and formal results.
