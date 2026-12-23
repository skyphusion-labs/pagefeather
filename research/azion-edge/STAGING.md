# Persistent Azion staging

Run the verified PHP engine on Azion Functions. Use a generated Cloudflare
Worker hostname for private browser access. Each site has a separate staging
key and a WordPress administrator login. The Worker forwards authenticated
requests to the Azion origin. PHP runs inside Azion.

See the [npm command (Preview)](../../deploy/azion/README.md) for
preparing, checking, updating, rolling back, and restoring a private staging run.

The [Azure definition](../../deploy/azure-mysql/azion-staging.tfvars) creates a
dedicated East US MySQL Flexible Server with the Cloudflare IPv4 allowlist,
TLS, seven days of backups, and a deletion lock. The site uses a schema-level
user and verified TLS through Hyperdrive. The other site runs PDO SQLite on
Azion. A separate Durable Object saves revision-checked SQLite snapshots.
The current snapshot limit is 1,900,000 bytes.

The gateway starts a single [bounded cron tick](../bunny-edge/cron-run.php)
every two minutes. The operations Worker's Durable Object holds the
cross-request `theme_json` cache and the private mail receipts. The cache
retains up to 128 entries for up to five minutes. The gateway also binds a
private R2 bucket when `media` is enabled. See the
[service checks and limits](../../deploy/azion/README.md#cache-cron-mail-and-media)
and the [measured results](../../docs/results.md#persistent-azion-staging).

## Prepare the site

Use a private working directory with mode 700 for each site. Create a
`site.json` in each directory. Use a unique generated Worker name and the
authorized Cloudflare account and subdomain. The SQLite example is

```json
{
  "name": "pf-azion-example-sqlite",
  "account_id": "0123456789abcdef0123456789abcdef",
  "workers_subdomain": "example",
  "backend": "sqlite",
  "woocommerce": true,
  "media": true
}
```

Set `woocommerce` to `false` for WordPress only. Set `media` to
`true` to create a private upload bucket. For MySQL, use `backend` set
to `mysql` and add `database` for the dedicated schema and
`hyperdrive_id` for its binding. Use a different Worker name for each
backend. The Hyperdrive helper below can fill in the binding ID.

## Build and publish the fixture assets

Build the WordPress archive with the checkout used to pack the CLI.
For SQLite, use `ENGINE=d1`. For MySQL, use `ENGINE=a` and name the
archive `mysql.zip` if you plan to use the Azure seed helper.

```sh
cd "$checkout"
npm ci --prefix runtime --ignore-scripts
umask 077
assets_run=$(mktemp -d)
mkdir "$assets_run/assets"
ENGINE=d1 WOO=0 bash runtime/build.sh
cp runtime/build/site.zip "$assets_run/assets/wordpress.zip"
cp research/azion-edge/assets.example.toml "$assets_run/assets.toml"
```

For WooCommerce, use the pinned plugin archive in `runtime/build/cache`.
To reproduce the measured WooCommerce setup, use the
[repacked archive procedure](SITE.md#sqlite) and publish its output as
`woo-fast.zip`. Copy only fixture archives into the static asset
directory. The static Worker serves those files at public URLs.

Set a unique Worker name in the copied config. Provide
`CLOUDFLARE_ACCOUNT_ID` and the scoped `CLOUDFLARE_API_TOKEN` in the
Wrangler process environment. Publish with the pinned wrapper.

```sh
bash deploy/wr deploy --config "$assets_run/assets.toml"
```

Use the URL Wrangler reports and the corresponding filenames as
`--site-url` and `--woocommerce-url` in the CLI guide. Use the same
local file bytes for setup, builds, and restores. The bundle verifies
the configured archive digests at runtime.

## Prepare the managed MySQL database

Apply the [Azure staging definition](../../deploy/azure-mysql/azion-staging.tfvars)
using an isolated Terraform state key. Inspect the plan and the firewall
rules before applying. For the measured WooCommerce setup, provision the
schema and seed it using the existing Azure helper. The asset directory
for this helper contains `mysql.zip` and `woo-fast.zip`.

```sh
bash research/azion-edge/azure-bootstrap.sh "$run" "$azure_group" "$azure_server" "$assets_run/assets"
node research/azion-edge/mysql-binding.mjs "$run/site.json" "$run/database.json"
```

Use the dedicated server's admin credentials through the bootstrap
script's environment. The helper admits the operator's IPv4 address
for the seed, removes the rule, and verifies the server's deletion
lock if it had to remove that lock during cleanup. The Hyperdrive
helper uses the Cloudflare token from its environment. It checks the
schema, Azure CA, verified TLS setting, and disabled query cache
before saving the binding ID in `site.json`.

For a WordPress-only MySQL experiment, provide an empty staging schema,
a scoped login, a verified Hyperdrive binding, and native PHP access to
the schema. Use `azion setup --mysql-config` with the owner-only schema
credential file. For a run already seeded by the Azure WooCommerce helper,
create its `bundle` directory and run `azion build --out "$run/bundle/site.mjs"`
with the matching archives, then run `azion add`.

## Inspect the site and its records

Deploy using [the CLI (Preview)](../../deploy/azion/README.md#prepare-a-site).
Open the generated Workers URL with Basic Auth user `staging` and the
private `access` value from `secrets.json`. Sign in to WordPress as
`stageadmin` using the private password in `seed-config.json`. The gateway
also accepts the access value in the `x-stage-key` header.

Keep the run directory private for the life of the site. The
`staging.json` and `azion.json` records identify the Workers, Azion
resources, and release. Keep the original asset files and the seed login
record with the backup. SQLite backups and restores use the CLI. Managed
MySQL backups and restores use the Azure database workflow.

## Check cache, cron, and mail

`azion check` runs the site probes before checking services. Run the
services probe on its own when investigating a checkout failure or
testing scheduled jobs in isolation.

```sh
python3 -I "$checkout/research/azion-edge/staging.py" verify-ops "$run"
```

The probe adds a synthetic WordPress event. It reads a cache entry in a
separate request, waits for the scheduled gateway to run the event, and
looks up the resulting mail digest in the operations Worker. The fixture
records a digest and acceptance time. Mail capture uses a seven-day
retention window, pruned when mail operations run. The optional provider
delivery proof uses a separately configured send credential and sender
and recipient bindings. The recorded staging proof sent one synthetic
message and removed those bindings afterward.

On a fresh gateway, allow up to 19 minutes for the first service check.
If it times out, inspect the gateway's scheduled events and the origin
response before retrying. A slow job can delay the fixture event. The
runner stops starting events after ten seconds, and an older queue can
take multiple ticks to drain. A new WooCommerce check uses a fresh cart
when retried.

## Remove a staging site

Take a SQLite snapshot or verify an Azure MySQL backup before removing a
site whose data you need. Run `azion remove --keep-data` using the
[CLI removal example](../../deploy/azion/README.md#remove-a-run). It
checks ownership, removes the gateway and its schedule, then removes the
owned Azion Workload, Deployment, Application, and Function. Use the same
run directory when retrying interrupted removal.

To remove the recorded operations and database Workers and their Durable
Object namespaces as well, use `--delete-data --confirm` with the name in
`site.json`. This permanently deletes the namespaces. Consumers lose access.
The command uses forced deletion only for the verified namespace-owning
Workers. Gateway and non-DO Workers use ordinary deletion. See the
[CLI example](../../deploy/azion/README.md#remove-a-run). The command leaves
media, external databases and local backups intact.

Removal requires the page number, page size, row count and total row count
for each namespace page (#4195). A page total alone cannot prove that all
rows arrived. If the counts are missing, removal stops.

To retire other retained resources, use the private site records and the
applicable infrastructure change process.

1. If you used `--keep-data`, remove the site's operations and database
   Workers with `--delete-data --confirm` as described above. Check their
   Durable Object namespaces and bindings.
2. Keep any uploads you need before emptying and deleting that site's
   media bucket. Remove the asset Worker when its archives are unused.
3. For MySQL, remove the recorded Hyperdrive binding after the database
   Worker is gone. Inspect a destroy plan using the isolated Azure
   Terraform state and follow the database retention policy.
4. Verify resource removal in each control plane.

The dedicated Azure server is billed while it runs. Cloudflare and Azion
usage also continues while schedules, Workers, storage, and workloads remain.
