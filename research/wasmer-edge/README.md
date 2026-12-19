# Wasmer Edge deployment (Research)

This research path packages WordPress and optional WooCommerce with the
[Pagefeather WASIX engine](../../engine/wasix/README.md). It uses native
PHP MySQL with certificate and hostname verification for an external
database. The generated Wasmer hostname serves the site.

The [live engine and Azure results](../../docs/results.md#wasix-wordpress-and-woocommerce-on-azure-mysql)
cover a WordPress install and a WooCommerce Store API checkout. This
deployment path is in Research. It uses PHP's
development HTTP server. Any supported deployment needs a production
HTTP host.

## Try the npm preview

Use a Pagefeather release that lists the `wasmer` command. Install Node.js
22 or later, Wasmer CLI 7.6 or later, Python 3, curl, and tar on macOS or
Linux. Set `WASMER_TOKEN` from your secret store. Choose a new app name
under your Wasmer account and run these commands from an empty folder.
Replace `<version>` with the npm release that prepared your run.

```sh
npx pagefeather@<version> wasmer add ./my-run \
  --owner my-account --name my-app --admin-email me@example.com --managed-mysql
npx pagefeather@<version> wasmer check ./my-run
```

This command creates a private site in Roubaix. The site requires the
`X-Pagefeather-Probe` header. The run directory holds the probe token and
WordPress administrator credentials in a private `credentials.json`
file. Keep the run directory private and retain it for later commands.
Add `--woocommerce` for WooCommerce or `--persistent-uploads` for an
uploads volume. On a plan with Wasmer jobs, use `--cron` to schedule
WordPress through Wasmer. Use `--prepare-only` to assemble the run locally without
creating the app or using a token.

Managed MySQL uses encrypted connections with certificate-chain
verification disabled. For [external MySQL](#use-an-existing-mysql-database),
pass `--mysql-config ./mysql.json --mysql-ca ./mysql-ca.pem`. The external
host must be reachable from the app. This path verifies the database
hostname and certificate and accepts the `--region` option. Managed
MySQL and persistent uploads require Roubaix. This preview uses PHP's
development HTTP server. The [research handoff](HANDOFF.md) lists the
remaining checks.

If a deploy stops after preparing the run, use `wasmer resume ./my-run`.
Pass `--stage-only` to provision the private app before installing
WordPress. Use `check --diagnose` to see which deployment steps passed.
If Wasmer has an app with that name and the run has no app ID, the
command stops. Check the app in your Wasmer account before continuing.

Prepare an update candidate with `add --prepare-only`, the same owner,
app name, database, site settings, and WordPress and WooCommerce versions.
Use the installed run's CLI version to check the preview and activate it
with `wasmer update ./my-run ./candidate`. Use `wasmer rollback ./my-run`
to restore the previous verified release.

Pause writes before running `wasmer backup ./my-run --out ./site.tar.gz`.
The workstation needs the MySQL clients and network access to the database.
For a persistent volume, pass `--uploads-dir` with a local copy or use
`--wasmer-volume` with S3 enabled on the volume and `rclone` installed.
To recover, prepare a new run, stage it with `resume --stage-only`, and
use `wasmer restore ./new-run ./site.tar.gz`. Pass `--from-origin` if the
hostname changed. For a run with uploads, pass `--uploads-out` on
restore, then copy that directory into the new volume with
`wasmer restore-uploads`. Finish with `wasmer resume ./new-run`. Sign in with the administrator
credentials from the source site. See [backup and restore](#backup-and-restore) for the recovery checks.

To clean up a disposable site, use the exact owner and app name:

```sh
npx pagefeather@<version> wasmer remove ./my-run \
  --confirm my-account/my-app --discard-database
```

Use `--discard-database` for managed MySQL and `--keep-data` for external
MySQL. The external database and user stay in place. If you added a
persistent uploads volume, export any data you need and add
`--discard-uploads`. The command checks that Wasmer no longer lists
the app. It keeps the local run directory.

## Prepare an Azure database

Use an Azure MySQL Flexible Server you manage. The
[Azure per-site database tool](../../deploy/azure-mysql/README.md)
creates a schema and a TLS-only user scoped to that schema. Configure the
tool's administrator environment as documented there, then run:

```sh
scratch=$(mktemp -d)
python3 deploy/azure-mysql/site_db.py create --database wasixexample \
  --out "$scratch/azure.json"
```

The site receives only the credentials from that private file. The
scripts consume the existing Azure infrastructure and leave the schema,
user, server, and firewall under your control. The default CA is the
repo's pinned Azure root. Supply your Azure CA bundle with `--ca-file`
if the server uses a different documented chain.

## Use an existing MySQL database

Create an empty schema and a TLS-only user scoped to it. Save the connection
as an owner-only JSON file with `host`, `port`, `database`, `user`, and
`password`. Set `host` to the DNS name in the server certificate and `port`
to an integer. Provide the PEM bundle that trusts that endpoint.

Pass `--mysql-config "$scratch/mysql.json" --mysql-ca "$scratch/mysql-ca.pem"`
to `prepare`. These are the same connection options as the
[Bunny deployment](../../deploy/bunny/README.md#choose-a-deployment-path).
The existing `--ca-file` spelling also works. The deployer connects to your
managed endpoint and leaves the database under your control. Install the
MySQL client on the deployment workstation and allow it to reach the
database. Before sending the connection to Wasmer, the deployer checks the
login over verified TLS and requires WordPress install privileges on the
site schema. For the Aurora research run, see the
[disposable Aurora setup](../aurora-edge/README.md).

For PlanetScale, use the direct regional endpoint and a trusted public CA.
A Cloudflare-billed database uses the same direct connection file. The
[Cloudflare billing signature](https://developers.cloudflare.com/api/hyperdrive/methods/create-database-signature/)
authorizes database creation. It is separate from the site's MySQL transport.
PlanetScale requires TLS. Its Vitess session leaves the cipher field blank,
so the Wasmer probe records its managed TLS mode when the verified connection
uses a PlanetScale regional hostname. The preflight verifies the single
accessible keyspace. Use an Admin password for the site branch and allow
direct schema changes during installation.

## Try Wasmer-managed MySQL

For a disposable experiment, replace `--azure-credentials` with
`--managed-mysql --region fr-roub1`. Wasmer supplies the per-app
database credentials when it deploys the app. The managed option
requires TLS, with certificate chain verification disabled for
Wasmer's private CA. For certificate and hostname verification,
use an external MySQL endpoint. [Wasmer database connection details](https://docs.wasmer.io/edge/learn/databases/#connect-to-your-database)

Stage the app before running backup or restore. The workstation
needs network access to the managed database endpoint. The transfer
commands retrieve its credentials from the recorded app. Removing
the app also removes its database. After exporting its data, use
`remove --delete-data --confirm <owner/app>` (`--discard-database` is the old spelling of `--delete-data`) in addition to any upload removal option.

## Prepare and deploy

Install Wasmer CLI 7.6 or later, Python 3, and curl. Build the WASIX
engine using the linked instructions above. Use its `php.wasm` file
with the adjacent `SHA256SUMS` file. Set `WASMER_TOKEN` from your secret
store, or pass `--token-file` before the subcommand.

Choose a fresh app name under your Wasmer account. WordPress and
WooCommerce downloads use the versions and digests from the repository
build. `--archives` accepts a directory with those same pinned ZIPs.

```sh
python3 research/wasmer-edge/deploy-example.py prepare "$scratch/site" \
  --engine /path/to/wasix/php.wasm \
  --owner your-account --name your-app \
  --admin-email you@example.com --azure-credentials "$scratch/azure.json" \
  --woocommerce

python3 research/wasmer-edge/deploy-example.py deploy "$scratch/site" --stage-only
python3 research/wasmer-edge/deploy-example.py egress "$scratch/site"
```

Stage-only deploys the runtime and saves the app secrets. It leaves
WordPress uninstalled so you can confirm the database network path before
installing. The egress command samples an outbound HTTPS request for
diagnostics. Use a documented access path for the database connection.

```sh
python3 research/wasmer-edge/deploy-example.py deploy "$scratch/site"
python3 research/wasmer-edge/deploy-example.py check "$scratch/site"
```

The second deploy resumes the same app, verifies MySQL TLS, installs
WordPress, and checks the requested plugin state. When the database is
already installed, the script reads it and activates WooCommerce only
if requested and still inactive. The stored WordPress origin must match
the generated hostname. Keep the run directory to resume a
failed deployment. Its private `credentials.json` holds the WordPress
administrator password and the test access token.

The default site requires the `X-Pagefeather-Probe` header from the
run credentials. Add `--public` during preparation to allow browser
traffic after WordPress installation passes its health check. The operator routes still require the token, and the stock
web installer entry points stay closed. Guest page caching, cron and email use explicit configuration.

## Enable optional jobs, mail and guest caching

Add `--cron` when preparing a site to configure a native Wasmer job
every two minutes. It runs WordPress cron through the PHP CLI and
holds a per-site MySQL advisory lock while the process is active.
The public `wp-cron.php` route stays closed. Verify scheduled delivery
on the plan you intend to use. [Wasmer jobs](https://docs.wasmer.io/edge/configuration/jobs/)

Add `--smtp-credentials FILE` for WordPress mail. Use a private JSON
file with `host`, `port`, `user`, `password`, and `from` fields.
Port 465 uses implicit TLS. Port 587 uses STARTTLS. The native
WordPress mailer verifies the SMTP certificate. Verify password reset
and an order email with your own provider before opening a store.

Use `--public --cache-path /a-public-page/` to opt in an exact
HTML path to the Wasmer CDN. Repeat `--cache-path` to add paths.
Only cache storefront pages whose anonymous content is shared.
The policy excludes requests with authentication, cookies, query
strings, or explicit cache bypass headers. WooCommerce cart,
checkout and account pages stay dynamic. A cacheable response
can stay fresh for 30 seconds. A deployment provides a new cache
namespace. The cookie and authorization controls passed on a live
WooCommerce store. Run the [installation handoff](HANDOFF.md) to check
your checkout and account paths before enabling guest caching.
[Wasmer CDN cache](https://docs.wasmer.io/edge/learn/cdn-cache/)

WordPress uses the WASIX engine's native GD extension to create
image variants. The uploads volume holds the resulting files and
originals. Run the [installation handoff](HANDOFF.md) on the target
plan before depending on these options.

## Collect Azure firewall addresses

`firewall-plan` is an egress diagnostic for test sites. It samples HTTPS
egress at the generated hostname and any preview versions you name. It also
reports a client IPv4 address if the MySQL server reports a refusal.

```sh
python3 research/wasmer-edge/deploy-example.py firewall-plan "$scratch/site" \
  --version "$preview_version"
```

Omit `--version` when you only have the primary app. Keep the output with the
test evidence. A production allowlist needs a documented egress range for
the MySQL connection path. Wasmer's published
[region list](https://docs.wasmer.io/edge/learn/regions/) gives available
regions. HTTPS and MySQL can take different network paths.

The [disposable Aurora test](../aurora-edge/README.md#public-mysql-ingress-for-wasmer-and-fastedge-tests)
uses a public IPv4 rule on the TLS router as an exception to our standard
practice of using stable, documented source ranges. Wasmer does not publish
ranges for direct MySQL egress. The exception includes flow logging and a
private Aurora writer.

## Diagnose a staged or deployed site

```sh
python3 research/wasmer-edge/deploy-example.py check "$scratch/site" --diagnose
```

This read-only command returns JSON and exits nonzero when a check
fails. It checks the generated and custom hostnames, the authenticated
PHP runtime, and the MySQL TLS connection. If MySQL is available,
it reports whether WordPress is installed and whether the live
versions and stored site origin match. It also reports the Wasmer
uploads volume and any unfinished recovery or release switch.
An unfinished private stage can pass runtime and database checks while
WordPress or public access is still pending.

If Azure reports that it denied a client IP, the report includes that
address. A connection timeout alone cannot identify a firewall rule.
Use the [Azure connectivity guide](https://learn.microsoft.com/en-us/azure/mysql/flexible-server/how-to-troubleshoot-common-connection-issues)
to check firewall, TLS and credentials.

## Use a custom hostname

Pass `--site-origin https://wordpress.example.com` to `prepare` for
a canonical WordPress hostname. Deploy with `--stage-only` first.
Add the custom hostname to the Wasmer app and follow its
[DNS instructions](https://docs.wasmer.io/edge/learn/custom-domains/).
Keep the generated hostname as the app's default address in Wasmer.
The deployment uses that address for staging and checks the custom
hostname over HTTPS before installation or public access.

## Update and rollback

Prepare a new candidate directory with the same owner, app name, site
settings, Azure credentials, region, and upload volume option. The
candidate can contain a new WASIX engine or compatible runtime code.
Prepare a new package after changing any bundled files.
Updates require the same pinned WordPress and WooCommerce versions.
Changing those versions needs a separate database migration plan.

```sh
python3 research/wasmer-edge/deploy-example.py update "$scratch/site" "$scratch/candidate"
python3 research/wasmer-edge/deploy-example.py rollback "$scratch/site"
```

Update publishes an inactive preview and checks its release marker,
WordPress, and MySQL TLS before switching the primary hostname. On
failure after a switch, it attempts to restore the last verified
version. Run rollback to recover an interrupted switch. The run
directory holds the version records, so keep it with the site.

If Azure blocks a preview, run
`python3 research/wasmer-edge/deploy-example.py egress "$scratch/site" --version VERSION_ID`
with the version ID printed during update. Fix the firewall and retry
the same candidate to reuse its staged version. Public sites require
the operator token when using preview hostnames.

Rollback switches the app code. Database writes and files on the
upload volume survive both version changes. An older site prepared
before release markers were added needs a new deployment run before
using these commands.

## Backup and restore

Install the MySQL `mysql` and `mysqldump` clients. Pause site writes
before backup and keep them paused until the archive is complete.
For an app with a persistent volume, install rclone and enable
[S3 access](https://docs.wasmer.io/edge/learn/volumes/#remotely-accessing-volumes)
for the app's `uploads` volume in Wasmer. The CLI reads credentials
for that volume on the recorded app. It copies to the volume ID that
Wasmer reports for the WordPress mount and verifies the file bytes.

```sh
python3 research/wasmer-edge/deploy-example.py backup "$scratch/site" \
  "$scratch/site.tar.gz" --wasmer-volume
```

If you already have a private local copy of the Wasmer volume, use
`--uploads-dir "$scratch/volume-copy"` in place of `--wasmer-volume`.
The top level of that directory must match the site's uploads
directory, including the relative path to `fonts/`.

The private archive uses the [Pagefeather transfer format](../../deploy/import/README.md).
It contains the WordPress MySQL tables and the upload tree. Keep it in
backup storage that protects site data. The Wasmer package version,
app secrets, plugins, and themes come from the prepared package and
your secret store. Keep the run directory and its release information
separately.

Prepare a recovery run with a new per-site Azure schema and user.
Use the same WordPress and WooCommerce versions and upload setting.
Run restore before installing WordPress or opening the recovery app.

```sh
python3 research/wasmer-edge/deploy-example.py restore "$scratch/recovery" \
  "$scratch/site.tar.gz" --uploads-out "$scratch/recovered-uploads"
```

For a site prepared without a volume, omit the upload options and skip
`restore-uploads`.
Restore checks the archive before loading MySQL over TLS.
Use a trusted bundle from your own export. Without `--from-origin`,
restore loads the bundled SQL directly. The destination must have
a fresh empty schema. An interrupted database load blocks the final
deploy. Retry against an empty schema. If some tables were loaded,
prepare a new run with a fresh schema. The command produces a local
upload tree.
Stage the recovery app privately and enable S3 access for its Wasmer
uploads volume before copying the files. Keep the restored files
locally until the byte check passes.

```sh
python3 research/wasmer-edge/deploy-example.py deploy "$scratch/recovery" --stage-only
python3 research/wasmer-edge/deploy-example.py restore-uploads "$scratch/recovery" \
  "$scratch/recovered-uploads"
```

You can retry the upload after an interrupted copy. Existing files
must match the recovered files. A conflicting or extra file stops
the copy. If you copy the recovered files with your Wasmer volume
tools, run `restore-uploads` with `--verify-only` afterward.

Keep the run directory through recovery. When the site has a volume,
the final deploy waits until `restore-uploads` verifies the files from
the backup on the destination volume. If the volume changes, rerun
verification. You can still use `--stage-only`
while the upload is pending.

Run `deploy` and `check` against the recovery run and verify a media
file and a font. For a private drill, prepare the recovery run without
`--public`. Sign in with an administrator account from the source
database.

To recover at a new hostname, prepare and stage the destination before
restore. Use its generated address or configure a custom site origin.
Add `--from-origin https://old.example.com` to `restore`. The
backup must contain matching WordPress `home` and `siteurl` values.
Restore rewrites URLs, including PHP serialized values, and keeps
WordPress GUIDs. Custom serialization, database routines and WordPress
installs in a subdirectory require a separate migration.

Wasmer restore accepts MySQL archives with uploads only. Keep custom
plugins and themes in the prepared package. The remote copy uses the
Wasmer uploads volume. It reads the full upload tree again to verify
the bytes.

## Media and removal

Prepare with `--persistent-uploads --region fr-roub1` to configure a
Wasmer volume at the WordPress uploads path. Wasmer currently limits
volumes to that region. Without a volume, WordPress returns an error for
media uploads. The Ashburn and Azure smoke used the profile without a
volume. A [live Roubaix mount test](../../docs/results.md#wasix-persistent-volume-across-wasmer-releases)
read the same PHP-written file before and after both a version upgrade
and a rollback. A local WASIX WordPress test uploaded and served a PNG
through the same mount path. Export a volume before removing its app.

```sh
python3 research/wasmer-edge/deploy-example.py remove "$scratch/site" \
  --confirm your-account/your-app
```

For a run with a volume, removal also requires `--discard-uploads`. Through the npm package that is `--keep-data --discard-uploads` for external MySQL, or `--delete-data --discard-uploads` for managed MySQL (the installer refuses `--discard-database` for external MySQL; that line is unchanged here, pagefeather#3156).
Removal checks the recorded app ID and confirms that the app disappeared
from Wasmer. The Azure resources remain available for a later deployment.
