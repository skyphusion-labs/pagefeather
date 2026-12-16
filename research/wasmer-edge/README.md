# Experimental Wasmer Edge deployment

This research path packages WordPress and optional WooCommerce with the
[Pagefeather WASIX engine](../../engine/wasix/README.md). It uses native
PHP MySQL with certificate and hostname verification against Azure
Database for MySQL. The generated Wasmer hostname serves the site.

The [live engine and Azure results](../../docs/results.md#wasix-wordpress-and-woocommerce-on-azure-mysql)
cover a WordPress install and a WooCommerce Store API checkout. This
deployment path is experimental and under development.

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
WordPress uninstalled so you can configure the Azure firewall first.
Allow the observed Wasmer source addresses as individual rules. The
egress command samples one outbound HTTPS request. The live test saw
two addresses across deployments. Check the MySQL connection before
relying on an observed address.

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
web installer entry points stay closed. Guest page caching, cron
delivery and email delivery are disabled in this research profile.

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
before making the volume copy and keep them paused through backup.
Copy the volume to a private local directory with your Wasmer volume
tools. Use the directory whose top level matches the on-site uploads
directory. Keep its relative paths, including the `fonts/` directory.

```sh
python3 research/wasmer-edge/deploy-example.py backup "$scratch/site" \
  "$scratch/site.tar.gz" --uploads-dir "$scratch/volume-copy"
```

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

Omit both upload options for a site prepared without a volume.
Restore verifies the archive before loading MySQL over verified TLS.
Use a trusted bundle from your own export. The destination must have
a fresh empty schema. If MySQL stops after loading some tables, retry
with a new empty schema. The command produces a local upload tree.
Copy its contents into the destination Wasmer volume while the app
is staged and private. Then run `deploy` and `check` against the
recovery run and verify a media file and a font. For a private recovery
drill, prepare the recovery run without `--public`.
Sign in with an administrator account from the source database.

For a changed hostname, migrate the stored WordPress URLs with a
serialization-aware search and replace before running the final
`deploy`. This workflow accepts MySQL archives with uploads only.
It does not migrate SQLite, package custom plugins or themes, or
connect to object storage. Volumes without an existing local copy
still need a separate Wasmer copy step.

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

For a run with a volume, removal also requires `--discard-uploads`.
Removal checks the recorded app ID and confirms that the app disappeared
from Wasmer. The Azure resources remain available for a later deployment.
