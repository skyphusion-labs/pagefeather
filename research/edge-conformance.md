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
--sqlite-checkout SQLITE --wp-rehearsal-theme ZIP. This stripped PHP fixture
does not contain the full upstream browser assets. For both builds use the
matching PHP sources for WASI_COMPACT_FILEINFO_SOURCE and WASI_OPCACHE_SOURCE.
Follow the WASI build instructions with these additions.

1. Build with WASI_OPCACHE_PRIME=1 and no FastEdge host imports. Run
   prime-woo-opcache.py --wp --wasmtime WASMTIME --artifact PRIME_COMPONENT
   --sdk PHP_SDK --fixture FIXTURE --cache CACHE to seal the local file cache.
2. Unset WASI_OPCACHE_PRIME. Build the same fixture with WASI_OPCACHE_CACHE=CACHE
   and the normal FastEdge secrets and cache imports. Validate the component.
3. Provision a dedicated empty SQLite snapshot relay with durable-worker.mjs,
   fixture and asset tables and site-login-budget.sql. This path uses D1.
   Wait for authenticated GET /fixture to return 204 with ETag "0".
4. Run site-deploy.py add RUN --kind sqlite --bridge-config CONFIG
   --artifact COMPONENT --build BUILD_ID --wordpress FIXTURE/wordpress
   --wp-rehearsal --gcore-token-file TOKEN_FILE. Use the generated HTTPS
   origin with /site appended. Read login_password from private owner.json
   for the fixture account. The setup password changes during seeding.

## Provider job

Pass ADMIN_PASSWORD through the job environment. Run
`python3 -I research/edge-conformance.py EDGE --base-url URL --run-dir NEW`
with EDGE set to wasmer or fastedge. The client runs seed.py with SEED_NO_WOO=1
and then runner.py prepare --suite wp --cache off. Exit zero requires both.
The last line reports edge, suite, seed, prepare and upstream (null).
On failure, stop the job. Preserve only sanitized diagnostics. NEW/seed and
NEW/env contain credentials and must never be published.

Always run provider cleanup, including after a partial failure. For Wasmer use
deploy-example.py remove RUN --confirm OWNER/NAME --discard-uploads
--discard-database. For FastEdge use site-deploy.py remove RUN with the token
file, then remove the dedicated relay and database. Verify absence against
the provider APIs. The shared workflow owns START, COLLECT and formal results.
