# Bunny deployment (Preview)

Pagefeather on Bunny is **in Preview**. These scripts
install a single-site WordPress or WooCommerce site at a `bunny.run`
system URL. The default install requires the generated
`X-Pagefeather-Probe` header. Use `--public` with `--public-assets` to
serve ordinary WordPress requests at the system URL. WordPress login
and the installed Shield rules protect admin access. The status route
and release diagnostics require the probe token. A custom hostname
uses `--hostname` (see below).

## Choose a deployment path

Run [the fixture installer](../../research/bunny-edge/deploy-example.py) from
the repository root. It builds and publishes the Edge Script, configures its
site Pull Zone and Shield, and installs WordPress. You need Bash, Python 3,
Node.js with npm, and Deno. Use your own Bunny account and set
`bunny_key_file` to a private file containing its API key. Choose a new run
path outside the checkout. The installer creates it.

| Database | Installer options | Resources |
| --- | --- | --- |
| Bunny Database (SQLite) | `--sqlite` | The installer creates a fresh database. Use this for basic WordPress experiments. |
| Existing MySQL | `--mysql-config FILE --mysql-ca PEM` | Prepare an empty schema, a scoped user, and verified TLS. Use this path for a managed Azure server or another MySQL host. Azure MySQL is the tested option for WooCommerce. |
| Disposable Azure MySQL Flexible Server | [Automated Azure example](../../research/bunny-edge/HANDOFF.md#automated-mysql-example) | The installer creates an Azure resource group, database, and firewall rules. Install the MySQL and Azure CLIs and sign in with `az login`. |

The installer can create the asset and media infrastructure for all three paths.
Use [Terraform-managed storage](#terraform-managed-storage) with SQLite or
existing MySQL if you want to manage those resources through Terraform.

## Build and install

Prepare the engine and build matching assets in a clean checkout. These
commands build the basic WordPress fixture for SQLite. For MySQL, set
`ENGINE=a`. For WooCommerce, set `WOO=1` and omit `--wordpress-only` on install.

```sh
umask 077
scratch_dir=$(mktemp -d)
fixture_dir="$scratch_dir/assets"
run_dir="$scratch_dir/site"
mkdir "$fixture_dir"
bash runtime/deno/prepare.sh
ENGINE=d1 WOO=0 bash runtime/build.sh
cp runtime/vendor/php_8_3.wasm "$fixture_dir/php.wasm"
cp runtime/build/site.zip "$fixture_dir/site.zip"
```

For a SQLite WordPress fixture, run the following command. Add
`--public-assets runtime/build/public` from the same build if you need the
browser and editor assets for [WordPress conformance](../../research/bunny-edge/HANDOFF.md#run-the-pinned-wordpress-suite-against-an-existing-bunny-site).

```sh
python3 -B research/bunny-edge/deploy-example.py up "$run_dir" \
  --bunny-key-file "$bunny_key_file" --assets "$fixture_dir" \
  --sqlite --wordpress-only
```

For existing MySQL, install the MySQL client and replace `--sqlite` with
`--mysql-config "$mysql_config" --mysql-ca "$public_ca_bundle"`. Follow the
[schema, grant, TLS, and firewall setup](../../research/bunny-edge/HANDOFF.md#use-an-existing-mysql-server).
For disposable Azure MySQL, replace `--sqlite` with the subscription, CA,
workstation IP, and Bunny network options from the [automated Azure example](../../research/bunny-edge/HANDOFF.md#automated-mysql-example).

The installer prints the system URL after a successful install and records it
as `origin` in `"$run_dir/run.json"`. Use the [cache smoke](../../research/bunny-edge/HANDOFF.md#verify-the-wordpress-cache-policy)
with `"$run_dir/probe-token"` and `"$run_dir/admin-password"` to check the site
from the workstation. For checkout, uploads, and fonts, pass `--font` during
install as described below.

The external MySQL file and TLS options are shared with the
[Wasmer deployer](../../research/wasmer-edge/README.md#use-an-existing-mysql-database).
The deployment uses the managed MySQL endpoint you supply. The
[Aurora test router](../../research/aurora-edge/README.md) is disposable
test infrastructure. Database network access is configured at the database
provider. A PlanetScale MySQL database uses the direct regional endpoint
and a public CA, including when Cloudflare handles the bill. Use an Admin
password for the site branch and allow direct schema changes. The preflight
checks the Vitess keyspace, then creates and drops one uniquely named probe
table in the empty schema before installing WordPress.
[PlanetScale password roles](https://planetscale.com/blog/behind-the-scenes-how-we-built-password-roles)
[PlanetScale safe migrations](https://planetscale.com/changelog/safe-migrations)

## Run the initial npm command

The `pagefeather bunny` command uses the installer in a trusted
checkout. Use a checkout of the same revision as the CLI and build the
matching assets first. The first version accepts Bunny Database (SQLite) or
an existing MySQL schema. Use the Python examples for disposable Azure
provisioning, Terraform-managed Storage, and optional services.

From the checkout where you built the assets, pack the command locally.
This example uses the tarball directly.

```sh
source_dir=$(pwd -P)
package_name=$(npm pack --silent --ignore-scripts --pack-destination "$scratch_dir")
package_spec="file:$scratch_dir/$package_name"
```

For SQLite, use the `ENGINE=d1` build. Include the public assets from that
build to use the browser and editor.

```sh
npx --yes "$package_spec" bunny add --kind sqlite "$run_dir" \
  --source "$source_dir" --bunny-key-file "$bunny_key_file" \
  --assets "$fixture_dir" --public-assets "$source_dir/runtime/build/public"
```

For MySQL, use a separate asset directory from an `ENGINE=a` build and a fresh
run path. Set up an existing database with the
[required grants, TLS, and firewall rules](../../research/bunny-edge/HANDOFF.md#use-an-existing-mysql-server).

```sh
npx --yes "$package_spec" bunny add --kind mysql "$run_dir" \
  --source "$source_dir" --bunny-key-file "$bunny_key_file" \
  --assets "$fixture_dir" --public-assets "$source_dir/runtime/build/public" \
  --mysql-config "$mysql_config" --mysql-ca "$public_ca_bundle"
```

Both commands install WordPress. To test WooCommerce, build with `WOO=1`
and add `--woocommerce`. Keep the run directory to remove the fixture.
The removal flag authorizes deletion of fixture-owned data, including the
SQLite database. The installer leaves an existing MySQL schema in place.

## Install on a custom hostname

Use a dedicated hostname and an approved DNS change. Prepare the site
and read the CNAME target from the command output.

```sh
npx --yes "$package_spec" bunny add --kind sqlite "$run_dir" \
  --source "$source_dir" --bunny-key-file "$bunny_key_file" \
  --assets "$fixture_dir" --public --public-assets "$public_dir" \
  --hostname "$hostname" --prepare-only
```

Create a DNS-only CNAME to the displayed target. Repeat the command with
`--resume` in place of `--prepare-only` and keep the other inputs the same.
Bunny issues the certificate and forces HTTPS. WordPress stores the
custom HTTPS origin. The installer never edits DNS.

Resume also works after a publication or schedule error. The run ledger
keeps the prepared resources and skips a completed database install.
Before the database install starts, resume can replace incomplete
disposable resources. An interrupted database import with uncertain
writes requires inspection or a fresh destination.

After install, run `bunny check --verify-admin` to verify the generated
WordPress application password, administrator access, and the private
operator route. On a restored site, pass the source administrator's
application password with `--admin-app-password-file` and the login with
`--admin-user`. For browser access,
open `/wp-admin/` on the custom hostname and sign in with the site's
administrator account.

## Check, update, and roll back

Use the original private run directory and the same Bunny account. Run
`check` from outside Bunny to verify the release served by WordPress,
its browser assets, and the public home page on a public site. For sites
with QStash configured, the command also checks the job heartbeat and
any configured snapshot. Pass `--qstash-token-file` on installer-managed
schedules to check provider delivery as well. Allow the first tick and
snapshot to finish before checking a newly configured site.

```sh
npx --yes "$package_spec" bunny check "$run_dir" \
  --source "$source_dir" --bunny-key-file "$bunny_key_file"

npx --yes "$package_spec" bunny update "$run_dir" \
  --source "$source_dir" --bunny-key-file "$bunny_key_file" \
  --assets "$new_assets_dir" --public-assets "$new_public_dir"

npx --yes "$package_spec" bunny rollback "$run_dir" \
  --source "$source_dir" --bunny-key-file "$bunny_key_file"
```

Build the PHP/Wasm, WordPress archive, and browser assets from the same
checkout. For a runtime-only update that reuses the exact WordPress
archive, you can omit `--public-assets` and keep the existing browser
assets. An update stages artifacts under a release-specific path, deploys
the script, and checks the served release before it changes the ledger.
If verification fails, the installer tries to restore the last release.
Run `rollback` to recover an interrupted switch.

Rollback restores the previous script and its assets. Database and
uploads remain live throughout the switch. Updates that change the
WordPress database schema version or backend require a separate migration.
Keep the private run directory and release artifacts for rollback.
Back up the database and media before releases that may change data.

An older release stored your QStash API token on the site. `update` removes
it and then tells you to rotate the token. See
[background jobs](../../research/bunny-edge/BACKGROUND-JOBS.md#a-site-that-an-older-release-installed).
`rollback` does not put the token back. A rolled-back older release then runs
due work only on the scheduled tick.

The check reports HTTP, database, and jobs in JSON. It exits nonzero
when a check fails. Its authenticated database probe reads the site's
WordPress options table. MySQL connection failures report the failed
phase and any numeric MySQL error. For an installer-managed QStash
schedule, pass `--qstash-token-file` to check provider delivery as well
as the site's heartbeat. The installer reads the
QStash token from your file. It does not copy the token into the run
directory or to the site.

Check Azure reachability from each region that will serve the site,
including the QStash delivery region. Check the QStash result separately
from the workstation home page. For a TCP failure,
read the QStash delivery log and compare the observed Bunny egress with
the current published address feed and the Azure allowlist. Keep TLS
hostname verification enabled. For a Terraform-managed Azure server, set
`bunny_ipv4_addresses` in the [Azure module](../azure-mysql/README.md).
Each address uses one firewall rule.

## Back up and restore a site

Pause writes and wait for any active scheduled job to finish before
exporting the database and private Bunny Storage uploads. Keep the
source WordPress build and its themes and plugins for the restore. Store the transfer archive
privately. It contains site data and user password hashes.

```sh
npx --yes "$package_spec" bunny backup "$run_dir" \
  --source "$source_dir" --bunny-key-file "$bunny_key_file" \
  --out "$backup_file"

npx --yes "$package_spec" bunny add --kind sqlite "$new_run_dir" \
  --source "$source_dir" --bunny-key-file "$bunny_key_file" \
  --assets "$fixture_dir" --public --public-assets "$public_dir" \
  --restore-bundle "$backup_file"
```

Restore starts with an empty database and a new private media zone.
For MySQL, pass `--kind mysql` and the credentials and TLS CA for an
empty schema. The installer imports the database, uploads, and fonts
before publishing the site. Use the source site's login on the restored
site. Reconfigure site-specific services such as QStash and SMTP during
the install. For SQLite-to-MySQL moves, follow the
[transfer guide](../import/README.md#export-a-pagefeather-site) and supply
native MySQL table definitions to the manual import command.

## Schedule backups and health checks

Run these jobs from a separate host with the private run directory,
Pagefeather checkout, build artifacts, and credentials. Use the same
host and private archive filesystem for backup and archive-age checks.

- Run `bunny backup --archive-dir DIR` daily with your scheduler. The
  command creates a unique archive and reads back the database and media
  checksums before recording the backup time. Choose retention on the
  archive filesystem.
- Run `bunny check --backup-max-age-hours 26` every five minutes. Include
  `--qstash-token-file` for an installer-managed QStash schedule to check
  both provider delivery and the site heartbeat. The JSON result also
  reports the database and mail health.
- Pass a private `--alert-url-file` to either command. The URL points to an
  independent heartbeat monitor. A successful run posts to the URL.
  A failure posts to the same URL with `/fail` appended. Use separate
  monitor URLs and deadlines for the two jobs.

Schedule the backup during a write freeze. Pass
`--quiesce-script FILE` to call a trusted operator script with `pause`
before export and `resume` when export ends, including on error.
The pause step must stop incoming writes and drain scheduled jobs before
it exits. Use an idempotent resume step and a bounded write freeze so a
stopped scheduler cannot leave the site offline.

For example, edit these paths and install the entries on the external
operator host. Use an executable Node path on that host and the trusted
checkout that matches the deployment.

```cron
PF_CLI=/opt/pagefeather/source/bin/pagefeather.mjs
PF_RUN=/var/lib/pagefeather/site
PF_KEYS=/var/lib/pagefeather/credentials
0 3 * * * /usr/bin/node "$PF_CLI" bunny backup "$PF_RUN" --bunny-key-file "$PF_KEYS/bunny" --archive-dir /var/lib/pagefeather/archives --quiesce-script /opt/pagefeather/site-write-freeze --alert-url-file "$PF_KEYS/backup-monitor"
*/5 * * * * /usr/bin/node "$PF_CLI" bunny check "$PF_RUN" --bunny-key-file "$PF_KEYS/bunny" --qstash-token-file "$PF_KEYS/qstash" --backup-max-age-hours 26 --alert-url-file "$PF_KEYS/site-monitor"
```

### Check Azure firewall drift

Add `--azure-firewall-id RESOURCE_ID` and one or more
`--bunny-network CIDR` flags to the health command. Use the Azure resource
ID of the site's MySQL Flexible Server and the same network selections
used when planning the allowlist. The operator host needs Azure read
access. The check reads Bunny's current IPv4 feed and Azure's live
firewall rules. It reports missing published addresses, unexpected
Bunny rules, networks with no published addresses, and broad rules. It
flags rules that cover more than 65,536 addresses unless they match a
current published Cloudflare range and its Terraform rule name.
The check makes no firewall changes. Include the QStash region in the
allowlist and use the job check to verify that separate route.

## Cache guest pages

Pass `--guest-cache` with `--public` and `--terraform-upstash`. The Bunny
script stores eligible guest HTML in Redis for 30 seconds. WordPress
invalidation changes the shared cache generation across all script
locations. The normal Pull Zone policy keeps dynamic responses out of
the automatic CDN cache.

The page cache requires an eligible WordPress home page, post, or page.
Requests with cookies, credentials, query strings, conditional requests,
and WooCommerce cart, checkout, and account pages bypass the cache.
Requests with unrecognized headers also bypass it. On a cacheable request,
PHP gets only the three headers used to select a cached response.
Redis holds up to 32 guest responses per site across releases.
Private responses and responses that set cookies bypass storage. Verify your
themes and plugins on those paths before enabling the cache on a live
site. The short TTL bounds staleness when invalidation fails.

## Configuration files and options

| Setting | Where to configure it |
| --- | --- |
| Bunny API access | Pass the key file with `--bunny-key-file`. Set `BUNNYNET_API_KEY` to the key for the same account when using Terraform. |
| Existing MySQL | Set `host`, `port`, `database`, `user`, and `password` in a private mode 0600 JSON file. Pass the server's public CA bundle as a separate PEM file. |
| Disposable Azure MySQL | Pass the Azure subscription UUID with `--subscription`, the PEM bundle with `--azure-ca`, the installing workstation's public IPv4 address with `--workstation-ip`, and one or more `--bunny-network` entries from the published feed. |
| Runtime variables and site credentials | The installer writes the generated configuration, administrator password, and probe token in the private run directory. For manual fixtures, use the [environment variable reference](../../research/bunny-edge/HANDOFF.md#configuration-and-fixture-install). |
| Media and fonts | The installer configures private Bunny Storage. Pass a test WOFF2 file with `--font` to check uploads and fonts, and both checkout paths when WooCommerce is active. |
| Background jobs, backups, and mail | Use `--qstash-token-file` on both `up` and `down`. See the [background jobs guide](../../research/bunny-edge/BACKGROUND-JOBS.md#deploy-and-monitor) for schedules, SQLite snapshots, and Resend configuration. |
| Redis object cache and Terraform-managed schedules | Pass `--terraform-upstash` with the applied [Upstash module](terraform/upstash/README.md). For Terraform-owned QStash schedules, use `--qstash-external-schedules` and configure the matching token and region. |
| WordPress plugin SMTP | Pass `--smtp-plugin-relay smtp.example.com:465` and configure the same relay in the plugin. See [SMTP setup and recipient limits](../README.md#smtp-with-a-wordpress-mail-plugin). |
| Image transforms | Pass a private `--optimizer-config` JSON file. This needs paid Bunny Optimizer and separate staging storage. The adapter has local test coverage. Live processing still needs verification. [Optimizer setup and limits](../../research/bunny-edge/HANDOFF.md#offload-image-editing-to-bunny-optimizer) |

Keep credentials, build inputs that contain secrets, Terraform plans and
state, and the run directory out of Git and test logs. Keep the run directory
after a partial install so you can tear it down. Start the next attempt with
a fresh run directory and an empty schema.

## Terraform-managed storage

The [Bunny Terraform root](terraform/) manages the public release Storage
zone, its Pull Zone, and the private media Storage zone. The installer
manages the Edge Script and its generated site Pull Zone. Use Terraform
1.11 or newer and one private state directory per site. Terraform stores
Storage passwords in state. Its `deployment` output contains only resource
identifiers.

From the repository root, copy the Terraform files and the provider lock.
Set `BUNNYNET_API_KEY` in your shell first. Set `storage_region` on the plan
if you want a region other than the default, NY.

```sh
umask 077
tf_dir=$(mktemp -d)
cp deploy/bunny/terraform/*.tf deploy/bunny/terraform/.terraform.lock.hcl "$tf_dir/"
site_name="pf-edge-$(openssl rand -hex 8)"
bash deploy/lib/tf-init.sh "$tf_dir" -input=false
terraform -chdir="$tf_dir" plan -var="site_name=$site_name" -out=site.tfplan
```

Review the plan and apply it with `terraform -chdir="$tf_dir" apply site.tfplan`.
Save the state directory and the plan inputs for later changes. A second
plan with the same inputs should report zero changes.

Add `--terraform-storage "$tf_dir"` to either the SQLite or existing MySQL
install command. The installer checks the resource IDs, asset cache policy,
and media isolation before it provisions the site. Each state supports one
active fixture deployment. Azure server provisioning is a separate step
when you use Terraform-managed storage.

## Remove a fixture

```sh
npx --yes "$package_spec" bunny remove "$run_dir" --delete-data --confirm "$(jq -r .name "$run_dir/run.json")" \
  --source "$source_dir" --bunny-key-file "$bunny_key_file"
```

Pass `--qstash-token-file` when the installer created the job schedules.
To take the site offline and retain the database and private media, use
`--keep-data` in place of `--delete-data`. The same ledger can back up the
retained data after the hostname stops serving. Remove the site's CNAME
through its DNS change before using that hostname again. Stop any
externally managed schedules before removal.

Teardown deletes the Edge Script, site Pull Zone, and other resources the
installer created, including any fixture-owned SQLite database or disposable
Azure server. It leaves an existing MySQL schema and Terraform-managed
resources in place. Terraform protects the private media zone from deletion.

## Measured limits and open work

- **WordPress conformance.** The initial pinned browser suite at `c59f6ce6`
  passed 17 of 22 cases with Azure MySQL and 7 of 22 with Bunny Database.
  Failures covered editor, post management, settings, and media flows.
  WooCommerce and Gutenberg upstream conformance still need runs.
- **Media screens.** The managed firewall that the installer turns on blocked two
  WordPress core scripts, `js/plupload/moxie.min.js` and
  `js/dist/script-modules/vips/worker.min.js` under `/wp-includes/`, so media
  screens can fail (#4011).
- **Plugins.** After focused retries, 29 of 30 plugins on MySQL and 26 of 30
  on SQLite completed install, activation, and deactivation. These checks
  cover the plugin lifecycle only. Separate mail tests confirmed WP Mail
  SMTP Lite delivery on Bunny SQLite on ports 465 and 587. The SMTP2GO
  API plugin produced no delivery on Bunny SQLite or MySQL. See the
  [live mail plugin results](../../docs/engineering/plugins.md#live-mail-feature-checks-2026-12-15).
- **WooCommerce checkout.** On Azure MySQL all seven offline test checkouts
  returned HTTP 200 and saved one order each. SQLite returned one 200,
  two 503 responses, and four 504 responses. All four timed-out requests
  still saved orders. Treat SQLite checkout as a test only. Checkout retry
  safety remains unverified.
- **MySQL reachability.** Azure needs TLS and a firewall rule for the
  installing workstation and each tested Bunny egress range. Restricted
  connectivity worked from measured locations after the rules covered
  observed egress. Coverage from all Bunny locations remains unverified.
  Azure applied rules at about one range per minute in the full-feed trial.
- **Caching.** Dynamic WordPress traffic bypasses the CDN cache. The
  public build asset Pull Zone caches for one hour. The optional Redis
  object cache stores fingerprinted theme data for up to five minutes.
  Live SQLite testing verified a Redis object read and regeneration after
  eviction. The guest HTML smoke verified a hit, invalidation after an
  edit, and bypass for a WooCommerce session cookie and a query string.
  Live invalidation across regions and a full checkout with this cache
  enabled still need verification.
  All three cache-header specs passed on MySQL. SQLite passed two before
  the third timed out waiting for a publish notice.
- **Background jobs.** A Terraform-managed QStash schedule published a
  WordPress post on the SQLite fixture. A signed snapshot restored in
  SQLite and passed its integrity check. A fresh SQLite deployment
  restored a site export, accepted the source login, and returned the
  original upload and font bytes. A separate Azure MySQL restore kept
  both orders and accepted a new Store API checkout. The MySQL fixture
  had no uploads.
- **Installation.** Live Terraform apply and API readback verified the
  three storage resources, a zero-change second plan, and protection of
  the private media zone. Separately, the packaged installer used applied
  Upstash Terraform outputs in a live SQLite installation. A clean
  install with Terraform-managed Bunny Storage still needs verification.
- **Platform budgets.** The fixture fetches PHP/Wasm and the WordPress
  archive separately from the Edge Script. The published script size,
  startup, memory, and request budgets are recorded with the
  [bundle measurements](../../research/bunny-edge/README.md#script-size-and-startup).

See the [measured deployments](../../docs/results.md#automated-bunny-edge-deployment),
[plugin lifecycle results](../../research/bunny-edge/plugin-lifecycle-results.md),
and [installation and conformance handoff](../../research/bunny-edge/HANDOFF.md)
for commands and test scope.

## Single-site release checks

1. Verify the site on its final hostname, including browser admin login
   and the site's access policy.
2. Keep Azure MySQL reachable with verified TLS from the supported Bunny
   locations. Run scheduled jobs, WooCommerce checkout, and order email on
   that path.
3. Repeat a MySQL restore with a populated media library. Verify the
   dashboard login, uploads, and fonts on the restored hostname.
4. Test guest cache invalidation from two serving regions and repeat
   WooCommerce checkout with guest caching enabled.
5. Configure external health and backup alerts. Verify password reset
   and order email with the site's chosen transport.
