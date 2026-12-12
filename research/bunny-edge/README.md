# Pagefeather on Bunny Edge Scripting

Can a single WordPress site use the Pagefeather engine in Bunny Edge Scripting
and keep its data in Bunny Database? This research starts with a local Deno
test. It measures SQL round trips before an edge deployment.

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
