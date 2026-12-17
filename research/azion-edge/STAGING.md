# Persistent Azion staging

Run the verified PHP engine on Azion Functions. Use a generated Cloudflare
Worker hostname for private browser access. Each site has a separate staging
key and a WordPress administrator login. The Worker forwards authenticated
requests to the Azion origin. PHP runs inside Azion.

See the [experimental npm command](../../deploy/azion/README.md) for
preparing, checking, updating, rolling back, and restoring a private staging run.

The [Azure definition](../../deploy/azure-mysql/azion-staging.tfvars) creates a
dedicated East US MySQL Flexible Server with the Cloudflare IPv4 allowlist,
TLS, seven days of backups, and a deletion lock. The site uses a schema-level
user and verified TLS through Hyperdrive. The other site runs PDO SQLite on
Azion. A separate Durable Object saves revision-checked SQLite snapshots.
The current snapshot limit is 1,900,000 bytes.

Each site has an operations Worker for its theme object cache and private mail
receipts. The object cache follows the [salted theme cache](../bunny-edge/redis-cache.mjs)
experiment. WordPress scheduled jobs use the [bounded cron runner](../bunny-edge/cron-run.php)
and a Cloudflare schedule every two minutes. Each tick runs up to four standard
WordPress events and two Action Scheduler actions. It stops starting work
after ten seconds. A queue of older jobs can
delay newly scheduled events. The mail handoff uses the
[site jobs and email approach](../wasi-edge/HANDOFF.md) with a staging capture.
The optional delivery proof sends one synthetic message and keeps its provider
receipt. Regular staging messages are recorded by hash.
Set `media` to `true` in the site specification to create a separate private
upload bucket. The authenticated gateway reads the files. Staging limits
each media bridge message to 256 KiB, including its base64 payload.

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
  "woocommerce": true
}
```

For MySQL, use `backend` set to `mysql` and set `database` to the dedicated
schema name. Use a different Worker name from the SQLite site. First apply the
Azure Terraform plan from the dedicated state key. Inspect its resource actions
and the new server's firewall. Then use the existing Azure credentials for the
new server only.

Build the WordPress archives with `WOO=0`. Set `ENGINE=a` for the MySQL
archive. Copy them to a dedicated static asset directory with the WooCommerce
archive. Use [the asset example](assets.example.toml). Review and scan those
static files before deploying them to the generated hostname.

```sh
python3 research/azion-edge/staging-seed.py "$sqlite" WORDPRESS_ZIP --woocommerce WOO_ZIP
bash research/azion-edge/azure-bootstrap.sh "$mysql" AZURE_GROUP AZURE_SERVER ASSET_DIRECTORY
node research/azion-edge/mysql-binding.mjs "$mysql/site.json" "$mysql/database.json"
```

The Azure bootstrap temporarily admits the operator's IPv4 address, creates
the schema user, seeds the site, and removes the access rule. It can restore
the dedicated staging server's deletion lock after removing the rule.
The Cloudflare credentials must allow Workers, Hyperdrive, and the account CA
certificate read. The Hyperdrive command checks the actual origin and TLS
settings after creation.

## Build, release, and verify

For each site, make a `bundle` directory. Build against the corresponding
archive. Pass the pinned public asset URL for that archive. When the
WooCommerce archive is served from the asset Worker, supply its local path
and URL to carry its checksum in the build.

```sh
mkdir -p "$site/bundle"
PF_AZION_WOO_ARCHIVE=WOO_ZIP PF_AZION_WOO_URL=WOO_HTTPS_URL \
  bash research/azion-edge/bundle-site.sh WORDPRESS_ZIP "$site/bundle" SITE_HTTPS_URL
python3 research/azion-edge/staging.py up "$site" --token-file AZION_TOKEN_FILE
bash research/azion-edge/staging-loop.sh "$site" 3
```

Open the generated URL with Basic Auth user `staging` and the private
`access` value in `secrets.json`. Use WordPress user `stageadmin` with the
password in the private seed configuration. Keep both files in an approved
secret store. The gateway also accepts the access value in the
`x-stage-key` header for scripted requests.

The loop checks a scheduled WordPress event, a separate mail receipt and a
cross-request cache hit. It then runs the homepage, publish, Store API cart
and checkout checks. Each checkout attempt uses a fresh cart. Inspect the
reported HTTP status and phase before retrying. A new application build uses
`staging.py release` with the same token file, site directory, and workload
record. The current SQLite archive path can return HTTP 503 on busy requests.

Use `staging.py verify-admin` for a browser login smoke check. To copy and
check the current SQLite snapshot, run

```sh
python3 research/azion-edge/staging.py backup-sqlite "$sqlite" --output NEW_BACKUP_FILE
```

The backup command checks the database before writing a new private file.
Use the Azure backup workflow for the managed MySQL site.

Keep the `staging.json` and `azion.json` records with the stack. They identify
the Workers, Azion workload and its revision. The secrets stay in a separate
mode 600 file. The Azure server uses the independent Terraform state key.

## Remove a staging site

Take a SQLite snapshot or verify an Azure MySQL backup before removing a
site whose data you need. Use the private site record to identify its
resources. Remove them in this order.

1. Remove that gateway Worker's cron trigger and verify its schedule is
   empty. Remove the generated gateway after the last verification request.
2. Run `python3 research/azion-edge/probe.py AZION_TOKEN_FILE "$site/azion.json" --cleanup-only`
   to remove its owned Azion workload, deployment, application, and function.
3. Remove the recorded operations and database Workers for that site. Check
   that their Durable Object namespaces and bindings have been removed. Empty
   and delete that site's media bucket only after you have kept any uploads
   you need. Remove the asset Worker when no site uses its archives.
4. For MySQL, delete the recorded Hyperdrive binding after the database Worker
   is gone. Inspect a destroy plan using the site's isolated Azure Terraform
   state. Remove the dedicated server through that state. Keep any retained
   backup or export under the site's retention policy. Verify the expected
   resource names are absent in each control plane.

The dedicated Azure server is billed while it runs. Cloudflare and Azion
usage also continues while schedules, Workers, storage, and workloads remain.
