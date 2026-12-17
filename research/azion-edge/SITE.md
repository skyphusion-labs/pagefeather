# Azion WordPress and WooCommerce fixtures

Use these private fixtures to check the Pagefeather PHP runtime on Azion.
Start with the [runtime gate](README.md). Build the WordPress archive with
`WOO=0`. Use the SQLite build for PDO SQLite or `ENGINE=a` for MySQL.
The fixture loads the pinned WooCommerce archive when you pass `--woo`.
For persistent staging and the npm lifecycle, use the
[staging runbook](STAGING.md).

Serve the site archive from a temporary static asset deployment. Use
[the Wrangler example](assets.example.toml) with the site archive in its
asset directory. Pass the asset URL as the last argument to the bundle
script. The runtime verifies SHA-256 for the site, the PHP Wasm, and
WooCommerce before loading them.

```sh
scratch=$(mktemp -d)
mkdir "$scratch/seed" "$scratch/bundle"
unzip -q WORDPRESS_SITE_ZIP -d "$scratch/seed"
php research/azion-edge/seed-sqlite.php "$scratch/seed/wordpress" "$scratch/seed/wp.sqlite"
bash research/azion-edge/bundle-site.sh WORDPRESS_SITE_ZIP "$scratch/bundle" SITE_ASSET_URL
```

Use native PHP to seed WordPress. For a WooCommerce run, activate the pinned
plugin in the seed, create the fixture product with slug
`bunny-woo-probe-product`, and enable bank transfer. Use only synthetic data.
The live smoke renders the homepage, publishes a post, and reads it through
the WordPress REST API in a separate request. A WooCommerce run also adds a
product to the Store API cart, reads the cart, checks out with bank transfer,
and reads the order in a fresh request.

## SQLite

PHP runs PDO SQLite inside the Azion Function. Every request loads the
latest SQLite file and uses a revision check to save changes. A stale writer
receives HTTP 409. Run the smoke one request at a time.

For the snapshot Worker, copy [the example](sqlite-snapshot.example.toml)
to the private directory. Set an absolute entry point, a unique Worker name,
and a random 32-byte hex `PF_SQLITE_RELAY_TOKEN` Worker secret. The
Worker stores test snapshots up to 1,900,000 bytes. Pass its generated
`workers.dev` URL and token in a private JSON file with keys
`url` and `token`. The probe seeds and removes the snapshot.

```sh
python3 research/azion-edge/site-probe.py TOKEN_FILE "$scratch/wordpress.json" \
  "$scratch/bundle/site.mjs" --seed "$scratch/seed/wp.sqlite" --sqlite-relay SNAPSHOT_CONFIG
```

To test the native Azion SQL store, use `--sql-token-file SQL_TOKEN_FILE`.
The runner creates a new Environment and stores a separate short-lived token
in a secret scoped to that Environment. The native store keeps a gzip
snapshot and its revision in Azion SQL. All four hosted fixture runs returned
`Missing SQLite secret`. Use the snapshot Worker for a working fixture.
Revoke the token when testing ends.

For the HPOS trial, use a copy of the native WooCommerce seed with HPOS
tables already present and synthetic products. The trial has no order history
to migrate. Enable the custom order tables and turn off sync on the copy.

```sh
cp "$scratch/seed/wp.sqlite" "$scratch/seed/hpos.sqlite"
sqlite3 "$scratch/seed/hpos.sqlite" <<'SQL'
INSERT INTO wp_options (option_name, option_value, autoload) VALUES
  ('woocommerce_custom_orders_table_enabled', 'yes', 'off'),
  ('woocommerce_custom_orders_table_data_sync_enabled', 'no', 'off')
ON CONFLICT(option_name) DO UPDATE SET option_value=excluded.option_value;
SQL
```

For the raw snapshot trial with repacked WooCommerce assets, download the
pinned WooCommerce 11.2.1 archive. The repacker verifies its hash and checks
each output entry against the original. The entry list records the measured
compression change. ZIP metadata can differ, so the bundle pins the hash of
the generated archive. Serve it from the same private test assets as the
site archive.

```sh
python3 -I research/azion-edge/repack-woo.py ORIGINAL_WOO_ZIP "$scratch/woo-fast.zip"
PF_AZION_WOO_ARCHIVE="$scratch/woo-fast.zip" PF_AZION_WOO_URL=WOO_ASSET_URL \
  bash research/azion-edge/bundle-site.sh WORDPRESS_SITE_ZIP "$scratch/bundle" SITE_ASSET_URL
```

## MySQL

MySQL uses the approach A PHP drop-in. A WebSocket keeps each PHP request on
one MySQL connection. The hosted run used a temporary Worker as the
[rendezvous](mysql-rendezvous.example.toml) for the Azion function and
the [local runner](mysql-runner.mjs). The runner opens MySQL over a local
Unix socket with a user scoped to one fixture schema. MySQL can run with
TCP disabled. The runner accepts a private JSON file containing
`socketPath`, `user`, `password`, `database`, `relayToken`, and
`runnerUrl`. Use the Worker URL with `wss:` and path `/runner`.
Start the runner before making site requests.

Use the same token for the Worker secret `PF_MYSQL_RELAY_TOKEN`, the
runner, and the MySQL probe configuration. Provide the probe with a private
JSON file containing `relayToken`, `database`, and `relayUrl`. Use the
Worker URL with `wss:` and path `/mysql`.

```sh
node research/azion-edge/mysql-runner.mjs RUNNER_CONFIG
python3 research/azion-edge/site-probe.py TOKEN_FILE "$scratch/mysql.json" \
  "$scratch/bundle/site.mjs" --mysql-config MYSQL_CONFIG
```

Run the two commands in separate terminals. Run one site fixture per
rendezvous at a time. The example [direct relay](mysql-relay.example.toml)
can instead use a dedicated Hyperdrive binding and the same `/mysql`
protocol.

The generated Azion hostname requires the probe header. The site runner
removes its Azion resources at exit. Use `--cleanup-only` with the same
ledger to retry Azion cleanup. Remove the temporary Workers and local
database after verification.
