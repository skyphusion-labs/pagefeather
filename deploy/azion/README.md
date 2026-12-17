# Experimental Azion CLI

The npm command runs the staging installer from a trusted
Pagefeather checkout. Use Azion API v6 with an existing Production
environment and generated hostnames. Pagefeather's supported
deployments use Cloudflare primitives. Run the staging installer on macOS or
Linux with Python 3.11 or later. Native seed preparation also needs PHP.

## Prepare a site

Follow the [staging guide](../../research/azion-edge/STAGING.md) to prepare
a mode 700 run directory with a `site.json` and the matching WordPress
archive. Run `npm ci --prefix runtime --ignore-scripts` in the trusted checkout.
Run `setup` to seed the database and build the application
bundle. For WooCommerce, pass the local WooCommerce archive and its
published HTTPS URL when using the staged asset Worker.

```sh
npx pagefeather azion setup "$run" --source "$checkout" \
  --wordpress-archive "$wp_zip" --site-url "$wp_url" \
  --woocommerce-archive "$woo_zip" --woocommerce-url "$woo_url"
```

Omit the WooCommerce arguments for a WordPress-only site. For a native
MySQL seed, pass `--mysql-config` with the owner-only credentials for the
dedicated schema. Native MySQL seeding opens a connection from the
operator's machine. Use the staging guide for Azure bootstrap through
the temporary firewall rule. A run prepared by that workflow can go
straight to `add` with its existing bundle and login record. Restore
from a SQLite backup uses the separate workflow below.

Store the Azion and Cloudflare tokens in separate owner-only files. The
Cloudflare token needs access to the staging account's Workers. It also
needs R2 access if you enable uploads. The MySQL schema, Hyperdrive
binding, and asset deployment must already exist. They remain independent
of the Azion release.

```sh
npx pagefeather azion add "$run" --source "$checkout" \
  --azion-token-file "$azion_token" --cloudflare-token-file "$cloudflare_token"
npx pagefeather azion status "$run" --source "$checkout"
npx pagefeather azion check "$run" --source "$checkout"
```

`status` checks that the gateway still requires authentication and serves
the recorded revision. `check` exercises admin login, publishing, media,
cron, private mail capture, and the theme cache. A WooCommerce run also creates
a private test checkout using bank transfer. These checks create fixture
data. Allow up to 19 minutes for the first scheduled check on a fresh
deployment. The [Cloudflare scheduler](https://developers.cloudflare.com/workers/configuration/cron-triggers/)
can spend up to 15 minutes propagating the trigger. Established sites
use a six-minute check. Regular staging mail stays in capture.

## Update and rollback

Keep the run directory for the life of the site. The update records the
old and new releases before activation and confirms the new revision at
the gateway. After an interrupted update, retry it with the same bundle.
A rollback activates the recorded earlier release and confirms its
revision. Rollback changes the application release. The database and
uploads retain their current contents. Run one release operation per
site at a time, including operations in Azion Console. Use `build` to
prepare the application file for an update while the site is serving.

```sh
npx pagefeather azion build "$run" --source "$checkout" --out "$next_bundle" \
  --wordpress-archive "$wp_zip" --site-url "$wp_url" \
  --woocommerce-archive "$woo_zip" --woocommerce-url "$woo_url"
npx pagefeather azion update "$run" --source "$checkout" --bundle "$next_bundle" \
  --azion-token-file "$azion_token" --cloudflare-token-file "$cloudflare_token"
npx pagefeather azion rollback "$run" --source "$checkout" --azion-token-file "$azion_token"
```

## Back up and restore SQLite

Use `--out` for a single snapshot or `--archive-dir` for a private
directory of timestamped snapshots. The backup command checks the
database before publishing a new file. A freshness check verifies the
most recent archive for that site by its capture timestamp before running live checks.

```sh
npx pagefeather azion backup "$sqlite_run" --source "$checkout" --archive-dir "$archive"
npx pagefeather azion check "$sqlite_run" --source "$checkout" \
  --archive-dir "$archive" --backup-max-age-hours 24
```

Restore into a fresh private directory with a new Worker name and the
same WordPress or WooCommerce setting. Supply the source site's private
`seed-config.json` to carry over its admin password. Azure MySQL backups
and restores use the managed database workflow. The SQLite snapshot
contains database records. Keep the source asset build and retain R2
media separately. Absolute links saved in posts keep their original
values.

```sh
npx pagefeather azion restore "$new_run" --source "$checkout" \
  --wordpress-archive "$wp_zip" --site-url "$wp_url" \
  --woocommerce-archive "$woo_zip" --woocommerce-url "$woo_url" \
  --snapshot "$snapshot" --login-file "$sqlite_run/seed-config.json"
npx pagefeather azion add "$new_run" --source "$checkout" \
  --azion-token-file "$azion_token" --cloudflare-token-file "$cloudflare_token"
```

See the [staging limits](../../research/azion-edge/STAGING.md) for
snapshot and upload size limits.

## Remove a run

```sh
npx pagefeather azion remove "$run" --source "$checkout" --keep-data \
  --azion-token-file "$azion_token" --cloudflare-token-file "$cloudflare_token"
```

Removal checks the recorded gateway binding and Azion resource names.
It deletes the gateway, its schedule, and the Azion workload resources.
The operations and database Workers, SQLite data, asset Worker, media
bucket, backups, and managed MySQL resources remain. The
[teardown guide](../../research/azion-edge/STAGING.md#remove-a-staging-site)
covers those resources separately.
