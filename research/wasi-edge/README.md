# Standard WASI HTTP research

Can a standard WASI HTTP runtime execute PHP and the WordPress core
without a server process? This Research component accepts a WASI
Preview 2 HTTP request, starts embedded PHP, and reads four files from
the WordPress archive pinned in `runtime/build.sh`. The PHP probe writes
to an in-memory SQLite database, reads the result, and runs that result
through a WordPress filter.

The component uses a PHP 8.5.9 SDK to test the host interface. Spin
can mount a staged WordPress fixture at `/pf-site`. Each request
loads a build-time WordPress seed into SQLite, runs the main query,
and serves either the theme-rendered homepage or a proof that queries
the WordPress posts REST route. Pagefeather's pinned PHP build, durable
databases, and writable media remain open. These tests require no
provider credentials or conformance bucket. The hosted smoke uses a separate
FastEdge API key and a disposable app.

## Build and verify

Use the [WASI SDK 33.0 release](https://github.com/WebAssembly/wasi-sdk/releases/tag/wasi-sdk-33),
the [PHP WASI SDK 2.9.8 archive](https://github.com/swoole/phpx/releases/tag/v2.9.8),
[wit-bindgen 0.64.1](https://github.com/bytecodealliance/wit-bindgen/releases/tag/v0.64.1)
and the [WASI HTTP 0.2.8 WIT files](https://github.com/WebAssembly/wasi-http/tree/v0.2.8/wit).
The PHP SDK and the HTTP adapter use the same WASI interfaces. The
generator gives the adapter's C symbols separate names at link time.
The exported interface is `wasi:http/incoming-handler@0.2.8`.

From the repository root, supply paths to the unpacked tools and the
WordPress ZIP. The build checks the ZIP against the runtime pin.

```sh
WASI_SDK="$wasi_sdk" PHP_WASI_SDK="$php_sdk" WIT_BINDGEN="$wit_bindgen" \
  WASI_HTTP_WIT="$wasi_http_wit" WORDPRESS_ARCHIVE="$wordpress_zip" \
  bash research/wasi-edge/build.sh "$out"

wasm-tools validate "$out/pagefeather-wasi.wasm"
python3 research/wasi-edge/smoke.py fastedge "$out/pagefeather-wasi.wasm" --runner "$fastedge_run"
python3 research/wasi-edge/smoke.py spin "$out/pagefeather-wasi.wasm" --runner "$spin"
```

The smoke checks two successful requests and two refused requests
on each host. The FastEdge smoke sets a 1 second execution limit
and a 128 MiB memory limit. The test does not measure peak memory.

## Boot and render the WordPress fixture

Use a clean checkout of the SQLite Integration pinned by
`runtime/build.sh`. The stage command builds a separate fixture
directory. It includes the same SQLite driver as the Pagefeather
build and a small classic theme. Staging uses local PHP with PDO SQLite
to install the synthetic site and export its database. The seed has
no usable login password. The component reloads the seed into a new
in-memory database on every request.

```sh
python3 research/wasi-edge/wordpress.py stage "$wordpress_zip" "$site" \
  --sqlite-checkout "$sqlite_checkout"
python3 research/wasi-edge/smoke.py spin "$out/pagefeather-wasi.wasm" \
  --runner "$spin" --site "$site"
```

The mounted smoke checks the title and first post in the rendered
homepage and in the REST response. The WASI HTTP adapter writes the
page in chunks of at most 4096 bytes, the standard's limit for one
blocking stream write. The mount holds the code and theme. The
database has the same initial contents on each request.

## Build a self-contained component

The FastEdge local runner has no filesystem mount option. Use
[wasi-vfs 0.6.3](https://github.com/kateinoigakukun/wasi-vfs/releases/tag/v0.6.3)
to pack the staged WordPress tree into the core module before
componentization. The core links against the Preview 1 filesystem
ABI. The final component still exports Preview 2 WASI HTTP. No host
mount is needed.

Use [wasm-tools 1.264.0](https://github.com/bytecodealliance/wasm-tools/releases/tag/v1.264.0)
and the pinned [Preview 1 reactor adapter](https://github.com/bytecodealliance/WASI-Virt/blob/5b0c24a48302e45babbb7cf0c4bbaf01c9d1de49/lib/wasi_snapshot_preview1.reactor.wasm)
with SHA-256
`4d901f97f9173acb190fd29c174241cca2d3d8657792385d329923b6ccd413f5`.
The packer needs the executable and static library from the release.
The PHPX build still handles outbound HTTP through WASI HTTP.
POSIX services and protocol lookups return unsupported in this build.

```sh
WASI_SDK="$wasi_sdk" PHP_WASI_SDK="$php_sdk" WIT_BINDGEN="$wit_bindgen" \
  WASI_HTTP_WIT="$wasi_http_wit" WORDPRESS_ARCHIVE="$wordpress_zip" \
  WASI_VFS="$wasi_vfs" WASI_VFS_LIB="$wasi_vfs_lib" WASM_TOOLS="$wasm_tools" \
  WASI_REACTOR_ADAPTER="$reactor_adapter" \
  bash research/wasi-edge/build.sh "$out" --embed "$site"
python3 research/wasi-edge/smoke.py fastedge "$out/pagefeather-wordpress.wasm" \
  --runner "$fastedge_run" --embedded-site
python3 research/wasi-edge/smoke.py spin "$out/pagefeather-wordpress.wasm" \
  --runner "$spin" --embedded-site
```

## Test a disposable hosted FastEdge app

The live script is for this synthetic site fixture. It verifies the
uploaded binary by its checksum, uses the generated hostname, and
deletes the app and binary after the test. The output JSON records
what it created and what it verified. Use a new private file path and
an active PAYG account within its included requests.

```sh
python3 research/wasi-edge/fastedge-live.py "$out/pagefeather-wordpress.wasm" \
  "$run/evidence.json" --token-file "$gcore_token"
```

## Exercise a WordPress site with durable REST writes

Stage the ordinary WordPress fixture with `--binary-seed` and build it
with FastEdge Secrets Manager. Use a fresh durable bridge for the
site. The bridge keeps a single versioned SQLite snapshot and accepts a
write only when its revision matches the one the request loaded.

```sh
python3 research/wasi-edge/fastedge-live.py "$out/pagefeather-wordpress.wasm" \
  "$run/site.json" --token-file "$gcore_token" \
  --durable-config "$run/bridge.json" --site --binary-seed
```

The private fixture serves the WordPress front page at `/site/`.
The first setup request creates a WordPress application password,
which the harness holds in memory. The standard WordPress posts REST
endpoint checks that password before accepting writes. The smoke
checks the private gate, setup replay, and authenticated post
creation and editing. It then checks the updated post through a
separate REST read and front-page request.

For the browser smoke, build the runtime from the ordinary stage.
Build a second component from the same WordPress version staged with
`--browser-site`. Pass that component as `--assets-artifact`.

```sh
python3 research/wasi-edge/fastedge-live.py "$out/pagefeather-wordpress.wasm" \
  "$run/browser.json" --token-file "$gcore_token" \
  --durable-config "$run/bridge.json" --site --binary-seed --browser-site \
  --assets-artifact "$assets/pagefeather-wordpress.wasm"
```

Add `--site-wordpress "$site/wordpress"` to have the staged WordPress
core hash a generated browser password on the operator machine. This
removes password hashing from the one-time setup request. WordPress
still verifies the password during login. The harness holds the
plaintext passwords in memory.

The browser smoke verifies the login form, the anonymous admin
redirect, the WordPress session cookies, the authenticated dashboard,
and core CSS and JavaScript. All test routes require the private probe
header by default. Add `--public-site` to serve the test site's
homepage, WordPress REST routes, login, admin and browser assets
without that header. Setup still requires the probe header. REST
writes and admin still use WordPress authentication. The assets app
uses a separate authenticated request, and the proxy accepts at most
256 KiB for each asset. The combined browser
component exceeded the hosted plan's memory limit on the first page.

[Stack readiness gates](HANDOFF.md)
[Site change request #2711](https://github.com/skyphusion-labs/pagefeather/issues/2711)
[Browser change request #2712](https://github.com/skyphusion-labs/pagefeather/issues/2712)

## Exercise durable PNG and WOFF2 uploads

Add this table to the disposable D1 database used by the site bridge.

```sql
CREATE TABLE site_asset (digest TEXT PRIMARY KEY, content BLOB NOT NULL) STRICT;
```

Apply [site-login-budget.sql](site-login-budget.sql) to the dedicated D1
binding. The fixture shares a 30-request minute budget across login POSTs and
REST requests with a Basic authorization header. Ordinary homepage
requests never charge this budget. A public client can still exhaust
it and cause a site-wide login and application-password lockout until
the next minute. The generated FastEdge hostname currently has no
verified client-address signal for a per-client budget.

Add `--site-media "$run/fixture.png"` to the browser smoke command.
The test sends the raw PNG body to WordPress's media REST endpoint
with an application password. WordPress creates the attachment and
stores its metadata in the site snapshot. The bridge stores the file
bytes separately, keyed by SHA-256. Another request reads the file
through its WordPress upload URL with the saved browser cookie.

Pass `--site-font "$run/fixture.woff2"` to add a font family and
face through the WordPress Font Library REST routes. The harness sends
one raw WOFF2 with its face settings and a separate browser-authenticated
request reads the stored file. WordPress records the source URL and
font filename in the site snapshot.

The bridge commits the file and its WordPress metadata in one D1
transaction and checks the snapshot revision. A stale write returns
409 from WordPress and stores no new file. Deploy the updated bridge
before installing this runtime. The bridge keeps its previous
snapshot and file routes so the prior runtime can still use it.

Run `node --test research/wasi-edge/durable-worker.test.mjs` to check
the transaction SQL against a local SQLite database. The test sends
competing writes, checks the saved bytes, and verifies rollback after
a SQL failure.

The test transport caps uploads at 64 KiB and supports PNG originals
and WOFF2 fonts.
It keeps upload URLs private and rejects unauthenticated writes and
downloads. Media processing, the Media Library's multipart upload,
and integration with a production file store are separate stack gates.

## Component identity for site-deploy.py

Use a fresh `WASI_BUILD_ID` for each release. For a versioned component,
`build.sh` appends a final WebAssembly custom section with the build ID
and role (normal, rehearsal or assets). The operator checks the role and
ID on add, update and rollback. A split pair needs one rehearsal component
and one asset component with the same ID. Rebuild older unmarked artifacts
before deployment. Existing receipts still support check and removal.
The label prevents operator mistakes. Only deploy trusted artifacts.

## Exercise an in-place update and rollback

Build two runtime components from the same fixture. Set
`WASI_BUILD_ID` to a different 12-digit lowercase hexadecimal value
for each build. The runtime returns the embedded value in
`X-Pagefeather-Build`. Add the second binary and both build IDs to a
fresh site smoke.

```sh
python3 research/wasi-edge/fastedge-live.py "$first/pagefeather-wordpress.wasm" \
  "$run/lifecycle.json" --token-file "$gcore_token" \
  --durable-config "$run/bridge.json" --site --public-site --binary-seed \
  --site-wordpress "$site/wordpress" \
  --replacement-artifact "$second/pagefeather-wordpress.wasm" \
  --build-ids a10000000001 a20000000002
```

The smoke updates the binary of the app it created. It checks the
app's identity, hostname, environment, and secret bindings. It also
checks the build that was served at each step. The replacement reads
and updates a post. After rollback, the first build must serve the
updated post. Teardown removes the app, its two binaries, and the
secret. The operator removes the disposable database bridge.

## Export and restore a test site

Use the staged `fixture.sqlite` from the same WordPress build. Export
the saved WordPress tables and referenced PNG and WOFF2 files as a
Pagefeather transfer bundle. The bundle has private permissions
because its database includes WordPress account data.

```sh
python3 research/wasi-edge/site-backup.py export \
  --bridge "$run/source.json" --seed "$site/fixture.sqlite" \
  --bundle "$run/transfer.tar.gz"

python3 research/wasi-edge/site-backup.py restore \
  --bridge "$run/destination.json" --seed "$site/fixture.sqlite" \
  --bundle "$run/transfer.tar.gz" --source-origin "$source" \
  --destination-origin "$destination"
```

Use an empty destination bridge. The restore checks the archived file
hashes and WordPress schema. It rewrites site URLs with the standard
Pagefeather search-and-replace tool, uploads the original files, and
then publishes the restored tables at revision 1. It verifies the
result directly against the destination database. The fixture format
covers the stored database and uploaded PNG and WOFF2 files. The
runtime build provides WordPress core and the staged theme and plugin
files for the restored site.

For a site with scheduled mail, use the site jobs Worker at both ends
and apply [the handoff schema](site-jobs-handoff.sql) in each D1
database. Add `--handoff-site-jobs` to the export command. This freezes
WordPress writes and new mail claims on the source. If a send is still
in flight, retry the export after the receipt settles. A stale claim
becomes `unknown` and needs provider reconciliation.

Use a handoff bundle with one fresh destination, with its scheduler
disabled until restore verification finishes. The transfer stores mail
receipts and retry state in the bundled SQLite file. The destination
commits the snapshot and outbox in one transaction, retains previously
submitted receipts, and can resume eligible retries. The source stays
read-only. Retire it after verifying the destination. Keep the
handoff bundle private, and use a new handoff from the current site
for a later migration.

## Exercise scheduled publication on the test site

Set `PF_WASI_SITE_CRON=1` on the disposable bridge Worker. Add the
following table and a Cron Trigger that runs once each minute.

```sql
CREATE TABLE site_cron_fixture (
  id INTEGER PRIMARY KEY,
  origin TEXT NOT NULL,
  post_id INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_status INTEGER,
  scheduled_at INTEGER,
  published_at INTEGER
);
```

Add `--site-cron` to a fresh `--site --public-site` smoke. The test
creates a future post through WordPress REST. The Worker sends a
protected tick to `/site/wp-cron.php` and confirms that a guest can
read the post. A later tick must leave the saved revision unchanged.
Each tick handles at most one due WordPress publication event. This
fixture verifies core scheduled publication. Plugin jobs and mail use
separate stack gates.

## Exercise the public guest cache

Build the runtime with FastEdge Cache support and a distinct
`WASI_BUILD_ID` per release. Add `--site-cache` to the public site
smoke. The cache uses the WordPress snapshot revision read from D1.
A hit skips rendering. A WordPress edit gives the next guest request a
fresh cache entry. Requests with cookies, authorization, conditional
requests, query strings, an explicit no-cache header, or admin bypass
the cache. Browser and downstream responses retain `no-store`.

## Probe durable SQLite over HTTPS

The fixture has a protected `/wordpress/durable` route. This route uses
standard WASI HTTP directly because the PHP SDK's stream wrapper only
makes GET requests and does not forward custom headers. WordPress
creates a synthetic post with `wp_insert_post()` and adds a random
value in post metadata. The fixture exports the rows from its WordPress
tables as JSON and stores them in D1. A separate request restores those
rows before WordPress loads and reads the post through the WordPress
REST API.

Each snapshot must be smaller than 256 KiB and use the seeded schema.
It contains the synthetic site's existing rows and new posts. A read
returns a strong ETag for the saved revision. An empty database has
revision `"0"`. A write must send that revision in `If-Match`. D1
checks it in the same SQL statement that commits the snapshot. A stale
write returns HTTP 412. A write without a strong revision returns
HTTP 428. The durable REST proof checks up to 100 fixture posts. The
normal homepage and REST probe still use request-local SQLite.

To reproduce the test, deploy [durable-worker.mjs](durable-worker.mjs)
on a disposable Worker. Use a generated `pf-wasi-db-<12 hex digits>`
name on workers.dev. Bind an empty D1 database as `FIXTURE_DB` and
create its fixture table.

```sql
CREATE TABLE fixture (id INTEGER PRIMARY KEY, snapshot TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1);
```

A database from the single-write experiment can keep its snapshot.
Add the `revision` column with default `1` before using that database
with this bridge. The live harness starts its concurrency test with
an empty database.

Create a random 64-character lowercase hex value in the Worker's
secret store as `PF_DURABLE_SECRET`. Make a private JSON file with
`origin` set to the generated HTTPS origin and `secret` set to the same
temporary value. The live harness binds that value in FastEdge Secrets Manager and
creates an independent `PF_PROBE_SECRET` for inbound probe requests.
For scheduled tests, set a third secret as `PF_CRON_SECRET` on the
Worker, and pass the same value as `cron_secret` in the private JSON
file. Scheduler requests use `X-Pagefeather-Cron`. Keep all three values
distinct. Apply the equivalent bindings when replacing an older build.

Repeat the embedded build with `FASTEDGE_SECRET_WIT` set to the path of
[FastEdge's secret.wit](https://github.com/G-Core/FastEdge-lib/blob/64eec56597565f1de1db6f826443b4e1b2c294ba/crates/reactor/wit/secret.wit).
This adds a FastEdge-specific secret store import. Run the live harness
with the private config file.

```sh
python3 research/wasi-edge/fastedge-live.py "$out/pagefeather-wordpress.wasm" \
  "$run/evidence.json" --token-file "$gcore_token" --durable-config "$run/bridge.json"
```

The probe checks anonymous GET and POST, a wrong key, missing and
weak revisions, two sequential writes, and a stale retry. It then
submits two writes from the same revision and checks that exactly one
commits. A separate REST read verifies all three committed posts and
their metadata. It requires `Cache-Control: no-store` on successful
responses. Delete the disposable Worker and D1 database after the run.

## Verify scheduled WordPress work

The cron fixture uses the same disposable FastEdge app, Worker, and
D1 database as the snapshot test. Add a table for the scheduler's
target and delivery evidence.

```sql
CREATE TABLE cron_fixture (
  id INTEGER PRIMARY KEY,
  origin TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_status INTEGER,
  scheduled_at INTEGER,
  published_at INTEGER
);
```

Configure the bridge Worker with a one-minute
[Cron Trigger](https://developers.cloudflare.com/workers/configuration/cron-triggers/)
(`* * * * *`). Add `--cron` to the durable live command above.
The harness creates a pending WordPress post and uses
`wp_schedule_single_event()` to record a fixture event due in 20 seconds.
It checks that an early tick leaves the event in place, then configures
the bridge to call the protected FastEdge cron endpoint on its next
scheduled invocation.

The tick runs only the fixture's WordPress hook. It commits the post
publication and event removal in one revision, and the harness checks
both in a separate request. A repeat tick returns HTTP 204 and keeps
the saved revision. If a tick times out, the bridge checks the saved
post and event status before recording success. Its `published_at`
field records the confirmation time. This covers effects stored in
SQLite. External effects such as sending email need their own retry
handling.
Remove the Cron Trigger with the Worker and database.

## Exercise a scheduled WordPress mail job on the site

Use the public SQLite fixture and the FastEdge Terraform module.
The app sets `PF_WASI_SITE_JOBS=1` alongside the regular site and
SQLite seed settings. Use [the site jobs Worker](site-jobs-worker.mjs)
as the snapshot bridge and use an isolated D1 database. Create the
`fixture` table and apply [the outbox schema](site-jobs.sql) and
[the handoff schema](site-jobs-handoff.sql).

Before enabling the minute Cron Trigger, set
`PF_WASI_SITE_JOBS_ORIGIN` to the generated FastEdge HTTPS origin.
Use the same scoped `PF_DURABLE_SECRET` in both runtimes. Supply the
mail Worker with `PF_MAIL_API_KEY`, `PF_MAIL_FROM`, `PF_MAIL_TO`
and a unique `PF_MAIL_SUBJECT`. Use a temporary SMTP2GO sandbox key
with permission for `/email/send`. The sandbox records provider
activity without delivering a message.

Set up WordPress through `/site/setup`. Then POST a JSON object
with an `id` of 32 lowercase hexadecimal characters to
`/site/fixture-job` with the scheduler credential. A new job returns
202. An attempt with the same ID returns 409. A request without the
probe header returns 404.

The Worker calls the site's protected `/site/wp-cron.php`. WordPress
dispatches the fixture hook and calls `wp_mail()`. The dispatch saves
the removal of the cron event and the mail intent in one snapshot
revision. The Worker reads that durable revision even if the FastEdge
response times out. It puts each intent in D1 once and claims one due
message per scheduled invocation. Check a receipt at
`/fixture/site-jobs/<id>` with the private bearer. Confirm the same
message ID in SMTP2GO activity.

An explicit HTTP 429 schedules another attempt, with up to three
attempts in total. An uncertain provider result or an expired claim
leaves the receipt in `unknown`. Reconcile it with the provider before
submitting a replacement. The fixture sends one fixed text message to
the configured recipient for each job. It supports eight intents per
disposable site and handles one allowlisted mail hook. General plugin
jobs, arbitrary recipients and attachments require a separate
implementation. For a move to a fresh bridge, follow the
[site jobs handoff instructions](#export-and-restore-a-test-site).
Remove the Cron Trigger, bridge, database, FastEdge
app and temporary provider key after the test.

## Verify one WordPress mail delivery

The mail fixture calls `wp_mail()` for a fixed test message. A
`pre_wp_mail` callback sends it through the WASI HTTP host and a
disposable [mail relay Worker](mail-worker.mjs). The Worker uses a
separately scoped SMTP2GO send key and the test sender and recipient
configured in its secret bindings. The WordPress fixture uses a
placeholder address internally. The relay supplies the test mailbox
and rejects other message content.

Use a fresh Worker with the same generated hostname format and
`PF_DURABLE_SECRET` binding as the snapshot test. Bind an empty D1
database as `FIXTURE_DB` and create its mail receipt table.

```sql
CREATE TABLE mail_fixture (
  id INTEGER PRIMARY KEY,
  state TEXT NOT NULL,
  provider_status INTEGER,
  email_id TEXT
);
```

Set `PF_MAIL_API_KEY`, `PF_MAIL_FROM`, `PF_MAIL_TO`, and the unique
`PF_MAIL_SUBJECT` in the Worker secret store. Use a temporary key
scoped to [SMTP2GO email send](https://developers.smtp2go.com/docs/send-an-email).
Only the Worker receives the SMTP2GO key. Use the same private origin
and secret JSON format as the snapshot test with this command.

```sh
python3 research/wasi-edge/fastedge-live.py "$out/pagefeather-wordpress.wasm" \
  "$run/evidence.json" --token-file "$gcore_token" --mail-config "$run/bridge.json"
```

The relay reserves the single send in D1 and returns HTTP 202 before
contacting SMTP2GO in the background. The WordPress callback returns
true when the relay accepts a new reservation. A repeat returns HTTP 409. If the
provider response is lost, check SMTP2GO activity before sending a
new message. This fixture does not resubmit a reserved message.

The harness checks the provider receipt. Confirm delivery in SMTP2GO
activity by the unique subject and email ID. To test the acknowledgment
without delivering another message, use a
[sandbox key](https://support.smtp2go.com/hc/en-gb/articles/29736421853337-Sandbox-Mode)
and set `sandbox` to `true` in the private bridge JSON. Use
`--mail-replay` with an existing submitted receipt to test a duplicate
without a new send. The harness also probes TCP on ports 465 and 587
without authenticating or sending SMTP commands. Remove the Worker,
database, and SMTP2GO key after the run.

## Verify media and font uploads

The upload fixture uses the durable WordPress bridge with a fresh D1
database. Give the live harness a PNG and a WOFF2 file under 64 KiB.

```sh
python3 research/wasi-edge/fastedge-live.py "$out/pagefeather-wordpress.wasm" \
  "$run/evidence.json" --token-file "$gcore_token" --durable-config "$run/bridge.json" \
  --uploads "$run/fixture.png" "$run/fixture.woff2"
```

Use a synthetic image and a font you can redistribute, for example
the DM Sans Regular WOFF2 in the pinned WordPress release archive.
The host accepts a raw request body. WordPress checks the PNG through
`wp_handle_sideload()` and creates a Media Library attachment. The
fixture checks the WOFF2 header in memory and uses the WordPress
Font Library REST API to create its family and face. The bridge saves each file's
bytes in the same revision as its WordPress records. Separate REST
reads verify the records, and public GET requests retrieve the exact
bytes. Anonymous writes, invalid payloads, and stale revisions are
refused. If a run stops after the image write at revision 4,
`--resume-uploads` checks the saved PNG and continues with the font.

This small fixture stores base64 file data in WordPress SQLite
options. The combined snapshot must stay below 256 KiB. It uses two
fixed asset paths, a protected write route, and a virtual temporary
file. Image editing, derivatives, and a production object storage
adapter remain open.

## Verify native guest page caching

To build the cache fixture for FastEdge, set `FASTEDGE_CACHE_WIT` to
the directory containing
[cache-sync.wit and cache-types.wit](https://github.com/G-Core/FastEdge-lib/tree/64eec56597565f1de1db6f826443b4e1b2c294ba/crates/reactor/wit).
Use the embedded build with `FASTEDGE_SECRET_WIT` for the protected
purge test. Run the hosted harness with `--guest-cache`.

```sh
python3 research/wasi-edge/fastedge-live.py "$out/pagefeather-wordpress.wasm" \
  "$run/evidence.json" --token-file "$gcore_token" --guest-cache
```

The fixture uses fixed paths under `/wordpress/cache`. Only a GET
without cookies, authentication, a query string, conditional
headers, or a cache override can look up a page. The fixture stores
an HTML response for 10 seconds only when WordPress explicitly sends
`Cache-Control: public, max-age=10`. It skips responses with
`Set-Cookie`, `Vary`, a redirect, or content encoding. Its public
responses carry `Cache-Control: private, no-store` to keep the
measurement inside FastEdge's cache.

The harness checks that a hit returns the same page bytes, that
login and cart cookies bypass the cache, and that private,
cookie-setting, and varying responses render on every request.
It checks expiry and an authenticated purge of the fixture's public
page. This fixture has one fixed guest page and uses a synthetic
theme. Real store variants remain open.

### Verify cache invalidation after publishing

Run the durable bridge with a fresh D1 database. Build the FastEdge
fixture with both its secret and cache interfaces, then use
`--cache-revisions` with the private bridge configuration.

```sh
python3 research/wasi-edge/fastedge-live.py "$out/pagefeather-wordpress.wasm" \
  "$run/evidence.json" --token-file "$gcore_token" \
  --durable-config "$run/bridge.json" --cache-revisions
```

For this test, the public guest page reads the committed snapshot.
FastEdge asks the bridge for the revision with an authenticated
HEAD request. The bridge reads the primary D1 database and returns
the revision without the snapshot body. FastEdge uses the bridge
hostname and revision in the native cache key. On a miss, it fetches
the snapshot and uses the revision from that same response. A write
that commits between those two reads cannot put newer content in the
older cache entry. A failed revision check returns HTTP 503.

The test warms the guest page before publishing and checks for new
content before its old entry expires. A stale write keeps the existing
page cached. A second publish also changes the revision, and a login
cookie bypasses caching while still reading the saved content.
The primary read adds one HTTPS request to a cache hit.
See the [D1 read replication documentation](https://developers.cloudflare.com/d1/best-practices/read-replication/)
for the database read behavior.

## Verify the shared theme object cache

Use a disposable Upstash Redis database. Install the pinned
dependencies with `npm ci --prefix runtime` and `npm ci --prefix deploy/tools`,
then bundle the relay:

```sh
deploy/tools/node_modules/.bin/esbuild research/wasi-edge/object-cache-worker.mjs \
  --bundle --format=esm --outfile="$run/relay.mjs"
```

Deploy the bundle to a generated `workers.dev` hostname with the fixture naming pattern
`pf-wasi-db-<12 lowercase hex digits>`. Bind the Redis REST origin as
`UPSTASH_REDIS_REST_URL` and its token as `UPSTASH_REDIS_REST_TOKEN`.
Set a separate 64-character hex secret as `PF_DURABLE_SECRET`. The
FastEdge fixture reads only the relay origin and its secret. Keep both
tokens in their respective secret stores.

Stage and build the WordPress fixture with FastEdge Secrets Manager
enabled. Create a private JSON file containing the `origin` and
`secret` of the relay, then run:

```sh
python3 research/wasi-edge/fastedge-live.py "$out/pagefeather-wordpress.wasm" \
  "$run/object-cache.json" --token-file "$gcore_token" \
  --object-cache-config "$run/relay.json"
```

The harness deploys two apps with the same relay. WordPress renders
its global stylesheet on the first app. The second app must read the
same stylesheet from Redis. The probe adds a dynamic theme filter
and checks that the request uses no Redis reads or writes. A group
flush on the second app must make the first app rebuild the stylesheet.

The experiment uses the same fingerprinted `theme_json` policy as
the Deno runtime. The probe keeps its database in memory. Options,
transients, and store data stay off Redis. If the relay fails,
WordPress builds the stylesheet in the current request. This
experiment uses a protected route and leaves the site homepage on
its existing cache path. Each remote cache operation takes one
FastEdge-to-Worker request and one Worker-to-Redis request. The
harness removes both apps, the binary, and their shared secret.
Remove the Worker and the Redis database after the run.

## Exercise the WooCommerce Store API

Pass `--woocommerce "$woocommerce_zip"` when staging the fixture. The
build checks the ZIP against the runtime pin. This test enables bank
transfer and seeds a virtual product. The proof uses valid Store API
nonces to add it to the cart and submit a synthetic checkout.
Transactional mail stays inside the fixture. The package omits WooCommerce
browser scripts because this test exercises the Store API. Run the
same smoke with `--woocommerce` to require the product, cart,
checkout, and order results.

### Send separate Store API requests

Build the compressed WooCommerce fixture with FastEdge Secrets Manager.
Run the staged smoke against a fresh app.

```sh
python3 research/wasi-edge/fastedge-live.py "$out/pagefeather-wordpress.wasm" \
  "$run/woo-stages.json" --token-file "$gcore_token" \
  --woocommerce --system-allocator --woo-stages
```

The smoke reads the catalog, adds the product, reloads the cart,
submits bank-transfer checkout, and reads the order back in a fresh
PHP request. The fixture lets WooCommerce create its guest session.
The harness carries WooCommerce's Cart-Token and a compressed SQLite
snapshot between invocations. It keeps both in memory and records
only sizes, statuses, and the synthetic product and order details.
These routes require a disposable probe secret. They simulate a
persisted cart and order by passing snapshot bytes through the test
client. Each invocation opens a fresh in-memory database.

### Compare binary SQLite seed loading with SQL replay

Pass `--binary-seed` to `wordpress.py stage` when building the
WooCommerce fixture. It adds the original SQLite image alongside the
SQL dump. Keep both formats in the same packed artifact to compare
their request paths without changing the WordPress files or package.

```sh
python3 research/wasi-edge/fastedge-live.py "$out/pagefeather-wordpress.wasm" \
  "$run/woo-binary-seed.json" --token-file "$gcore_token" \
  --woocommerce --system-allocator --woo-stages --binary-seed
```

Run the same command with a fresh output path and omit
`--binary-seed` to measure SQL replay. The fixture records the time
to seed SQLite and the time through WordPress startup on completed
requests. The seed measurement ends before restoring any saved cart
or order. Mode selection fails the request if the selected image
cannot load.

The binary seed loader opens the embedded `fixture.sqlite` image.
It uses the PDO SQLite handle layout from the pinned PHP 8.5 SDK.
Each request owns a writable SQLite memory buffer and releases it
when the connection closes. The staged Store API still carries and
restores the existing logical snapshots between requests.

### Use dedicated WooCommerce order tables in a test fixture

Pass `--woocommerce-hpos` together with `--woocommerce` when staging
a fresh SQLite fixture. WooCommerce creates its order tables, stores
orders there, and uses the request-local order cache. The test
fixture leaves synchronization with legacy post storage disabled.
Existing site data needs its own migration.

Fresh WooCommerce staging runs the Action Scheduler store migration
and the WooCommerce variation gallery migration before exporting
the SQLite seed. It processes only these two setup jobs through
WooCommerce's scheduler and checks that both finish. Binary staging
returns SQLite to rollback journal mode before packing the image.

The 128 MiB local runner completed checkout and read the order in a
fresh invocation. The checkout snapshot contained the matching
`wc-on-hold` row in `wp_wc_orders`. Hosted checkout remains subject
to the FastEdge request deadline.

### Compare signed SQLite page snapshots with logical snapshots

Add `--binary-state` to the binary-seed command to carry SQLite pages
between the cart, checkout, and order requests. The snapshot contains
the database length and the 4 KiB blocks changed from the embedded
seed. The fixture compresses those blocks and signs the encoded data
before returning it to the harness. A separate, app-scoped signing
secret stays with the app. The harness gates the fixture behind a probe
credential and verifies rejection of a modified signature. Binary
state can be replayed, and logical state has no signature. Keep
both modes inside the protected smoke. Before client use, bind the
stage, seed digest, expiry and a counter into the verified state.

Compare both modes with the same artifact. Without `--binary-state`,
the fixture exports and restores the existing logical snapshot.
Each completed request records database initialization time, snapshot
decode time if it received a snapshot, and export time if it returned
one. The harness keeps the signed payload in memory and records its
size. Each snapshot applies to the embedded fixture seed of the app
that signed it.

Set `WASI_SQLITE_SEED_PAGE_DIGESTS=1` when building an embedded binary
seed fixture to compare SHA-256 digests during snapshot export. The
build generates the digest table from the same `fixture.sqlite` it
packs. Export can identify changed blocks without reading and
decompressing the seed again. The wire format and signature stay the
same. The checkout control works in a local 128 MiB runner. Hosted
success still depends on the FastEdge request deadline.

### Verify a deferred WooCommerce email job

With `--woo-stages --binary-seed --binary-state`, add
`--woo-deferred-mail` to test the WooCommerce Action Scheduler email
path. The fixture schedules the pending mail actions before exporting
the signed checkout snapshot. It restores the saved order in one
request and runs the recovered jobs with a mail intercept in a separate
request. The check records the completed actions and captured
`wp_mail` calls.

Add `--woo-step-logging off` to compare checkout without WooCommerce
order-step debug writes. In a paired local HPOS run, keeping debug
logging off in both modes, deferring mail reduced checkout dispatch
from 496 to 310 ms. Scheduling the email action before export took
another 4 ms. A separate request found one queued action, completed it,
and captured two mail calls in the local 128 MiB runner. Hosted
FastEdge returned HTTP 532 at checkout in all four deferred-mail
attempts.

### Build a compressed WooCommerce fixture

The optional [compression patch](patches/wasi-vfs-compression.patch)
applies to wasi-vfs `0f4db4b64882db50ef8c04018e7e98bf59a63f92`
(tag `v0.6.3`). It stores an embedded file in compressed form when
smaller. The embedded filesystem reports the original file size.
It decompresses a file on its first read and keeps those bytes until
the file closes. PHP reads the original source, including comments.

Clone wasi-vfs at that ref and initialize its submodules. With a Rust
toolchain that has the `wasm32-unknown-unknown` target, build the
patched static library:

```sh
git -C "$vfs_source" apply --unidiff-zero "$PWD/research/wasi-edge/patches/wasi-vfs-compression.patch"
(
  cd "$vfs_source"
  WASI_SDK_PATH="$wasi_sdk" CFLAGS_wasm32_unknown_unknown=--target=wasm32-wasip1 \
    cargo build --locked --release --target wasm32-unknown-unknown
)
```

Use the v0.6.3 packer. Set `WASI_VFS_LIB` to the patched
`target/wasm32-unknown-unknown/release/libwasi_vfs.a` and set
`WASI_VFS_STACK_SIZE=1048576` for the compression step. Build the
same seeded fixture with `build.sh --embed` and verify it with the
full WooCommerce smoke.

```sh
python3 research/wasi-edge/smoke.py fastedge "$out/pagefeather-wordpress.wasm" \
  --runner "$fastedge_run" --embedded-site --woocommerce --system-allocator
python3 research/wasi-edge/fastedge-live.py "$out/pagefeather-wordpress.wasm" \
  "$run/woo.json" --token-file "$gcore_token" --woocommerce --system-allocator
```

The system allocator option applies to this disposable fixture.
It bypasses Zend's allocator and its PHP-level memory limit. FastEdge
still limits Wasm linear memory. Keep the normal allocator for other
tests unless measuring the same trade-off.

### Load the builtin fileinfo data on first use

Set `WASI_COMPACT_FILEINFO_SOURCE` to the PHP WASI source checkout at
`4dafa96bf68d3b832ec9ebfbd9958980b110edfa` when running `build.sh`.
The build checks the source and extracts the original fileinfo
database from the pinned PHPX 8.5.9 SDK. It compresses every rule
and links a replacement for the one archive member that loads them.
The runtime decodes the database when PHP first opens builtin
fileinfo. The decoded database is shared by fileinfo handles in the
same Wasm instance.

Completed protected WooCommerce fixture requests report allocated
linear memory as `X-Pagefeather-Wasm-Pages`. One page is 64 KiB.
The harness records the page count from successful responses.

### Prime a read-only PHP bytecode cache

Use the pinned PHP WASI source checkout and a staged WooCommerce
fixture with a binary SQLite seed. First build a local component
that can write the cache. Run the protected checkout smoke in
Wasmtime 48.0.11 with a private cache directory.

```bash
export WASI_OPCACHE_SOURCE="$php_wasi_source"
env -u FASTEDGE_SECRET_WIT -u FASTEDGE_CACHE_WIT WASI_OPCACHE_PRIME=1 \
  bash research/wasi-edge/build.sh "$prime" --embed "$staged_site"
python3 research/wasi-edge/prime-woo-opcache.py \
  --wasmtime "$wasmtime" --artifact "$prime/pagefeather-wordpress.wasm" \
  --sdk "$PHP_WASI_SDK" --fixture "$staged_site" --cache "$cache"
WASI_OPCACHE_CACHE="$cache" FASTEDGE_SECRET_WIT="$secret_wit" \
  bash research/wasi-edge/build.sh "$packed" --embed "$staged_site"
```

The build checks the cache against the PHP SDK, OPcache patch,
and complete staged source before packing it. After a source or
engine change, prime a fresh cache for the next deploy. The artifact
uses read-only file OPcache. Shared cache memory and PHP process
preloading are unavailable. Completed tests report
`X-Pagefeather-Source-Compiles`. Zero means the measured request
did not compile a PHP file under `/pf-site`. The hosted measurements
also enabled compact fileinfo and used the system allocator.

## Local results

On macOS arm64 on December 16, 2026, the ordinary 23,838,193-byte
component passed the PHP, SQLite and WordPress filter checks in
FastEdge Run 0.23.0 and Spin 4.3.1. With the mounted fixture, Spin
also passed the installation, REST and homepage checks. The
homepage was 20,822 bytes. The component's SHA-256 was
`7b09ebc6336b5786eb98e567d713da7b36d4a542972bc3e7a44a0ca8ecf27fa8`.

The 49,460,562-byte filesystem-packed component passed the same
WordPress checks in both local runners, without a host mount. FastEdge
used its configured 1 second execution limit and 128 MiB allocator limit.
The SHA-256 of the tested build was
`368386cf41abac658575541b31be0a54c65a243faf782834cdaa5fb5100596fa`.

An earlier 51,440,243-byte experiment composed WASI Virt after linking.
FastEdge Run returned HTTP 530 because a core module defined two function
tables and the pooling allocator permits one per module. Spin returned
HTTP 500 because the composed HTTP handler had a resource type mismatch.
Packing at the core stage avoided both failures.

## Hosted results

On December 16, 2026 the hosted FastEdge PHP and SQLite control passed.
WordPress initially returned HTTP 500. Moving the synthetic install
to build time let the homepage and posts REST check pass. Twelve
requests from a workstation with four concurrent clients had a median
of 447.7 ms. A second hosted run verified WordPress.org content through
PHP's HTTPS stream. The hosted PHP build exposed PDO SQLite and no GD.
All three disposable apps and their binaries were removed.
[Measured runs](../../docs/results.md#standard-wasi-on-gcore-fastedge)

The WooCommerce 11.2.1 fixture listed its product, added it to the cart,
and completed a $12.00 bank-transfer checkout with order status
`on-hold` in local Spin. The FastEdge local runner ran out of memory
at 128 MiB while loading WooCommerce. The smaller browser-asset-free
fixture hit the same limit, so WooCommerce was kept out of the hosted
run. Its SQLite data stays within one request.

On December 16, 2026, FastEdge wrote a synthetic row to a disposable
D1 database through a Worker. A separate FastEdge request and a direct
request to the Worker retrieved it. The public write and read took
181.5 ms and 168.0 ms from one workstation. Anonymous calls and a
wrong key returned 404. The public responses carried
`Cache-Control: no-store`. Bunny returned HTTP 403 when the test tried
to create its database. [Change request #2682](https://github.com/skyphusion-labs/pagefeather/issues/2682)

A later FastEdge run created a WordPress post and saved the fixture's
SQLite rows in D1. A separate request restored those rows and read the
post through the WordPress REST API. On the second run, a direct
restore returned that run's saved post ID and metadata. The snapshot
covers the seeded schema and accepts one write per disposable database. [Change request #2684](https://github.com/skyphusion-labs/pagefeather/issues/2684)

A follow-up stored two sequential writes and raced two writes against
the same revision. One of the competing writes committed. A separate
REST read found all three committed posts. A race against the D1 bridge
also yielded one successful update and one rejected stale revision.
The fixture covers post creation, revision checks, and readback for a
small seeded site. [Change request #2685](https://github.com/skyphusion-labs/pagefeather/issues/2685)

A scheduled Worker triggered the WordPress cron fixture on FastEdge.
A tick returned HTTP 532, and a separate read showed that WordPress had
already committed the publication. After the bridge added a readback
on ambiguous responses, the next scheduled confirmation observed the
published post at the same revision. A direct restore confirmed one
run, an empty fixture queue, and REST status 200. A replay kept that
revision. [Change request #2687](https://github.com/skyphusion-labs/pagefeather/issues/2687)

The live mail fixture delivered one message through SMTP2GO despite
a FastEdge timeout. A second deployment replayed the request and
received HTTP 409 with the same provider receipt. The asynchronous
relay then returned HTTP 202 in 521.7 ms in a live sandbox run. SMTP2GO
processed and discarded the sandbox message. The PHP SDK exposed no
TCP stream transport, so neither the 465 nor the 587 probe opened a
socket. [Change request #2690](https://github.com/skyphusion-labs/pagefeather/issues/2690)

A live FastEdge deployment saved a PNG and a WOFF2 font and served
both byte for byte from a later snapshot. The image remained readable
after the font write. A separate PHP process restored both records and
files from D1. The final snapshot was 63,229 bytes. A virtual-file
font sideload returned HTTP 502 on two earlier runs. Checking the font
in memory before registering it through the Font Library REST API
passed. [Change request #2693](https://github.com/skyphusion-labs/pagefeather/issues/2693)

The live native-cache fixture reused a WordPress guest page byte
for byte and skipped authenticated, cart-cookie, private, varying,
and cookie-setting requests. The final cold render took 504.9 ms and
the next request took 119.6 ms from one workstation. Expiry and a
protected purge each forced a new render. The fixture used FastEdge's
native cache with a 10-second lifetime.
[Change request #2698](https://github.com/skyphusion-labs/pagefeather/issues/2698)

The revision cache fixture served a new guest page immediately after
publishing, within the prior entry's 10-second lifetime. In one run,
it rendered the new page in 657.6 ms and served the next hit in
165.1 ms from the same workstation. A stale write left
the current cache entry in place. Two concurrent writes advanced the
snapshot once. After the bridge went offline, the warm route returned
HTTP 503 with no old page content. FastEdge delivered the fixture's
error body and omitted its Cache-Control header.
[Change request #2700](https://github.com/skyphusion-labs/pagefeather/issues/2700)

Two live FastEdge apps shared the same 10,510-byte WordPress
stylesheet through a disposable Redis relay. A dynamic filter skipped
the cache, and a group flush on the second app made the first app rebuild.
Both apps also returned the stylesheet during a failed relay run.
[Change request #2701](https://github.com/skyphusion-labs/pagefeather/issues/2701)

A later WooCommerce run compressed the embedded fixture from
80,936,910 to 41,225,504 bytes and reduced initial Wasm linear memory
from 71 MiB to 34.375 MiB. The default allocator still ran out of
memory while loading WooCommerce in the 128 MiB FastEdge runner.
With the system allocator, the compressed build completed the
$12.00 bank-transfer checkout locally. Hosted FastEdge returned a
complete WordPress homepage in 1.009 seconds from the workstation.
The full hosted checkout proof returned HTTP 532 on repeat runs.
The hosted test proves the homepage. Checkout remains blocked by
the execution limit of the tested PAYG plan.
[Change request #2702](https://github.com/skyphusion-labs/pagefeather/issues/2702)

A separate-request run exercised the Store API with the original
Cart-Token and compressed snapshots. The local 128 MiB FastEdge
runner restored the cart, submitted the $12.00 bank-transfer checkout,
and read back the on-hold order in another request. On hosted FastEdge,
the catalog succeeded on a repeat, and read-only controls loaded a
cart and order supplied by a native run. Hosted add to cart and
checkout hit the execution limit, so the hosted workflow did not
create an order.
[Change request #2704](https://github.com/skyphusion-labs/pagefeather/issues/2704)

The filesystem profile found 1,582 files loaded across the add-to-cart
and checkout requests. Leaving all of them uncompressed raised initial
Wasm memory from 34.375 MiB to 50 MiB. The local FastEdge trace showed
PHP running out of memory in the catalog request, and the hosted catalog
also exited. Keeping only selected files raw avoided that failure in
the 2 MiB trial, but hosted add-to-cart timed out. LZ4 completed the
full workflow locally. Its hosted catalog returned in 979 ms and its
add-to-cart request exited. The zlib and mixed-codec variants did not
complete the hosted workflow. The VFS keeps DEFLATE as the default.
[Change request #2706](https://github.com/skyphusion-labs/pagefeather/issues/2706)

SQLite image loading reduced the median seed time on completed
hosted control requests from 17.47 ms to 3.43 ms. The image and SQL
dump contained the same 58 tables and data. Both modes completed
checkout and order read-back in the local FastEdge runner. Each mode
also returned one successful hosted add-to-cart control. Hosted
checkout still timed out in both modes and with WooCommerce's
order-step debug logging disabled.
[Change request #2707](https://github.com/skyphusion-labs/pagefeather/issues/2707)

Signed page snapshots saved and restored a hosted cart and rejected
a changed signature. The successful cart reads took 3.49 ms to
initialize and restore SQLite with pages, compared with 6.91 ms
with logical rows on the same artifact. The local runner completed
checkout and independently restored the on-hold order with both
formats. The local checkout page snapshot used 37,112 encoded bytes,
compared with 26,436 for rows. Hosted checkout still returned HTTP
532 with either format and with checkout debug logging disabled.
[Change request #2708](https://github.com/skyphusion-labs/pagefeather/issues/2708)

Production WordPress database persistence, media storage, image
editing, general cron and plugin jobs, SMTP plugins, and production
page and object caching still need integration and verification. The FastEdge account listed zero
Edge Storage stores. The account key got HTTP 403 when listing object
storage.

A Binaryen 130 `-O3` pass on the packed core reduced the component
from 41,882,045 to 33,314,065 bytes. The local checkout and separate
order read passed before and after the pass. Two hosted optimized
deployments served the catalog and hit HTTP 532 on add-to-cart.

A separate experiment kept up to 128 validated SELECT parse trees
for one request. It executed each query against current SQLite data.
Local checkout reused 121 trees and reduced the number of parses from
440 to 319. Native controls read an updated row, respected a change
in SQL mode, and refused a second SQL statement. The hosted cache-on
runs exited at add-to-cart or timed out at catalog. The default build
keeps both optimizations off.
[Run details](../../docs/results-raw/wasi-gcore-woo-codegen-2026-12-16.json)

## Research: Azure MySQL and Terraform

For a direct FastEdge connection, the
[disposable Aurora test](../aurora-edge/README.md#public-mysql-ingress-for-wasmer-and-fastedge-tests)
allows public IPv4 access to its TLS router and logs the connections.
This is an exception to our usual source allowlist. Gcore publishes CDN
and Edge Proxy origin ranges and provides no public ranges for direct
FastEdge MySQL egress. When the deployed stack uses Hyperdrive, use the
documented Hyperdrive ranges for that database connection.

FastEdge PAYG denied standard WASI TCP socket creation. The MySQL
experiment uses a private HTTPS request from FastEdge to a Worker.
Use `--bridge-config` with an existing compatible HTTPS relay and a
component built with external MySQL relay support. The origin is a bare
HTTPS DNS name. Keep the relay token in the private config. The current
choices include the existing Hyperdrive relay, the
[VM-free Aurora Data API relay](../aurora-edge/README.md#vm-free-fastedge-mysql-fixture),
and the standalone Deno relay described below. SQLite fixtures keep their
existing Worker binding requirements.

The standalone MySQL relay serves the same fixture routes with verified
MySQL TLS. Use a scoped database user. Set `BUNNY_MYSQL_HOST`,
`BUNNY_MYSQL_PORT`, `BUNNY_MYSQL_DATABASE`, and `BUNNY_MYSQL_USER` in the
relay environment. Set `BUNNY_MYSQL_PASSWORD_B64` and `PF_DURABLE_SECRET`
as secrets. Set `BUNNY_MYSQL_CA_1` through `BUNNY_MYSQL_CA_4` to the
base64-encoded CA bundle, split into consecutive parts as needed. Deploy
`mysql-bunny-relay.mjs` as a bundled Bunny Edge Script, or run
`mysql-deno-relay.mjs` behind your hosted HTTPS endpoint. Enable
`PF_MYSQL_TRANSACTION_FIXTURE=1` on both the relay and the FastEdge app
when running the fixed transaction smoke test.

The Azure setup below uses Hyperdrive with TLS identity verification and a
database user scoped to the fixture schema. Keep the bearer in a
Worker secret and a FastEdge Secrets Manager binding. The Terraform
state contains the FastEdge secret ID.

1. Provision a disposable Azure Flexible Server. Use the
   [Azure MySQL configuration](../../deploy/azure-mysql/) and the
   published Cloudflare IPv4 ranges. Add the operator's IPv4 address
   for fixture setup and remove it with the disposable server.
   Prepare a private copy with local Terraform state using
   `python3 research/wasi-edge/azure-prepare.py "$azure_run" --operator-ip "$operator_ip"`.
   The command creates a fresh resource group name and copies the
   same provider lock used by the main Azure configuration.
   Supply `TF_VAR_admin_password` and the Azure subscription for
   `terraform -chdir="$azure_run" init`. Save and review the plan
   before applying it.
2. Create an empty `wordpress` schema and a schema-scoped MySQL user
   with `REQUIRE SSL`. Install the pinned WordPress with native PHP
   and mysqli into that schema. Use the fixture theme and no active
   plugins. Publish a synthetic post. Create the independent control
   row using `CREATE TABLE pf_wasi_probe (id INT PRIMARY KEY, value
   VARCHAR(100) NOT NULL)` and put a synthetic marker at ID 1.
   Use the user and database for the Hyperdrive binding named `MYSQL`.
3. Create a dedicated Hyperdrive binding with the fixture user, query
   caching off, and `VERIFY_IDENTITY`. Use the [Azure CA setup](../../deploy/azure-mysql/README.md#tls-to-hyperdrive-measured-pagefeather2371).
   Deploy [the bridge](mysql-worker.mjs) with `PF_DURABLE_SECRET` as a
   Worker secret. Attach an isolated
   `FIXTURE_DB` D1 binding to run the SQLite fixture through the same
   bridge. Use the `fixture` and `site_asset` schema from the public
   WordPress fixture. The Worker uses the checked-in MySQL client.
   For the East US fixture, set Worker placement to `azure:eastus`
   using the [regional placement configuration](https://developers.cloudflare.com/workers/configuration/placement/).
   With default placement, three hosted WordPress requests timed out.
   With regional placement, four of five returned a full page. One
   request returned HTTP 502. The runtime still has a request deadline.

   Copy [the relay configuration](mysql-relay.example.toml) to
   your private run directory. Set `main` to the absolute path of
   `mysql-worker.mjs`. Set a unique Worker name and the ID of the
   Hyperdrive binding created for this fixture. Set `placement.region`
   to the region nearest the database. Use the repo's pinned Wrangler
   for the deployment. The secrets file contains only
   `PF_DURABLE_SECRET`.

   ```bash
   deploy/wr deploy --config "$relay_config" --dry-run --outdir "$relay_bundle"
   deploy/wr deploy --config "$relay_config" --secrets-file "$relay_secrets"
   ```
4. Stage the pinned fixture with `wordpress.py stage --mysql-bridge`
   and the existing `--binary-seed` option. Warm the
   native WordPress fixture by requesting its homepage. Run
   `php research/wasi-edge/mysql-profile.php <native-wordpress-dir>`
   and save its output as `mysql-home-reads.json` in the staged
   directory. Build with that fixture and the FastEdge secret WIT.
   Use a distinct `WASI_BUILD_ID` for each version. The read profile
   contains SQL from a disposable site. Keep it in the private build
   directory.
5. Copy [the FastEdge Terraform module](terraform/) and its provider
   lock into a fresh run directory. The lifecycle script reads the
   Gcore API token from the file you name.
   Put the unique app name, component path and nonsecret settings in
   `disposable.auto.tfvars.json`. Set `PF_WASI_MYSQL=1` and
   `PF_DURABLE_ORIGIN` in `environment`. Bind `PF_DURABLE_SECRET`
   through `secret_ids` using the ID of the corresponding FastEdge
   Secrets Manager entry. Bind a distinct `PF_PROBE_SECRET` through
   `secret_ids` for protected MySQL checks. For a combined fixture enable the normal
   SQLite site settings `PF_WASI_SITE=1`, `PF_WASI_PUBLIC_SITE=1` and
   `PF_WASI_BINARY_SEED=1` as well.
6. Run `terraform init`, save a rollout plan, and review it before applying.
   Set the plan path and Terraform state directory inside a private run
   directory. Keep the previous artifact there for rollback.

   ```bash
   python3 research/wasi-edge/terraform-lifecycle.py plan \
     --tf-dir "$fastedge_state_dir" --token-file "$fastedge_token_file" --plan "$fastedge_plan"
   python3 research/wasi-edge/terraform-lifecycle.py apply \
     --tf-dir "$fastedge_state_dir" --token-file "$fastedge_token_file" --plan "$fastedge_plan"
   ```

   The apply command checks the artifact SHA-256 before applying the plan
   and verifies the live app and binary after compilation. A GET to
   `/wordpress/mysql` with the private `X-Pagefeather-Probe` header
   must return the MySQL database name, version and prefixed marker.
   Pass `--mysql-binary` to verify the binary column on current builds.
   `/wordpress/mysql/site` must return the synthetic WordPress post
   inside a complete HTML document. A request without the header must
   return 404. For the combined fixture, run the check below after each
   apply. The probe file contains only the private probe key.

   ```bash
   python3 research/wasi-edge/terraform-check.py \
     --tf-dir "$fastedge_state_dir" --artifact "$component_path" \
     --token-file "$fastedge_token_file" --probe-file "$probe_key_file" \
     --build "$build_id" --mysql-database wordpress \
     --mysql-marker "$marker" --mysql-title "$mysql_post_title" --mysql-binary \
     --sqlite-title "$sqlite_post_title"
   ```

   The check compares the applied SHA-256 and provider binary checksum
   with the local artifact. It checks the build header on PHP, Azure
   MySQL, and SQLite responses. Each request reports its status and
   time. Omit `--sqlite-title` for a MySQL-only deployment. A failed
   check exits nonzero.
7. For an update, change the artifact path and review the plan.
   The module updates the same app and replaces its binary. For a
   rollback, plan and apply again with the saved previous artifact.
   Check the build header and a persisted post after each switch.
   Keep prior artifacts available for this operation.
8. To exercise an Azure restore, dump the disposable WordPress schema
   over TLS with `mysqldump --single-transaction --no-tablespaces
   --set-gtid-purged=OFF`. Pass the schema on the command line. Use a
   private client options file without a `database=` setting and keep
   the dump in the same private run directory.
   The fixture account can dump its schema. If your client supports
   masking policies, set `--skip-masking-policies` to skip the
   server-wide policy query. Restore the dump into an empty schema
   with a separate TLS user. Check the expected post and WordPress
   user in MySQL, then bind the relay to the restored schema. Run the
   combined check with the restored schema name as `--mysql-database`.
9. Use the same lifecycle command with `plan-destroy`. Review the plan
   and use `destroy` to apply it. The script checks its binary ownership receipt before deleting and
   verifies absence through the FastEdge API. It refuses an artifact
   that matches a binary already in the account. Remove the
   disposable secret, relay Worker, Hyperdrive binding, any fixture
   D1 database, and Azure fixture. Verify their absence.

The homepage experiment groups a captured set of reads over four
connections. The groups can see different database snapshots. The
fixture assumes a quiescent database during a render. The ordinary MySQL
route accepts fixture SELECT statements and requests a 500 ms execution
limit. It does not check the schema or estimate query cost. Grant the
bridge account only the permissions it needs on the fixture database.
Do not grant global privileges or access to other databases. Keep the
relay credential private. The transaction route runs a fixed post
update. Transactions across requests, binary writes, WordPress admin
and checkout on MySQL still need their own implementation and verification.

### Check an Azure MySQL transaction

Use a disposable WordPress schema with the `wp_` prefix and InnoDB
tables. Keep the schema unchanged while testing. Configure a native
copy of the pinned WordPress with the fixture theme and verified MySQL
TLS, then run the following command. It installs the fixture, creates
one revision metadata row and prints the post and metadata row IDs.

```bash
php research/wasi-edge/mysql-fixture-install.php "$native_wordpress_dir"
```

Set `PF_MYSQL_TRANSACTION_FIXTURE=1` on both the FastEdge app and the
relay Worker. Disable Hyperdrive query caching for this run. The
FastEdge route accepts a protected POST to
`/wordpress/mysql/transaction`. The relay uses one connection to lock
the post, update its title and update its revision. A stale revision
rolls back the title update. If FastEdge loses the commit reply, read
back the revision before attempting a new write.

Run the smoke with a MySQL client configuration that uses
`ssl-mode=VERIFY_IDENTITY` and connects directly to Azure:

```bash
python3 research/wasi-edge/mysql-transaction-smoke.py \
  --tf-dir "$fastedge_state_dir" --artifact "$component_path" \
  --token-file "$fastedge_token_file" --probe-file "$probe_key_file" \
  --build "$build_id" "$mysql_client_config" "$post_id" "$meta_id"
```

The smoke ties the served build to Terraform and the FastEdge binary
checksum. It checks access, cache headers, commit, rollback, and
competing writes. Pass `--check-homepage` to check the winning title in
five hosted WordPress responses.
The independent Azure connection checks both rows after each write.
FastEdge can omit `Cache-Control` on an error response. The smoke
requires `no-store` on successful writes and repeats the exact
commit request to verify that the relay rejects its stale revision.
The route covers one controlled update to a fixture post. WordPress
admin writes still use the single-statement bridge.
