# Local Deno runtime

This experimental target runs one WordPress site on a loopback address. It uses
the pinned Pagefeather engine. WordPress data and uploaded media share a local
SQLite database. The same data directory holds the login keys. Scheduled jobs,
mail, WooCommerce, and hosting on Bunny are outside this target.

On macOS or Linux, use Deno 2.9.9, Node.js with npm, Python 3, Git, curl, zip, unzip, and cpio.
Run these commands in Bash from the repository root.

```sh
bash runtime/deno/prepare.sh
cd runtime
site_data="$PWD/build/deno-site"
read -rsp 'WordPress admin password (12 characters minimum): ' PAGEFEATHER_ADMIN_PASSWORD
printf '\n'
export PAGEFEATHER_ADMIN_PASSWORD
deno run --no-prompt --node-modules-dir=manual --allow-read=.,"$site_data" --allow-write="$site_data" \
  --allow-env=NODE_ENV,PAGEFEATHER_ADMIN_PASSWORD,PAGEFEATHER_ADMIN_EMAIL,PAGEFEATHER_SITE_TITLE \
  deno/serve.mjs install "$site_data"
unset PAGEFEATHER_ADMIN_PASSWORD
deno run --no-prompt --node-modules-dir=manual --allow-read=.,"$site_data" --allow-write="$site_data" \
  --allow-env=NODE_ENV --allow-net=127.0.0.1:8000 deno/serve.mjs serve "$site_data"
```

Sign in at `http://127.0.0.1:8000/wp-admin/` as `admin`. Use the same data
directory and port after a restart. An existing data directory needs mode
0700. To use a different port for a new site,
supply the port after the data directory in both commands and adjust
`--allow-net`.

For GET and HEAD, eligible files in the public build directory take priority
over PHP routes with the same path. Upload paths are excluded from static
serving. Static responses omit the `x-pagefeather-sql-requests` header.

Run these checks from the repository root after the build. They cover SQLite
transactions and install a disposable site to verify login, publishing, media,
and restart persistence.

```sh
(cd runtime && deno test --node-modules-dir=manual tests/deno-sqlite.test.mjs tests/deno-http-sql.test.mjs)
python3 -I runtime/tests/deno-smoke.py
```

### Test the SQL HTTP bridge locally

After security review, run the same smoke test with a loopback SQL server.
Keep the default local site in its own data directory. The smoke test creates
a separate directory and starts and stops both processes. WordPress data goes
through the HTTP bridge. Media stays in the site's local SQLite database.

```sh
python3 -I runtime/tests/deno-smoke.py --http-sql
```

This mode prints the SQL HTTP request count for publishing a post and reading
it after a restart. The SQL fixture requires its exact loopback host and a
token generated for each smoke run. The test runs both processes locally.

Add `--profile-sql` to report statement groups, repeated reads, and modeled
cache hits for post publishes, an image upload, and the first post read after
a restart. The profile uses disposable local data and omits SQL values and session
tokens. It shows the synthetic site's option names to identify prefetch candidates.

The HTTP SQL mode primes common WordPress options in one query per request.
Use `--no-option-prime` with `--http-sql --profile-sql` to measure the same
workloads with option priming disabled.

Use `--http-sql --profile-sql --prime-rest-terms` to test priming the cache for
categories and tags together. The experiment uses the stock post response
after priming. It skips requests that omit either field, custom post
taxonomies, and plugins that filter term queries. The profiled smoke tests
the term order after assignment and checks that clearing tags preserves the
assigned categories. Run with and without `--prime-rest-terms` to compare
the SQL request counts for the same workload.

Add `--local-sql-mode` with `--http-sql --profile-sql` to test returning the
translator's resolved session SQL mode from the bridge. The profile reports
how often the projection went to SQLite. The experiment applies only to
that projection on an open SQL session.

The local HTTP SQL bridge also batches translator metadata for the five core
tables used during post publishing. It holds the results for one request
and refreshes after schema-changing or unrecognized writes. Databases with
triggers use individual schema lookups. Use `--no-schema-prefetch` with
`--http-sql --profile-sql` to isolate this change. This test mode uses one
site process with exclusive ownership of its disposable SQL database.

Add `--prefetch-driver-version` with `--http-sql --profile-sql` to test
batching the translator's saved driver version read with its first foreign key
PRAGMA. The smoke test checks that both statements share one HTTP request and
that the lookup runs only once. The bridge can use the prefetched value only
on the immediately following database operation.
