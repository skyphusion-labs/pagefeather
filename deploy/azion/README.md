# Azion CLI (Preview)

Run a private WordPress or WooCommerce fixture on Azion Functions through a
Cloudflare gateway. Use synthetic data on generated hostnames. Both the
SQLite and managed MySQL paths are in Preview.

## Run the command from a checkout

Use the same trusted Pagefeather checkout for the npm package, staging
installer, and asset build. On macOS or Linux, install Bash, Node.js 22
or later, and Python 3.11 or later. Native seeds also need PHP with the
selected database extension. Archive builds need ZIP tools. Use an Azion
API v6 account with a Production environment set to the Single deployment
policy, and a Cloudflare account with a Workers subdomain.

From the checkout root, pack the command locally.

```sh
checkout=$(pwd -P)
umask 077
package_dir=$(mktemp -d)
package_file=$(npm pack --pack-destination "$package_dir" --silent)
package_spec="$package_dir/$package_file"
azion() { npm exec --yes --package="$package_spec" -- pagefeather azion "$@"; }
azion --help
```

## Prepare a site

Follow the [staging guide](../../research/azion-edge/STAGING.md) to prepare
a mode 700 run directory with a `site.json` and the matching WordPress
archive. Run `npm ci --prefix runtime --ignore-scripts` in the trusted checkout.
Run `setup` to seed the database and build the application bundle.
For WooCommerce, pass the local WooCommerce archive and its published
HTTPS URL when using the staged asset Worker.

```sh
azion setup "$run" --source "$checkout" \
  --wordpress-archive "$wp_zip" --site-url "$wp_url" \
  --woocommerce-archive "$woo_zip" --woocommerce-url "$woo_url"
```

Omit the WooCommerce arguments for a WordPress-only site. For a native
MySQL seed, pass `--mysql-config` with the owner-only credentials for the
dedicated schema. Native MySQL seeding opens a connection from the
operator's machine. Use the staging guide for Azure bootstrap through
the temporary firewall rule. For a run seeded by that helper, use
`build` with `--out "$run/bundle/site.mjs"` after creating the bundle
directory. Use the existing seed login record with `add`.

Store the Azion and Cloudflare tokens in separate owner-only files. The
Cloudflare token needs access to the staging account's Workers. It also
needs R2 access if you enable uploads. Prepare the asset deployment first.
For MySQL, also prepare the dedicated schema and Hyperdrive binding.

```sh
azion add "$run" --source "$checkout" \
  --azion-token-file "$azion_token" --cloudflare-token-file "$cloudflare_token"
azion status "$run" --source "$checkout"
azion check "$run" --source "$checkout"
```

`add` prints the generated Workers URL. See the
[staging login instructions](../../research/azion-edge/STAGING.md#inspect-the-site-and-its-records)
for browser access.

`status` checks gateway authentication and the recorded revision.
`check` runs admin login, post publishing and readback, and the service
checks below. It uploads a fixture file when media is enabled. On a
WooCommerce run it also creates a bank-transfer test order. These checks
write fixture data.

## Cache, cron, mail, and media

| Service | What the staging installer wires up |
| --- | --- |
| Object cache | The operations Worker persists the WordPress `theme_json` object group in a Durable Object. The cache holds up to 128 entries with a maximum TTL of five minutes. |
| Cron | The gateway schedules WordPress jobs every two minutes. A tick can start up to four WordPress events and two WooCommerce Action Scheduler actions. The runner stops starting work after ten seconds. |
| Mail | The operations Worker captures a digest of each staging message. The check verifies a separate durable receipt for a scheduled message. The staging runbook covers the optional one-message delivery proof. |
| Media | Set `"media": true` in `site.json` to bind a private R2 bucket. The gateway requires authentication for reads. Each bridge message is limited to 256 KiB including base64 and message overhead. |

Both persistent backends passed the cache, scheduled cron, mail capture,
media, and checkout checks. A restored SQLite site also passed scheduled
cron and mail capture. Its existing order was readable, and fresh cart
writes returned HTTP 503. See the
[staging results](../../docs/results.md#persistent-azion-staging).

The first scheduled check can wait up to 19 minutes. Established runs
use a six-minute wait. Cron triggers can take up to 15 minutes to
propagate. [Cloudflare Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/)

If a WooCommerce smoke check stops before the service checks, run the
[cache, cron, and mail probe](../../research/azion-edge/STAGING.md#check-cache-cron-and-mail)
on its own.

On the published 0.7.2 package, the admin themes screen returned an empty HTTP
503. The cause is not known, and no retest is recorded (#4186).

## Update and rollback

Keep the run directory for the life of the site. The update records the
old and new releases before activation and confirms the new revision at
the gateway. After an interrupted update, retry it with the same bundle.
A rollback activates the recorded earlier release and confirms its
revision. Rollback changes the application release. The database and
uploads retain their current contents. Run one release operation per
site at a time, including operations in Azion Console. Use `build` to
prepare a new application file for an update while the site is serving.

```sh
azion build "$run" --source "$checkout" --out "$next_bundle" \
  --wordpress-archive "$wp_zip" --site-url "$wp_url" \
  --woocommerce-archive "$woo_zip" --woocommerce-url "$woo_url"
azion update "$run" --source "$checkout" --bundle "$next_bundle" \
  --azion-token-file "$azion_token" --cloudflare-token-file "$cloudflare_token"
azion rollback "$run" --source "$checkout" --azion-token-file "$azion_token"
```

## Back up and restore SQLite

Use `--out` for a single snapshot or `--archive-dir` for a private
directory of timestamped snapshots. The backup command checks the
database before publishing a new file. A freshness check verifies the
most recent archive for that site by its capture timestamp before running
live checks. For recurring backups, schedule the backup command in your
operator scheduler. The gateway schedule runs WordPress jobs.

Create the archive directory once with mode 700.

```sh
mkdir -m 700 "$archive"
azion backup "$sqlite_run" --source "$checkout" --archive-dir "$archive"
azion check "$sqlite_run" --source "$checkout" \
  --archive-dir "$archive" --backup-max-age-hours 24
```

Restore into a fresh private directory with a new Worker name and the
same WordPress or WooCommerce setting. Set `$snapshot` to the file path
printed by the backup command. Supply the source site's private
`seed-config.json` to carry over its admin password. Azure MySQL backups
and restores use the managed database workflow. The SQLite snapshot
contains database records. Keep the source asset build and retain R2
media separately. Absolute links saved in posts keep their
original values. Review the restored WooCommerce checkout result above
before using the restored run for checkout tests.

```sh
azion restore "$new_run" --source "$checkout" \
  --wordpress-archive "$wp_zip" --site-url "$wp_url" \
  --woocommerce-archive "$woo_zip" --woocommerce-url "$woo_url" \
  --snapshot "$snapshot" --login-file "$sqlite_run/seed-config.json"
azion add "$new_run" --source "$checkout" \
  --azion-token-file "$azion_token" --cloudflare-token-file "$cloudflare_token"
```

See the [staging limits](../../research/azion-edge/STAGING.md) for
snapshot and upload size limits.

## Remove a run

```sh
azion remove "$run" --source "$checkout" --keep-data \
  --azion-token-file "$azion_token" --cloudflare-token-file "$cloudflare_token"
```

Removal checks the recorded gateway binding and Azion resource names.
It deletes the gateway, its schedule, and the Azion workload resources.
The operations and database Workers, SQLite data, asset Worker, media
bucket, backups, and managed MySQL resources remain. The
[teardown guide](../../research/azion-edge/STAGING.md#remove-a-staging-site)
covers those resources separately.

To also remove the site's operations and database Workers and their Durable
Object namespaces, use the name from the run's `site.json` to confirm:

```sh
azion remove "$run" --source "$checkout" --delete-data --confirm "$site_name" \
  --azion-token-file "$azion_token" --cloudflare-token-file "$cloudflare_token"
```

This permanently deletes the Workers' Durable Object data. The command checks
the recorded Worker bindings and namespace inventory and refuses mismatches.
It does not remove media buckets, asset Workers, external MySQL or Hyperdrive
resources, or local backups. Follow the teardown guide for those resources.
Retry an interrupted removal with the same run directory.
