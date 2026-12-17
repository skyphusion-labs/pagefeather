# Azion SQLite site fixture

This private research fixture runs the Pagefeather build in Azion Functions.
WordPress uses native PHP PDO SQLite for each request. The primary Azion SQL
database stores a gzip-compressed copy and its revision. A conditional update
commits the new copy. A stale writer receives HTTP 409. Run one request at a
time during the site smoke.

Run the [runtime gate](README.md) first. Prepare an empty private directory,
a WordPress-only site archive, and a separate short-lived Azion API token for
SQL. The runner sets the SQL token as a secret scoped to the disposable
Deployment and removes it at teardown.

```sh
scratch=$(mktemp -d)
mkdir "$scratch/seed" "$scratch/bundle"
unzip -q WORDPRESS_SITE_ZIP -d "$scratch/seed"
php research/azion-edge/seed-sqlite.php "$scratch/seed/wordpress" "$scratch/seed/wp.sqlite"
bash research/azion-edge/bundle-site.sh WORDPRESS_SITE_ZIP "$scratch/bundle"
python3 research/azion-edge/site-probe.py TOKEN_FILE "$scratch/wordpress.json" \
  "$scratch/bundle/site.mjs" --seed "$scratch/seed/wp.sqlite" --sql-token-file SQL_TOKEN_FILE
```

Create the initial SQLite file with native PHP. The live smoke renders its
homepage, publishes a post through WordPress, and reads the post through the
WordPress REST API in a separate request. A locally seeded WooCommerce database
adds a Store API cart, an offline checkout, and a separate persisted order read.

The generated hostname requires the probe header for all routes. Native seed
credentials are random and exist only in the test SQLite file. All test data
is synthetic.

## MySQL fixture

The MySQL runtime uses the approach A archive and the existing PHP database
drop-in. A WebSocket keeps each PHP request on one MySQL connection through
a disposable Worker and a dedicated Hyperdrive binding. The relay authenticates
before opening a database connection. Its MySQL user has access to one test
schema. The Function receives only the deployment-scoped relay secret.

Use the [Azure fixture and TLS procedure](../wasi-edge/README.md) for an
isolated schema, native WordPress seed, and Hyperdrive with caching off and
`VERIFY_IDENTITY`. Build with `ENGINE=a WOO=0`. Copy the example relay config
to a private directory, set its absolute entrypoint, unique Worker name and
dedicated Hyperdrive ID, and use the repository's pinned Wrangler. The relay
is served on the generated `workers.dev` hostname. Set the
`PF_MYSQL_RELAY_TOKEN` Worker secret to a random 32-byte hex token.

Supply the same relay token, the MySQL database name, and the relay URL in a
private JSON file with keys `relayToken`, `database`, and `relayUrl`. Run
`site-probe.py` with `--mysql-config` pointing to that file. Use `--woo` after
seeding the synthetic WooCommerce product and offline payment option.
