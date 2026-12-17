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
