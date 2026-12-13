# Pagefeather on Bunny Edge Scripting

Can a single WordPress site use the Pagefeather engine in Bunny Edge Scripting
and keep its data in Bunny Database? This research starts with a local Deno
test. It measures SQL round trips before an edge deployment.

Use the [team handoff](HANDOFF.md) for the combined MySQL and media candidate,
its disposable fixture, and the installation and conformance research plan.

## What was tested

On 2026-12-12, the pinned PHP 8.3.36 engine ran under stock Deno 2.9.9.
The [local runtime](../../runtime/deno/README.md) installed WordPress,
signed in, published a post, and uploaded an image. The post, login session,
and image survived a restart. The test passed with direct SQLite and with a
loopback SQL service implementing the HTTP pipeline. In the HTTP test, media
stayed in local SQLite.

A separate live probe used an empty Bunny Database with one primary region.
It inserted a row in an interactive transaction with `BEGIN IMMEDIATE`, read
it on a later HTTP request with the same session, and sent `ROLLBACK` on a
separate request. A fresh session saw the original committed row only.
Bunny Database uses a session token called a baton to link the requests.
The probe ran SQL only. [Bunny SQL API](https://bunny.net/docs/database/connect/sql-api#interactive-sessions)

No Edge Script ran Pagefeather in these tests.

## Script size and startup

A WordPress-only build used the pinned engine identified in
[the runtime lock](../../runtime/engine.lock). A sizing build of the
JavaScript core was 225 KB minified. The Bunny SDK and deployment adapter
were outside that sizing build. The PHP Wasm file was 12.14 MB raw or 4.99 MB
with gzip. The WordPress archive was 6.84 MB. The proposed script would
fetch the Wasm and the archive as separate files. Bunny shows this pattern
in its [Wasm template](https://github.com/BunnyWay/es-wasm-application/blob/main/src/main.ts).

Five cold starts of the earlier local build reached the listening state in
272 to 285 ms. The first home page then took 366 to 496 ms. Process resident
memory was 246 to 252 MiB at startup and 349 to 401 MiB after the first home
page. The measurements used local files and SQLite on macOS. Process
resident memory and Bunny's active isolate memory measure different things.
The earlier build also loaded public files into PHP memory. The local
rehearsal in this change serves those files separately and loads
WordPress files from the archive on demand.

[Bunny's documented Edge Scripting limits](https://bunny.net/docs/scripting/limits),
read on 2026-12-12, are 10 MB of script code, 500 ms of startup, 128 MB of
active memory per isolate, and 50 subrequests per request. The CPU budget is
30 seconds per request, with up to 10 subrequests in flight. These figures
are platform limits. The local timings do not establish how the build fits
at the edge.

## SQL request profile

The profile counts HTTP calls from the local SQL bridge, including the call
that closes the session. It uses plain WordPress and a disposable SQLite
database. It omits requests for engine files, static assets, and media bytes.

| Workload | Both optimizations off | Option priming only | Both optimizations on |
| --- | ---: | ---: | ---: |
| First post publish | 65 | 58 | 46 |
| Subsequent post publishes | 63 | 56 | 45 |
| Image upload | 36 | 30 | 25 |
| First post read after restart | 25 | 19 | 19 |

Option priming uses the WordPress request cache. Publishing used
12 to 13 reads of translator metadata across five core tables. The proposed
schema prefetch batches those lookups in the local HTTP bridge, holds the
results for one request, and discards them after schema changes. It falls
back to individual lookups on databases with triggers. A fresh build and all
three HTTP test modes passed locally. Schema prefetch saved 11 to 12 HTTP
calls per publish beyond option priming, leaving 4 to 5 requests for other
work under the documented edge limit.

## Run the local comparison after security review

Use the [local build steps](../../runtime/deno/README.md). Run these commands
from the repository root. Each run creates a disposable local database.

```sh
python3 -I runtime/tests/deno-smoke.py --http-sql --profile-sql --no-option-prime --no-schema-prefetch
python3 -I runtime/tests/deno-smoke.py --http-sql --profile-sql --no-schema-prefetch
python3 -I runtime/tests/deno-smoke.py --http-sql --profile-sql
```

## Open questions

- Measure the PHP engine boot and the first WordPress request on Bunny. Verify
  that its managed runtime supports the engine's asynchronous WebAssembly
  calls. Record startup, active isolate memory, and subrequests.
- Measure the combined SQL, engine, and asset requests on Bunny. The 45 to 46
  measured SQL calls per publish leave little room for cold asset fetches
  under the 50-subrequest limit.
- Verify schema consistency with concurrent writes or changes from another
  instance. The local rehearsal uses one process with exclusive access to its
  SQL database.
- Add an edge host adapter and a persistent media backend before deploying a
  site. The local rehearsal does not provision a Bunny Storage zone.

## Follow-up local measurements

The reviewed build repeated the SQL counts above with both optimizations on.
Five starts of the direct SQLite mode on macOS reached the listening state in
78 to 125 ms. The first home page took 711 to 1,065 ms after listening.
Resident process memory was 88.6 to 89.4 MiB at listening and 210.0 to
273.0 MiB after the first home page. These measurements include local Deno
and PHP and cannot establish Bunny isolate memory use.

The approved baseline traced these statements as the first two SQL requests
on all three publishes, the image upload, and the cold post read. The first
request enables SQLite foreign keys. The second reads the pinned translator's
saved driver version once. The experimental
`--prefetch-driver-version` switch combines those two operations when the
translator reads the version immediately. Run the profiled HTTP smoke test
with and without the switch after security review. The expected saving is
one SQL request per matching page request.

```sh
python3 -I runtime/tests/deno-smoke.py --http-sql --profile-sql
python3 -I runtime/tests/deno-smoke.py --http-sql --profile-sql --prefetch-driver-version
```

## Disposable Edge Scripting run on 2026-12-13

The standalone runtime probe executed an asynchronous WebAssembly import on
Bunny. The prepared Pagefeather engine then returned `8.3.36:echo-ok` from a
PHP round trip through JavaScript. Three cold PHP probes took 383 to 535 ms
to fetch, compile, and instantiate the engine inside the request. They used
24 MiB of Wasm memory and one asset request each.

The WordPress probe served the default home page and REST collection, accepted
a WordPress cookie login, issued a REST nonce, published a post, and read the
post back. The script used a separate Bunny Database and served the Wasm
and WordPress ZIP from a disposable storage delivery hostname. Each file is
verified against its SHA-256 digest before use.

Two platform details mattered:

- Bunny's SQL response includes a regional `base_url`. The same configured
  database endpoint accepts subsequent batons. The bridge keeps the bearer
  token on that endpoint throughout the request.
- The new script's Pull Zone stripped response cookies by default. Setting
  `DisableCookies` to `false` on that zone enabled the WordPress test and
  login cookies. Probe responses use `Cache-Control: no-store`.

The first home page on a database imported directly after installation took
88 SQL calls and two asset fetches in one live run. The later smoke test on
that database passed after the first page had populated site data. To avoid
requiring that above-budget request, render the home page locally for the
final origin before importing the SQLite fixture. This is a synthetic-site
preparation step. Schema installation and the first theme setup do not run
inside a live request.

| Workload | DE baseline SQL + assets | NY optimized SQL + assets | NY optimized wall time |
| --- | ---: | ---: | ---: |
| Home | 29 + 2 | 27 + 2 | 4.29 s |
| REST collection | 22 + 2 | 20 + 2 | 3.52 s |
| Login form | 10 + 2 | 9 + 2 | 2.27 s |
| Login | 15 + 0 | 14 + 2 | 2.98 s |
| REST nonce | 13 + 2 | 15 + 0 | 2.64 s |
| Publish | 45 + 0 | 44 + 2 | 5.91 s |
| Read the published post | 18 + 2 | 17 + 2 | 2.94 s |

The DE publish took 18.75 s on a warm instance. The NY publish took 5.91 s
on a cold instance. These runs varied database region and SQL optimization
together. They do not isolate either effect. PHP's Wasm memory reached
63.6 MiB in the NY run. That value covers the Wasm heap and cannot represent
total isolate memory. A second NY smoke run on the same deployment passed
all seven requests and returned 404 without the probe token. Its warm publish
used 43 calls and took 5.45 s. Its largest recorded Wasm heap was 75.3 MiB.

The smoke test enforces Bunny's documented 50-subrequest limit, including
asset fetches and SQL session cleanup. The NY cold publish used 46. This
run covers the prepared default site and the routes listed above. Media
storage, taxonomy-heavy edits, scheduled jobs, and plugin conformance need
separate tests. [Bunny scripting limits](https://bunny.net/docs/scripting/limits)

### Reproduce the disposable run

Prepare the [local Deno runtime](../../runtime/deno/README.md) and install a
disposable WordPress site with a synthetic password. Bundle the Edge Script
from the repository root and keep the bundle in the private fixture directory
(mode 0700).

```sh
npm exec --yes --package=esbuild@0.28.2 -- esbuild \
  research/bunny-edge/wordpress.mjs --bundle --format=esm --minify \
  '--external:npm:*' --external:events --loader:.php=text \
  --log-override:duplicate-object-key=silent --outfile="$fixture_dir/pagefeather-bunny.mjs"
```

Use a standalone script with its system hostname, an empty Bunny Database,
and a storage-backed delivery hostname for `php.wasm` and `site.zip`.
Copy the prepared `runtime/vendor/php_8_3.wasm` and `runtime/build/site.zip`
to those asset paths. Allow response cookies on the script's Pull Zone.
Use these commands after replacing the shell variables with the disposable
resource addresses and local file paths.

```sh
(cd runtime && deno run --no-prompt --node-modules-dir=manual \
  --allow-env=NODE_ENV --allow-read=.,"$fixture_dir" --allow-write="$fixture_dir" \
  ../research/bunny-edge/warm-fixture.mjs "$fixture_dir" "$bunny_origin")
python3 -I research/bunny-edge/seed.py "$fixture_dir/wordpress.sqlite" \
  "$bunny_origin" "$database_url" --token-file "$database_token_file"
bunny scripts env push "$probe_env_file" --id "$script_id" --all \
  --secrets PROBE_TOKEN,WORDPRESS_SALT,BUNNY_SQL_TOKEN
bunny scripts deploy "$fixture_dir/pagefeather-bunny.mjs" "$script_id"
python3 -I research/bunny-edge/smoke.py "$bunny_origin" \
  --token-file "$probe_token_file" --password-file "$wordpress_password_file"
```

The script environment uses `PROBE_ORIGIN` and `PROBE_ASSETS` for the two
origins. Set `PHP_WASM_SHA256` and `SITE_ZIP_SHA256` to the digests of the
uploaded files. Set `BUNNY_SQL_URL` to the HTTPS `/v2/pipeline` endpoint.
Use `PROBE_OPTIMIZED=1` for the startup schema batch and the local response
to fixed translator projections. Use `PROBE_ENGINE_ONLY=1` to run the PHP
probe before connecting WordPress; omit it or set it to `0` for WordPress.
Use distinct random secrets for `PROBE_TOKEN` and `WORDPRESS_SALT`, with
64 lowercase hexadecimal digits for the salt. Keep the environment file and
the WordPress password outside the repository.

## Save media and fonts in Bunny Storage

Create a private Storage zone for WordPress media. Its HTTP API endpoint
includes the zone name and trailing slash, for example
`https://ny.storage.bunnycdn.com/your-media-zone/`. Set
`BUNNY_STORAGE_ENDPOINT` to that URL. Store the zone password in
`BUNNY_STORAGE_ACCESS_KEY` as a script secret. Use the zone password from
the Storage dashboard. [Bunny Storage HTTP API](https://bunny.net/docs/storage/http)

The probe uses the existing WordPress upload stream. Media keys start with
`uploads/`. Font Library files go under `uploads/fonts/`. WordPress serves
both under `/wp-content/uploads/` through the token-gated Edge Script.
The probe sends `Cache-Control: no-store` for these responses.

Run the smoke test against an installed disposable site with a WordPress
application password for the synthetic admin. Pass an independent copy
of the Storage API URL and password in a private JSON file with the
fields `endpoint` and `accessKey`.

```sh
python3 -B research/bunny-edge/media-smoke.py "$bunny_origin" \
  --token-file "$probe_token_file" --password-file "$application_password_file" \
  --storage-access-file "$storage_access_file" --font "$woff2_test_file"
```

The test sends the Media and Font Library uploads to WordPress. It reads
the exact bytes through the Edge Script and the private Storage API, then
checks both files disappear when deleted in WordPress. The private API
honors byte ranges and conditional reads. The tested script's pull zone
did not pass the browser's `Range` or `If-None-Match` headers to the script.
