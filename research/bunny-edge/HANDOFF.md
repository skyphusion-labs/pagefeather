# Bunny Edge installation and conformance handoff

The Bunny path is in Preview. Use the
[deployment guide](../../deploy/bunny/README.md) to choose a fixture,
configure it, and check the measured limits. Record the Git SHA, engine
lock, asset digests, and SQL backend in every run.

The [Bunny platform design](PLATFORM.md) maps the services to Pagefeather
and records the release checks for an operator-owned install.

## 1. Reproduce the candidate

Begin with MySQL for the WooCommerce arm. Use a fresh Azure MySQL Flexible
Server 8.0 B1ms in East US for the first replication of the measured run.
Use a fresh Bunny Database for the SQLite arm. Use the same WordPress and
WooCommerce versions, guest flags, virtual product, offline bank transfer,
and legacy order tables for both. No real user data or payments are needed.
The current component measurements are in [the results](../../docs/results.md#bunny-edge-scripting-media-storage).

### Automated MySQL example

Use [deploy-example.py](deploy-example.py) for a disposable fixture. It creates
the disposable Azure group and MySQL server, the scoped WordPress
database user, the Bunny script and its pull zone, and separate asset
and private media zones. It uploads the build, installs the fixture,
publishes the script, and waits for the site. Supply `--font` to run both
checkout paths plus the media and font smoke.

First build the MySQL assets using the commands below. Sign in with
`az login`. Keep the Bunny account API key in a private file. Set
`azure_subscription` to your subscription UUID, `workstation_ip` to your
public IPv4 address, and `public_ca_bundle` to the public Azure MySQL PEM
bundle. Set `run_dir` to a new path outside the checkout. Use
`--bunny-network` for selected locations, or `--all-bunny-networks` for
the full published IPv4 feed. The example combines adjacent published
addresses into exact ranges and also adds the installing workstation. On
2026-12-13, 603 addresses fit into 355 ranges. Azure allows 500 IPv4
firewall rules per server. The example waits for Azure to confirm the
rules. In the full-feed trial, Azure applied about one range per minute
before the import was canceled. [Bunny IPv4 feed](https://api.bunny.net/system/edgeserverlist/plain) and [Azure firewall rules](https://learn.microsoft.com/en-us/azure/mysql/flexible-server/concepts-networking-public)

```sh
python3 -B research/bunny-edge/deploy-example.py up "$run_dir" \
  --bunny-key-file "$bunny_key_file" --subscription "$azure_subscription" \
  --assets "$fixture_dir" --azure-ca "$public_ca_bundle" \
  --workstation-ip "$workstation_ip" \
  --bunny-network 143.244.60.0/24 --bunny-network 169.150.236.0/24 \
  --bunny-network 185.93.1.0/24 --font "$woff2_test_file"
```

The run directory contains the site URL, a resource ledger, and the
private fixture files. If provisioning or a smoke fails, retain the
directory and run teardown from it. Teardown checks the resource names
and Azure ownership tag, removes the cloud resources, and verifies their
deletion. The resource ledger stays available for the installation
research. Start a fresh run directory to repeat deployment.

```sh
python3 -B research/bunny-edge/deploy-example.py down "$run_dir" \
  --bunny-key-file "$bunny_key_file"
```

For a fresh SQLite fixture, use Python linked to SQLite 3.37.0 or later.
The seed reads STRICT tables. Check with
`python3 -c "import sqlite3; print(sqlite3.sqlite_version)"`.

Use `--sqlite` with the SQLite build assets to provision Bunny Database
instead of Azure. Omit the Azure and firewall arguments. To enable managed
background jobs on either backend, add `--qstash-token-file FILE` to both
commands. SQLite also accepts `--snapshot` for daily backups. See the
[background jobs guide](BACKGROUND-JOBS.md#deploy-and-monitor) for mail and
monitoring. Run the offline example checks with
`python3 -B research/bunny-edge/deploy-example-test.py`.

### Use an existing MySQL server

Use the same MySQL build with a dedicated, empty schema and a user scoped
to that schema. Grant the user `SELECT`, `INSERT`, `UPDATE`, `DELETE`,
`CREATE`, `DROP`, `ALTER`, and `INDEX` on the schema. Use direct grants
without delegation. Allow MySQL connections from the installing
workstation and the Bunny locations that serve the site.

Set `mysql_config` to a JSON file owned by the current user with mode
`0600`. Include `host`, `port` (an integer), `database`, `user`, and
`password`. The [Azure database helper](../../deploy/azure-mysql/README.md)
can produce this file for a server you manage. Set `public_ca_bundle` to
the public PEM bundle that verifies the server hostname.

```sh
python3 -B research/bunny-edge/deploy-example.py up "$run_dir" \
  --bunny-key-file "$bunny_key_file" --assets "$fixture_dir" \
  --mysql-config "$mysql_config" --mysql-ca "$public_ca_bundle"
```

The installer checks TLS, schema scope, and emptiness before creating
Bunny resources. It checks the schema again before installing WordPress.
The same `down` command removes the Bunny resources and keeps your MySQL
server, schema, and user. If a failed run wrote tables, use a new empty
schema for the next attempt.

### Verify the WordPress cache policy

The installer sets the public asset Pull Zone to a one-hour CDN cache
and keeps the WordPress Pull Zone uncached. The same defaults apply
with WooCommerce. WordPress marks logged-in, preview, and private pages,
including the configured cart, checkout, and account pages. The script
also applies Pagefeather's request rules for WordPress and WooCommerce
cookies, sensitive URLs, and authenticated requests. Responses that set
cookies receive a private, no-store browser policy.

Two Edge Rules restore the resulting browser `Cache-Control` header or
remove that header when WordPress omitted it. The script sends the
policy in `X-Pagefeather-Cache-Control` for the rules to read. Guest HTML
stays dynamic until content changes can invalidate cached pages across
Bunny locations.

For a manual SQLite fixture, apply the same settings before running the
smoke. Set the WordPress Pull Zone's cache time override to zero, browser
cache time to match server cache expiration, error caching off, and cookies
enabled. Use the response-header conditions and actions in
[`configure_wordpress_cache`](deploy-example.py). The asset Pull Zone uses
its own cache settings.

```sh
python3 -B research/bunny-edge/cache-smoke.py "$bunny_origin" \
  --token-file "$probe_token_file" --password-file "$admin_password_file"
```

The smoke exercises the fixture's default published post as a guest and as
the administrator. It checks the dashboard and a missing URL, then reads
the guest post again. It fails if a dynamic response is served from cache,
the browser policy is wrong, or the guest sees the administrator toolbar.
The command does not run the upstream suite.

### Verify the WordPress firewall

The installer adds Edge Rules that block sensitive WordPress paths and
XML-RPC. It also enables Bunny Shield Basic on the site Pull Zone.
Shield applies its managed WAF in block mode and limits login form
submissions to five per IP in ten seconds, with a thirty-second block.
Keep the admin login page, REST, checkout, and scheduled job routes
available for normal traffic. The installer disables WAF request header
and body logging and lets larger bodies proceed without Shield
inspection so WordPress uploads can use the applicable runtime limit.
Bunny Shield Basic includes two rate limit rules and no custom WAF
rules. [Bunny Shield plans](https://bunny.net/shield/)

### Offload image editing to Bunny Optimizer

Use a separate Bunny Storage zone for temporary image inputs. Connect it
to an Optimizer-enabled Pull Zone with Advanced Token Authentication
and query strings enabled. Keep the site's private media Storage zone
separate. The image editor checks that unsigned requests are denied
before it stages input bytes. It signs each transform request, removes
the temporary object, checks the result's format and dimensions, and
saves the derivative in the private site media zone.

Pass `--optimizer-config FILE` to `deploy-example.py up` to enable the editor.
Use a private JSON file with mode `0600` and these string fields.

| Field | Value |
| --- | --- |
| `BUNNY_OPTIMIZER_ORIGIN` | The HTTPS `b-cdn.net` URL of the processing Pull Zone. |
| `BUNNY_OPTIMIZER_TOKEN` | Its Advanced Token Authentication signing key. |
| `BUNNY_OPTIMIZER_STORAGE_ENDPOINT` | The HTTPS Storage API URL for the staging zone, including the zone name and trailing slash. |
| `BUNNY_OPTIMIZER_STORAGE_KEY` | The staging zone's Storage API password. |

The editor accepts JPEG, PNG, WebP, and GIF. The current bridge limits
input and transformed images to 10 MiB and previews returned to PHP to
2 MiB. Save and thumbnail calls return the metadata for files that have
been written. The processing Pull Zone and staging Storage belong to the
operator. The example uses them only for image transforms. Optimizer is
a paid feature. [Optimizer pricing](https://bunny.net/pricing/optimizer/),
[Dynamic Images](https://bunny.net/docs/optimizer/dynamic-images/overview),
[Advanced Token Authentication](https://bunny.net/docs/cdn/security/token-authentication/advanced)

### Installation stages

Use the script to prove install, reusable builds, site checks, and teardown
before packaging. Reuse the [Azure MySQL Terraform module](../../deploy/azure-mysql/README.md)
for the managed server and the per-site database helper for a scoped
database user. The operator can also supply a MySQL database they already
run. Keep the database connection settings separate from site deployment.

Once the scripted path works from the target locations, add the Bunny
infrastructure to Terraform. Package the verified Bunny bundle and site
operations in the existing CLI, `npx pagefeather@<version>`. Use the same lifecycle
as the [Cloudflare MySQL install](../../docs/guide/start-paid.md).
Verify the packaged install from an empty directory, then exercise
site checks, update, and remove.

### Resources and build

Use your own Bunny account. Create one disposable standalone Edge Script.
Use its `bunny.run` system URL. Create a Storage zone and pull zone for the
public engine and site archive. Create a separate private Storage zone for
uploads and fonts. Enable cookies on the script pull zone. Keep media storage
off the public asset pull zone.

For MySQL, create a dedicated resource group and an empty schema. Give a
site user access to that schema only. The fixture needs SELECT, INSERT,
UPDATE, DELETE, CREATE, DROP, ALTER, and INDEX. Require TLS. Configure the
Azure firewall for the installing workstation. Use the
[provider feed plan](../../deploy/azure-mysql/README.md#plan-a-bunny-allowlist-from-the-provider-feed)
for the Bunny CDN ranges used in the fixture. Keep addresses observed in
test requests with the test evidence. Log the time each Azure firewall
change takes to become effective.
[Azure firewall rules](https://learn.microsoft.com/en-us/azure/mysql/flexible-server/concepts-networking-public)

For the SQLite arm, create a fresh Bunny Database and a short-lived
full-access token. Use the database's `/v2/pipeline` endpoint.

From the repository root, prepare the engine and build the WooCommerce
fixture. Copy each build before changing its backend. These commands write
generated files under `runtime/build/`. Use a clean research checkout.

```sh
umask 077
fixture_dir=$(mktemp -d)
fixture_dir=$(cd "$fixture_dir" && pwd -P)
bash runtime/deno/prepare.sh
ENGINE=a WOO=1 bash runtime/build.sh
cp runtime/vendor/php_8_3.wasm "$fixture_dir/php.wasm"
cp runtime/build/site.zip "$fixture_dir/site.zip"
bash research/bunny-edge/bundle.sh "$fixture_dir"
shasum -a 256 "$fixture_dir/php.wasm" "$fixture_dir/site.zip"
```

Use `ENGINE=d1` for a separate SQLite fixture directory. Upload the two
asset files to the asset zone as `/php.wasm` and `/site.zip`. Use Deno 2.9.9
for fixture preparation and Bunny CLI 0.25.0 for the deploy. The bundle command installs the locked tool packages before it runs esbuild.
The deployment passes the account key to the installed Bunny CLI. [Package preparation](../../runtime/deno/README.md)

### Configuration and fixture install

Save configuration in a mode 0600 environment file in the private fixture
directory. Keep the administrator password in a separate mode 0600 file.
Put no credentials in the repository or the shell command line.

| Variables | Value |
| --- | --- |
| `PROBE_ORIGIN`, `PROBE_ASSETS` | Edge Script HTTPS system origin and the asset pull zone's HTTPS system origin. |
| `PHP_WASM_SHA256`, `SITE_ZIP_SHA256` | The two digests from the build step. |
| `PROBE_TOKEN`, `WORDPRESS_SALT` | Two separate random 64-character hexadecimal strings. Store them as secrets. |
| `BUNNY_STORAGE_ENDPOINT`, `BUNNY_STORAGE_ACCESS_KEY` | The private media zone API URL with its trailing slash, and the zone password as a secret. |
| `PROBE_DB` | `mysql` or `sqlite`. |
| `BUNNY_MYSQL_HOST`, `BUNNY_MYSQL_PORT`, `BUNNY_MYSQL_DATABASE`, `BUNNY_MYSQL_USER`, `BUNNY_MYSQL_PASSWORD` | MySQL DNS hostname, port (default 3306), schema, site user, and site user password as a secret. Use the server's DNS name for certificate verification. |
| `BUNNY_MYSQL_CA_1` through `BUNNY_MYSQL_CA_4` | Optional consecutive pieces of the base64-encoded public CA bundle. Keep each piece below 2 KB. Deno uses its trust store when these are absent. |
| `BUNNY_SQL_URL`, `BUNNY_SQL_TOKEN`, `PROBE_OPTIMIZED` | For SQLite, set the pipeline URL, database token as a secret, and `1` for the measured SQL settings. |
| `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` | Optional Redis object cache for either database backend. Set both. Use the Redis HTTPS endpoint and store its write-capable REST token as an Edge Script secret. |
| `QSTASH_CURRENT_SIGNING_KEY`, `QSTASH_NEXT_SIGNING_KEY`, `QSTASH_REGION` | Both signing keys enable the QStash receiver. Do not give the site the QStash API token: the runtime does not read one, so due work waits for the next scheduled tick. Use `us-east-1` (default) or `eu-central-1`. See the [background jobs guide](BACKGROUND-JOBS.md#deploy-and-monitor) for schedules and monitoring. |
| `SMTP_PLUGIN_RELAY` | Optional relay DNS name and port for a [WordPress SMTP plugin](../../deploy/README.md#smtp-with-a-wordpress-mail-plugin). |

The installer records a fresh `BUNNY_CACHE_NAMESPACE` with the site name
and a random suffix. Under `pagefeather:bunny:<namespace>:` it uses one
theme hash, one guest epoch and 32 guest slots. After taking the site
offline, `site remove --delete-data` deletes those exact keys and checks
each with EXISTS. Keep the local run files for retries. Retaining data
also retains the cache. Legacy deployments without this namespace keep
their old keys. Removal never scans for them. Expiry applies to theme
fields and guest pages, but a legacy guest epoch can persist.

Redis starts with fingerprinted WordPress theme data. Entries expire
within five minutes and are scoped to the site and WordPress archive.
WordPress unserializes cache values. Protect the write-capable Redis REST
token like the database password.
When Redis is unavailable, WordPress rebuilds the theme data. Options,
transients, and WooCommerce state stay on the site's SQL path. Redis
and QStash can run independently. SQL remains responsible for job claims
and the mail outbox. The [Upstash Terraform example](../../deploy/bunny/terraform/upstash/README.md)
shows how to pass the Redis settings to the installer and choose a
schedule owner.

For Azure, use the recommended CA certificates. The following command
prints only the public certificate pieces so you can append them to the
environment file. Pass your public PEM bundle as the final argument.
[Azure MySQL TLS guidance](https://learn.microsoft.com/en-us/azure/mysql/flexible-server/security-tls-how-to-connect)

```sh
python3 - "$public_ca_bundle" <<'PY'
import base64
import sys
from pathlib import Path

encoded = base64.b64encode(Path(sys.argv[1]).read_bytes()).decode()
assert len(encoded) <= 4 * 1800
for index, offset in enumerate(range(0, len(encoded), 1800), 1):
    print(f'BUNNY_MYSQL_CA_{index}={encoded[offset:offset + 1800]}')
PY
```

Use the same origin, database settings, and asset hashes for the fixture
and the Edge Script. Prepare the fixture from the workstation. Allow only
the MySQL hostname and port for the MySQL arm. Omit that network permission
for the SQLite arm, which writes a local SQLite file.

```sh
deno run --no-prompt --env-file="$fixture_dir/site.env" \
  --allow-env --allow-read="$fixture_dir" --allow-write="$fixture_dir" \
  --allow-net="$mysql_host:$mysql_port" \
  "$fixture_dir/prepare-fixture.mjs" "$fixture_dir" "$admin_password_file" --woo
```

The command installs WordPress, activates WooCommerce, creates the
synthetic product, and writes `product.json` and a private application
password file named `wp-password`. The fixture does not enable a browser
installer. For SQLite, run [seed.py](seed.py) to import the local database
into the empty Bunny Database as shown in [the probe reproduction steps](README.md#reproduce-the-disposable-run).

Push the environment to the disposable script with Bunny CLI. Mark the
probe token, salt, database password or token, and private media zone
password as secrets. Publish the bundle with
`bunny scripts deploy "$fixture_dir/wordpress.mjs" "$script_id"`. Wait for
that deployment to respond before starting the smoke tests.

### Release to the two research tracks

Run both checkout commands and the media smoke on the fresh site. Use the
same authorized fixture file for reads of the saved order and the
synthetic attachment. Keep the media checks for SQLite and MySQL.

```sh
for checkout_path in classic store-api; do
  python3 -B research/bunny-edge/woo-smoke.py "$bunny_origin" \
    --fixture "$fixture_dir" --token-file "$probe_token_file" --path "$checkout_path"
done
python3 -B research/bunny-edge/media-smoke.py "$bunny_origin" \
  --token-file "$probe_token_file" --password-file "$fixture_dir/wp-password" \
  --storage-access-file "$storage_access_file" --font "$woff2_test_file"
```

The storage access file contains the private API endpoint and zone password
as shown in [the media instructions](README.md#save-media-and-fonts-in-bunny-storage).
Success means checkout confirms the order, the order read confirms its
status and line item, and Media and Font Library files are readable and
removable through the saved site URLs. After the run, remove the script,
its pull zone, the asset pull zone and Storage zone, the private media
zone, and the SQLite database or Azure resource group. Verify each deletion.
Keep the provisioned resource IDs in a private run ledger until then.

## 2. Conformance research

Start one worker per disposable site. Use the pins in
[tests/conformance/pins.env](../../tests/conformance/pins.env) and the
[conformance run rules](../../docs/engineering/conformance.md). Run WordPress,
WooCommerce browser and API, and Gutenberg. Use local Chromium for the
first arm and for Gutenberg keyboard tests. Record the upstream pin,
browser version, profile, and known exclusions beside each result. Stock
is a separate run at the same pins.

### Run the pinned WordPress suite against an existing Bunny site

Use a fresh disposable WordPress-only deployment. Build the site archive
with the conformance marker and the pinned Twenty Twenty-One theme.
Keep the generated public directory beside the archive. Pass it to the
deployment example so the browser can load the admin and editor assets.

```sh
umask 077
fixture_dir=$(mktemp -d)
fixture_dir=$(cd "$fixture_dir" && pwd -P)
bash runtime/deno/prepare.sh
CONFORMANCE=on ENGINE=a WOO=0 THEMES=twentytwentyone \
  THEME_SUITE="$PWD/tests/conformance/themes-wp.txt" bash runtime/build.sh
cp runtime/vendor/php_8_3.wasm "$fixture_dir/php.wasm"
cp runtime/build/site.zip "$fixture_dir/site.zip"
```

Run the [automated deployment example](#automated-mysql-example) with
`--wordpress-only --public-assets runtime/build/public`. Pass `--font`
if you want a media and fonts smoke. Read the site URL from the deployment
output and set `bunny_origin` to that URL.

On a Linux runner, install the pinned upstream checkout and Chromium.
Run one spec first to check the site and saved admin login. Remove
`--spec` for the full pinned WordPress suite. Use a new results directory
for each run.

```sh
bash tests/conformance/vps-run.sh install wp "$suite_work_dir"
python3 -B research/bunny-edge/wp-conformance.py "$bunny_origin" \
  --work-dir "$suite_work_dir" --run-dir "$results_dir" \
  --probe-token-file "$run_dir/probe-token" --password-file "$run_dir/admin-password" \
  --spec tests/e2e/specs/hello.test.js
```

The runner checks the site's throwaway marker before seeding editor
preferences or allowing tests to delete content. It checks
REST routing, the editor assets, and the pinned theme. It uses the existing
WordPress exclusions, one local Chromium worker, and a verified form
login. The probe token is scoped to exact-origin browser and API
requests, including redirect hops. The runner disables traces, videos,
and screenshots, masks known secrets in the log and report, and
removes the saved login state. Read `results.json` for the suite
outcomes, or `playwright.log` if Playwright setup stopped before any test ran.

On 2026-12-13, two Linux runners in New Jersey received a WordPress
redirect to `/wp-admin/install.php` when they checked the throwaway
marker. The workstation verified the marker and completed an admin
login in Chromium. The MySQL build now returns 503 with
`mysql-unavailable` when it cannot connect to the database. Verify the
marker from your runner before starting the suite. Record the runner
location and response if it fails. In the firewall control test, the
same New Jersey runner received 503 for all nine requests with egress
blocked and 200 for all nine with a temporary open rule. Keep that rule
limited to disposable diagnostics. [Live results](../../docs/results.md#automated-bunny-edge-deployment)

For the December 13 New Jersey runner, the three networks in the example
also needed `--bunny-network 79.127.243.187/32` and
`--bunny-network 138.199.40.58/32`. Both addresses were in the Bunny
feed. The site passed three rounds of the home, login, REST index, and
both marker checks with those scoped rules. The full WordPress suite ran
22 tests. Nineteen passed and three failed their cache-control assertions.
The observation applies to that runner location. Check egress and run the
marker check again when you change locations. [Live results](../../docs/results.md#automated-bunny-edge-deployment)

Use the same handoff to extend the runner to WooCommerce and Gutenberg.
Teardown stays with the deployment example.

Keep the SQLite Store API timeout as a named case. A 504 can follow a
committed order. On a fresh disposable fixture, run `woo-smoke.py` with
`--path store-api --observe-retry`. This reports orders for that synthetic
buyer before and after submitting the same cart again. Record the
customer-visible result, order count, stock, and final cart state. The
command still reports the original checkout failure. No result is
excluded solely because its checkout timed out.

Use one store state per arm. Include the media and font smoke because the
upstream WordPress suite's media coverage does not prove persistence. Save
pass, fail, skipped, and classified failure counts using the existing
[run rules](../../docs/engineering/conformance.md).

## 3. Installation research

Start from a fresh account and checkout at the same revision. Have the
installer follow this runbook without the prototype's local files or
credentials. Record time to create resources, obtain credentials, build and
upload assets, get the first home page, place the first order, and remove
all resources. Record the first error and the exact recovery command at
each failed step.

Interrupt a fixture install before it writes `wp-password`. Keep its
resource IDs and note the last completed step. Run the same preparation
command against the same resources and check the site, product, and
asset URLs. For SQLite, import only after local preparation and into an
empty remote database. If the remote import fails, verify it rolled back
before retrying. Use a fresh database if remote state is uncertain.
After the successful checkout, perform and verify teardown. Repeat on a
second fresh run so a leftover firewall rule or fixture cannot hide a
missing step.
