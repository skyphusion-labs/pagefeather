# Import an existing WordPress site (issue #31)

A step-by-step guide for approach A on Azure MySQL is [Adopt an existing site](../../docs/guide/adopt-existing-site.md). This page is the reference.

`deploy/import.sh` moves an existing WordPress site into a site that `deploy/deploy.sh` made: the database, the uploads, and the theme and plugins. The source site is only read. Nothing in the script connects to it: you give it a dump file.

This version supports the variants `d1`, `bunny-sqlite` and `bunny-mysql` (see `deploy/import.sh`), and `b-dosql` (the database is the SQLite of the PHP Durable Object), `c1` (the database, uploads, theme and plugins; see "Variant c1") and `a`, with `a2` (the database, uploads, theme and plugins; see "Variant a and a2"). The design for the other variants is in [issue #31](https://github.com/skyphusion-labs/pagefeather/issues/31). Prior art: [docs/engineering/prior-art.md](../../docs/engineering/prior-art.md), "Moving existing sites".

The live proof that import works on every path is the runbook [docs/runbooks/import-proof.md](../../docs/runbooks/import-proof.md). It has not been run for every path. Variant `b-dosql` was run on a deployed site on 2026-11-06 (see "Measured on a deployed site" below) and again by a stranger run on 2026-12-11 ([row](https://github.com/skyphusion-labs/pagefeather/issues/1861#issuecomment-7618207661), main 3d8fb89b).

## What you need

The machine that runs `import.sh` needs all of these. Measured on Ubuntu 24.04 with php-cli 8.3 (pi1211 stranger run, [row](https://github.com/skyphusion-labs/pagefeather/issues/1861#issuecomment-7618207661)):

- **`php` (the CLI) with the `pdo_sqlite` extension.** On Ubuntu or Debian: `sudo apt-get install -y php-cli php-sqlite3`. Check it: `php -m | grep -x pdo_sqlite` must print `pdo_sqlite`. On macOS, install PHP with Homebrew (`brew install php`) and run the same check; this was not tested on macOS. `import.sh` runs the same check first and stops with exit 2, naming `php-sqlite3`, when it fails. [Start here, step 2](../../docs/guide/start-here.md#step-2-install-the-tools-in-your-terminal) installs no PHP.
- **`python3`, `curl`, `tar`, `zip` and `unzip`, and Terraform.** These are the tools of Start here, step 2. `NAME` makes the script read the site's Terraform state.
- **Network access.** Step 1 of "Steps" gets the SQLite driver at `SQLITE_DI_REF` of `runtime/build.sh`.
- **For variant a and a2 only: the `mysql` client** (`A_LOAD_VIA=mysql`, see "Variant a and a2"). On Ubuntu or Debian: `sudo apt-get install -y mysql-client`. [Start here, MySQL option](../../docs/guide/start-here-mysql.md) installs it for an Azure server. Run `mysql --version` on the machine that runs the import. See [Approach A on WfP](#approach-a-on-wfp) for the login and TLS settings.
- **To remove a site after a test:** [Remove a site](../../docs/guide/start-here.md#remove-a-site) (built-in database) or [Remove a site](../../docs/guide/start-here-mysql.md#remove-a-site) (MySQL option).

The source server needs only what step 1 below uses (`wp` or `mysqldump`, and `tar`).

## Use

1. On the source server, make a dump with `--hex-blob`:

   ```sh
   wp db export site.sql --hex-blob
   # or
   mysqldump --single-transaction --hex-blob -u USER -p DATABASE > site.sql
   ```

   Also make an archive of `wp-content` (the uploads, themes and plugins):

   ```sh
   tar czf wp-content.tar.gz -C /path/to/wordpress wp-content
   ```

2. On a fresh clone, prepare and build the target first. The version check reads the build before the dry run prints an import line.

   ```sh
   (cd runtime && npm ci && ./prepare.sh && ./build.sh)
   ```

   Run a dry run. Use an explicit `WORK` so the next step can still read the extracted content. It reads the dump and the archive, and prints the `deploy.sh` line that builds the site's theme and active plugins in. On variant `a` the dry run also reads the live site (`/_sqlimport?info=1`, `deploy/import.sh` `a_prepare`, before the dry-run stop), so it needs a deployed site at `URL`; the line is printed before that read:

   ```sh
   URL=https://my-site.acct.workers.dev DUMP=site.sql CONTENT=wp-content.tar.gz SPIKE_TOKEN=x DRY_RUN=1 WORK=./import-work ./deploy/import.sh
   ```

   **On a first run the dry run exits 1. That is expected.** The theme and the plugins are not in the build yet, so it prints `NOT IN THE BUILD (the site will not look or work the same): ...` and stops with exit 1 (measured, import2). The deploy line is printed before that. Read it, then go to step 3. With no `WORK`, a dry run that prints the deploy line keeps its private work directory, because the line's `IMPORT_CONTENT` path is inside it, and the last lines print `kept for the deploy line above: <dir>` and the `rm -rf` line that removes it. Do not remove it before step 3 ends. It holds the site's data (mode 700). A script with `set -e` stops at this line. `ALLOW_MISSING=1` makes the dry run exit 0, and it also imports without this check, so set it only for a dry run.

3. Make the target site with that line. The printed line holds only `IMPORT_CONTENT=...`, `IMPORT_THEMES=...` and `IMPORT_PLUGINS=...`, and ends with `./deploy/deploy.sh`. The `IMPORT_CONTENT` path must still exist: it is the kept directory of step 2 (or your `WORK`). Copy the whole line, with its quotes (`IMPORT_PLUGINS='a b'`), and put `VARIANT=b-dosql BENCH=0 MEDIA=1 NAME=my-site` before `./deploy/deploy.sh`. `NAME` is the site name you use again in step 4. `MEDIA=1` makes the R2 media bucket for the uploads. Export `CLOUDFLARE_API_TOKEN` and `ACCOUNT_ID` first, as in [Start here, step 4](../../docs/guide/start-here.md#step-4-make-your-site). The result:

   ```sh
   IMPORT_CONTENT=... IMPORT_THEMES=... IMPORT_PLUGINS=... VARIANT=b-dosql BENCH=0 MEDIA=1 NAME=my-site ./deploy/deploy.sh
   ```

   **Do not run step 4 until this command ends with exit 0.** In one run (import3) `deploy.sh` stopped with exit 1 after 218 s, after the Worker upload, with `the serving version could not be read from the deployments API; the deploy stops`. It was not run again, so we do not know that a second run clears it. The script's own advice is to run the deploy again. [If a command stops](../../docs/guide/operator.md#if-a-command-stops) has the general advice.

4. Import:

   ```sh
   URL=https://my-site.acct.workers.dev NAME=my-site DUMP=site.sql CONTENT=wp-content.tar.gz ./deploy/import.sh
   ```

   When step 3 has ended with exit 0, you can remove the work directory from step 2. If the dry run made the directory, use the `rm -rf` line it printed. The import of this step makes and removes its own work directory.

   With `CONTENT`, the uploads go to the media bucket. That needs `CLOUDFLARE_API_TOKEN` and `ACCOUNT_ID`, as for `deploy.sh`.

   `NAME` reads `SPIKE_TOKEN` from the Terraform workspace of `deploy.sh`. You can set `SPIKE_TOKEN` instead.

   On PlanetScale (Vitess), use MySQL's `mysqldump` without `--single-transaction`: Vitess refuses `ROLLBACK TO SAVEPOINT`, so that flag fails. `mariadb-dump` also fails, because it sends `MAX_STATEMENT_TIME`, which only MariaDB has (measured by the lead on 2026-11-06 with mysqldump 8.4 against the a2 test database).

If `import.sh` or `deploy.sh` stops, read the last lines and see [If a command stops](../../docs/guide/operator.md#if-a-command-stops). `deploy.sh` can be run again with the same command; a transient API read stopped it once (import3, step 3).

The import replaces the whole database of the target site. Log in with the users and passwords of the source site. To remove the target and its data, follow [Remove a site](../../docs/guide/start-here.md#remove-a-site).

**The source WordPress must not be newer than the build's.** The build pins its WordPress version as `WP_VERSION` in `runtime/build.sh` (7.2 at main `018d0c8e`). On the source, run `wp core version` and `wp option get db_version`. The import compares the source database version with the build, as described under "Rules and limits".

Options: `DRY_RUN=1` stops before the import and shows what changes. `SKIP_MEDIA=1` does not send the uploads (the script says that the images are missing). `OLD_ORIGIN` sets the old site address (default: the `home` option of the dump). `ALLOW_MISSING=1` imports when the theme or an active plugin is not in the build. `WORK` sets the directory for work files you want to keep. With no `WORK`, the import makes a private temporary directory and removes it when the command exits, except after a dry run that prints the deploy line (step 2): that directory is kept, and the dry run prints its path and the `rm -rf` line. The two-step `c1` import needs an explicit `WORK` for both steps.

## Import a transfer archive

A transfer archive carries a WordPress SQL dump or SQLite file plus wp-content.
The archive packer takes existing files. Use `--dump site.sql` for a MySQL
dump or `--sqlite site.sqlite` for a driver-made WordPress SQLite file.

```sh
python3 deploy/import/transfer-bundle.py pack --dump site.sql --content wp-content.tar.gz --out site-transfer.tar.gz
```

Pick the target database with `VARIANT`.

| Target | Import settings |
| --- | --- |
| Durable Object SQLite | `VARIANT=b-dosql` (default). Use `NAME` for a checkout deployment or supply the site's `SPIKE_TOKEN`. |
| Cloudflare D1 | `VARIANT=d1 D1_CONFIG=wrangler.toml D1_DATABASE=site-db`. Use an empty, dedicated D1 database and the usual Wrangler credentials. |
| Bunny MySQL | `VARIANT=bunny-mysql` and the same direct `MYSQL_*` credentials. Use an empty dedicated database or one whose WordPress home matches `URL`. Pause writes and QStash jobs before loading a running Bunny site. |
| Bunny Database | `VARIANT=bunny-sqlite BUNNY_SQL_URL=...` and `BUNNY_SQL_TOKEN_FILE` with a private write token for an empty, dedicated database. Set `BUNNY_SITE_TOKEN` if the bunny.run test site requires its probe token for the final HTTP check. |
| MySQL | `VARIANT=a A_LOAD_VIA=mysql` and the [MySQL connection settings](#approach-a-on-wfp). When importing a SQLite archive, also set `NATIVE_DDL` to matching native MySQL table definitions from the destination. |

```sh
URL=https://my-site.acct.workers.dev NAME=my-site BUNDLE=site-transfer.tar.gz ./deploy/import.sh
```

The target needs the source site's active themes and plugins in its build.
D1 and Bunny Database require an empty destination. The Durable Object and
MySQL commands replace data. D1 rejects an archive before sending uploads
when a generated statement exceeds its
[100,000-byte limit](https://developers.cloudflare.com/d1/platform/limits/).
The D1 loader writes normal quoted text and uses hex when text contains NUL.
Set `DRY_RUN=1` to prepare the
import and check the archive without loading it. The archive contains
user records and password hashes. Keep it private.

## Export a Pagefeather site

Stop writes while collecting the database and uploads. Set `OUT` to a new
archive path and choose the database source.

| Source | Export settings |
| --- | --- |
| Durable Object SQLite | `VARIANT=b-dosql URL=...` and the site's `SPIKE_TOKEN`. The existing object dump route carries application rows and schema. Its numeric precision and internal sequence limits also apply here. To export as MySQL SQL, pass matching `NATIVE_DDL`. |
| Cloudflare D1 | `VARIANT=d1 D1_CONFIG=wrangler.toml D1_DATABASE=site-db`. The export reads the remote database through the pinned Wrangler. |
| Bunny Database | `VARIANT=bunny-sqlite BUNNY_SQL_URL=...` and `BUNNY_SQL_TOKEN_FILE` with a private read token. The export pages a consistent database view. You can also set `BUNNY_SQLITE_SNAPSHOT` to a local SQL snapshot or `BUNNY_SQLITE_SNAPSHOT_KEY` to a private Bunny Storage snapshot captured during the same write freeze as the uploads. |
| Cloudflare or Bunny MySQL | `VARIANT=a` for Cloudflare or `VARIANT=bunny-mysql` for Bunny and the [MySQL connection settings](#approach-a-on-wfp). Use a read-only user and install the MySQL `mysql` and `mysqldump` clients. Set `WP_TABLE_PREFIX` for a non-default prefix. Triggers are omitted. |

Use `CONTENT` to include an existing wp-content archive. Set `MEDIA_BUCKET`
to include uploads from object storage. The export can combine both sources
and refuses overlapping files with different bytes. The archive keeps the
supplied theme and plugin files, translations, media, and fonts. Use the
normal build step to select theme and plugin code for the destination.

```sh
VARIANT=a MEDIA_BUCKET=source-media OUT=site-transfer.tar.gz ./deploy/export.sh
```

A native SQLite archive can move among the three SQLite backends without
MySQL DDL. When converting it to MySQL at import, use the
[row converter's DDL instructions](#move-a-b-dosql-sites-rows-skyphusion-labspagefeather1750).

## Transfer between deployment paths

Each path reads and writes the same archive. MySQL exports carry a MySQL
dump. Native SQLite archives use the WordPress SQLite driver and the
`wp_` prefix. A MySQL destination loading a SQLite archive needs
`NATIVE_DDL` from the destination. The importer matches tables when the
MySQL destination has a different prefix.

| Path | Export | Import |
| --- | --- | --- |
| Cloudflare standalone Approach A | `deploy/export.sh` with `VARIANT=a` and the direct MySQL and R2 settings | `deploy/import.sh` with the same database kind, the site URL and operator token, and the target settings |
| Cloudflare standalone Durable Object SQLite | `deploy/export.sh` with `VARIANT=b-dosql` and the site's URL, token, and R2 settings | `deploy/import.sh` with the target URL and token. Use `NAME` for a Terraform-managed site. |
| Cloudflare WfP Approach A | `OUT=site.tar.gz deploy/wfp/site export my-site` with the direct MySQL credentials | `BUNDLE=site.tar.gz deploy/wfp/site import my-site` with the direct MySQL credentials. Both commands check the credentials' host, port, and database against Hyperdrive. |
| Cloudflare WfP Durable Object SQLite | `OUT=site.tar.gz deploy/wfp/site export my-site` | `BUNDLE=site.tar.gz deploy/wfp/site import my-site` |
| Cloudflare D1 | `deploy/export.sh` with `VARIANT=d1` and the source D1 settings | `deploy/import.sh` with `VARIANT=d1` and an empty destination D1 database |
| Bunny MySQL | `deploy/export.sh` with `VARIANT=bunny-mysql` and the source MySQL and Bunny Storage settings | `deploy/import.sh` with `VARIANT=bunny-mysql` and the destination settings |
| Bunny Database | `deploy/export.sh` with `VARIANT=bunny-sqlite`, Bunny Database access, and Bunny Storage settings | `deploy/import.sh` with `VARIANT=bunny-sqlite` and an empty destination Bunny Database |

For a standalone Worker made with `pagefeather worker add`, use its saved
operator token and the site-specific `pf-sa-<name>-media` bucket. With an R2
deploy token and the account ID, the checkout commands mint the bucket
credential. A named WfP site's commands use the existing Terraform workspace
and site map. For another storage provider supply the private credentials
described below. The retired c1 path is outside this transfer matrix.

## Import or move uploads from another storage service

The [SSH source](#read-the-source-over-ssh) and `CONTENT` carry local
WordPress files. To add offloaded uploads to the same import, set
`SOURCE_MEDIA_BUCKET` with `SOURCE_S3_ENDPOINT`, `SOURCE_S3_REGION`,
`SOURCE_S3_PREFIX` and `SOURCE_MEDIA_CRED_FILE` as needed. Use
`SOURCE_MEDIA_PROTOCOL=bunny` for Bunny Storage HTTP. If the database stores
absolute URLs pointing to the old object store or CDN, set `MEDIA_FROM_URL`
to the old public uploads base. The importer maps that base to the new site's
uploads path, including URLs inside PHP serialized values. Reconfigure any
offload plugin that still generates URLs from its provider settings.

On export and on the import destination, use `MEDIA_BUCKET`, `R2_ENDPOINT`,
`S3_REGION`, `S3_PREFIX`, `MEDIA_PROTOCOL` and `R2_CRED_FILE`. For R2,
the account and deploy token can mint a bucket-scoped temporary credential.
For other providers, provide a private credential file. S3 credentials use
`R2_KEY_ID`, `R2_SECRET` and optional `R2_SESSION_TOKEN`. Prefixes default
to `uploads/`. An explicitly empty S3 prefix reads the root and requires a
read-only credential for a dedicated media bucket.

For Bunny Storage, set `MEDIA_PROTOCOL=bunny`, use the regional Storage HTTP
endpoint without the zone path, and set the bucket to the zone name. Write
`BUNNY_STORAGE_ACCESS_KEY` in the private credential file using the zone
password. Existing Bunny Storage zones work through the
[Bunny Storage HTTP API](https://bunny.net/docs/api-reference/storage).

For a media-only copy, run `deploy/import/media-move.sh SOURCE TARGET`. Set
`SRC_MEDIA_PROTOCOL` and `DST_MEDIA_PROTOCOL` independently. Use
`SRC_R2_ENDPOINT` and `DST_R2_ENDPOINT`, the two credential files
(`SRC_CRED_FILE` and `DST_CRED_FILE`), and the optional
`SRC_S3_REGION`, `DST_S3_REGION`, `SRC_S3_PREFIX`, and `DST_S3_PREFIX`
to choose the two stores and prefixes. Use a read-only source credential.
The same copy and verification include fonts under `uploads/fonts/`.
Imports also recognize older archives that store Font Library files in
`wp-content/fonts/`. A second pass checks SHA-256 before skipping existing
objects, so a different file of the same size is replaced.

The upload path reports excluded dot files, executable PHP uploads, and
oversize keys. The site build uses its own database and cache drop-ins and
loads mu-plugins only when explicitly selected. The published CLI and
cutover workflow are part of the [site portability plan](../../docs/engineering/site-portability.md).

## A source that is already SQLite

**Known limit: no step here makes this file from a stock site.** A stock WordPress site on MySQL has no driver-made SQLite file, and this repository has no command that makes one from it. For that site, use `DUMP` (steps 1 to 4 above). Use `SQLITE` only when you already have the file. The SQLite path was not run in the pi1211 stranger rows for this reason.

WooCommerce on b-dosql is [experimental and unsupported](../../docs/guide/limits.md#woocommerce-on-the-built-in-database-is-experimental-and-unsupported-4557). Use MySQL when you move a store.

A site that already keeps its database in SQLite made by the `sqlite-database-integration` driver needs no MySQL dump. A c1 container store is one example, and so is its Litestream replica restored to a file. Give the file as `SQLITE` in place of `DUMP` (variants `b-dosql`, `d1`, and `bunny-sqlite`):

```sh
URL=https://my-site.acct.workers.dev NAME=my-site SQLITE=store.sqlite CONTENT=wp-content.tar.gz ./deploy/import.sh
```

`deploy/import/sqlite-source.php` takes the place of step 2. It reads the file over a read-only connection and writes a consistent copy (`VACUUM INTO`), so the source is never changed. It then prints the same report as a dump: the rows of each table read back through the driver, and the site facts. Search-replace, the dbmove import and the per-table count check (steps 3 to 7) run unchanged. The report also carries `"source": "sqlite"` and `driver_version`, the driver version recorded in the file (`_wp_sqlite_global_variables`).

It refuses, with exit 1 and before it writes any file, each of these:
- a file that `PRAGMA integrity_check` does not call `ok`;
- a WAL beside the file that is not empty, because the copy would miss what is only in the WAL (checkpoint it, or restore to a file first);
- a file the driver did not make;
- a file made by a driver newer than the pinned one (`SQLITE_DI_REF`). An older one is fine, because the driver configures an older file for its own version at first use;
- a table prefix other than `wp_`, because the import runs the driver without the runtime's patches, and that driver cannot rename a table (import that site through a MySQL dump, which renames as it reads);
- a multisite network.

Tests: `tests/run.sh` section 11. The rows and site facts match the dump path for the same fixture, and the source file's SHA-256 is unchanged. Each refusal leaves no output file. Two mutations turn a test red: the WAL check off, and the prefix check off.

## The site's own mu-plugins

A mu-plugin always runs, so the import copies none unless you name it. The build's run of `content.sh` lists the source's mu-plugins: `content: mu-plugins in the source, NOT copied unless named in IMPORT_MU_PLUGINS`. To build some in, add `IMPORT_MU_PLUGINS` (file or directory names under `mu-plugins/`) to the `deploy.sh` line the import printed:

```sh
IMPORT_CONTENT=... IMPORT_THEMES=... IMPORT_PLUGINS=... IMPORT_MU_PLUGINS="shop-cart.php shop-cart.js" VARIANT=b-dosql BENCH=0 MEDIA=1 NAME=my-site ./deploy/deploy.sh
```

`runtime/build.sh` and `research/c1-woo-container/build.sh` copy them with `content.sh --mu` AFTER the build's own mu-plugins. A name the build already has (for example `edge-cache.php` or `r2-uploads.php`) is refused, so a site's mu-plugin never replaces one of the framework's. The same rules as for plugins apply: a name with `/` or `..`, a missing name and a symbolic link are refused. A mu-plugin written for the old host (for example one that reads a file only that host had) still needs reading before you name it.

Tests: `tests/run.sh` section 6b. A mutation with the name check off lets a site's `edge-cache.php` replace the framework's, and the test turns red.

## Into a Workers for Platforms site

For a site of `deploy/wfp`, use `deploy/wfp/site import <name>` (see `deploy/wfp/README.md`, "Importing an existing site"). It reads the site's origin, `SPIKE_TOKEN` and media bucket from that site's workspace. It mints a temporary R2 credential for the bucket (`deploy/wfp/r2_temp.py`) and passes the bucket and the credential file to `import.sh` as `MEDIA_BUCKET`, `R2_ENDPOINT`, `R2_CRED_FILE` and `R2_CRED_REFRESH` (`deploy/wfp/site`, `import_one`). It deletes the file after the step. The credential cannot be revoked alone; it expires after `R2_TEMP_TTL` (21600 s). `import.sh` also accepts `R2_KEY_ID` and `R2_SECRET` in place of the file, but nothing in this repository sets them. With `MEDIA_BUCKET` set, `import.sh` reads no Terraform state for the uploads.

## Read the source over SSH

In place of `DUMP` and `CONTENT`, give the server and the WordPress directory there:

```sh
SSH=user@old-host SSH_WP=/var/www/html URL=https://my-site.acct.workers.dev NAME=my-site ./deploy/import.sh
```

`import.sh` sends `deploy/import/remote-export.sh` over `ssh <host> bash -s` twice: once for the database, once for `wp-content`. The two results go into `WORK`, and the import goes on as with files. Nothing is installed on the server.

- **Read only.** The script writes nothing on the server: no file, no temp file. The dump uses `--single-transaction --skip-lock-tables`, so it takes no lock, and InnoDB tables stay writable while it runs. Its only output is stdout.
- **The database:** with WP-CLI on the server, `wp db export -` (with `--hex-blob`). Without it, `mysqldump` with the `DB_*` constants of `wp-config.php`. The script reads the file as text (`php -r` with a regular expression), so `wp-config.php` does not run. A constant that is not a plain string (for example `getenv(...)`) is an error.
- **No credential leaves the server, and none is stored.** SSH uses your own SSH setup (agent, `~/.ssh/config`). The database password goes to `mysqldump` in a defaults file on a pipe (process substitution): it is not in the arguments, not on the server's disk, and not sent here. Nothing goes into the repository.
- **`wp-content`:** a gzip tar, without cache-like folders. `SSH_EXCLUDE` (a space list of paths under `wp-content`) replaces the default `cache upgrade ai1wm-backups updraft backups-dup-lite wflogs`. `SSH_CONTENT=0` skips `wp-content`.
- **`SSH_CMD`** (default `ssh`) adds options, for example `SSH_CMD="ssh -p 2222 -i ~/.ssh/old-host"`. It is split on spaces.
- **The server needs** bash, and WP-CLI, or `php` and `mysqldump`.

Tests (`tests/run.sh` section 10): the script runs here through a fake `ssh`, on a fake site whose WordPress tree, `HOME` and `TMPDIR` are read-only. The checks:
- the dump comes through `mysqldump` (and through WP-CLI when it is there);
- the password is not in the arguments, and it is decoded as PHP does: `\n` in single quotes stays two characters;
- the port comes from `DB_HOST`;
- `cache` is left out;
- nothing on the server changes;
- `import.sh SSH=...` reaches its dry run, with a space in the server path.

Six mutations each turn a test red: a temp file on the server, the password in the arguments, no `--skip-lock-tables`, C escapes in single quotes, the exclude list ignored, and the remote command without `%q`. Not run against a real server.

## Steps

| Step | Tool | What it does |
| --- | --- | --- |
| 1 | `import.sh` | Gets the SQLite driver at `SQLITE_DI_REF` of `runtime/build.sh`. The driver writes its own `_wp_sqlite_*` tables, and the runtime reads them, so the version must be the same. |
| 2 | `dump-to-sqlite.php` | Runs the dump through the driver into a new SQLite file. Changes the table prefix to `wp_`. Prints the rows of each table, the site address, the theme and the active plugins. It warns about a foreign key that cannot be used (no parent table in the dump, or no unique key on the parent columns), and stops when that table has rows. For each child table, SQLite names only one key without a unique parent, so load again after the repair. In a site on SQLite, an `INSERT`, a `DELETE`, or an `UPDATE` of the key column fails on such a child table. With a parent that has no unique key, an `INSERT`, a `DELETE`, or an `UPDATE` of the referenced column fails on the parent table too. |
| 3 | `search-replace.py` | Changes the site address to the new origin. Safe for PHP serialized data. |
| 3b | `cancel-emails.py` | Marks the source site's pending order emails canceled (issue #364). See "Pending order emails". Variant `a` does it in `mysql-prepare.py --emails`. |
| 4 | `untar.py`, `import.sh` | With `CONTENT`: extracts the archive safely and prints the `deploy.sh` line for the theme and plugins. Then stops if the theme or an active plugin is not in the local build. |
| 5 | `dbmove-file.py`, `runtime/dbmove.py` | Writes the SQLite file as a `dbmove` dump and imports it into the PHP object. |
| 6 | `dbmove.py export`, `dbmove-file.py counts` | Exports the database again and compares the rows of each table. |
| 6b | `media.sh` | With `CONTENT`: puts `wp-content/uploads` into the media bucket (see "Uploads"). |
| 7 | `import.sh` | Gets the home page without the page cache. It must be HTTP 200. |

## Pending order emails

WooCommerce sends its order emails later, through Action Scheduler: one action for each email, in the group `woocommerce-emails`. A dump carries the source site's PENDING email actions. They belong to the source site. The new site would send them late, or a second time if the source site already sent them.

So the import marks every pending action in that group `canceled` (step 3b). It does not delete them, so the row counts of step 6 do not change. It writes one Action Scheduler log row for each, which the Scheduled Actions screen shows. The output has the count, for example `pending emails: 900 canceled` (the sample store). With `DRY_RUN=1` it prints `would be canceled` and changes nothing.

To keep them pending, set `IMPORT_KEEP_PENDING_EMAILS=1`. The output then says `kept`.

Variant `a` (MySQL) builds its statements from the dump, not from the SQLite copy. So `mysql-prepare.py --emails` gets the pending email actions from the SQLite copy and changes their status to `canceled` in the statements. It adds one log row for each, after all the tables. The output line and the opt-out are the same. The row check after the load counts the log rows.

## Variant c1

`c1` keeps its database in SQLite on the container disk, and Litestream replicates it to R2 at `REPLICA_PATH` (default `store`) in the replica bucket. The import does not change that replica. It runs in two phases:

1. **Seed.** `VARIANT=c1 URL=... NAME=my-store WORK=./import-work DUMP=site.sql ./deploy/import.sh`, with `CLOUDFLARE_API_TOKEN` and `ACCOUNT_ID`. The script makes the database as for `b-dosql` (steps 1 to 3), with no WAL beside it. It puts the file at `<new path>.seed.sqlite` in the replica bucket, with the site's Litestream key (object read and write on the replica bucket only; `deploy/terraform/c1.tf`). The new path is `import-<time>`. Then it prints two lines: the `deploy.sh` line and the check line.
2. **Deploy** with `REPLICA_PATH=<new path> SEED_SHA256=<sha>`, and with your other `c1` options the same as before. The next container finds no replica at the new path, so it loads the seed (`research/c1-woo-container/container/seed.sh`). Then Litestream replicates it, and every later start restores it.
3. **Check.** `VARIANT=c1 VERIFY=1 WORK=<the same WORK> ... ./deploy/import.sh` reads `/_stats.php?what=seed`: the SHA-256 and the rows of each table that the container loaded before PHP ran. It compares them with the seed, then gets `/`.

The container stops (it does not start) if the seed download or its SHA-256 check fails, so it never installs an empty site over an import. To go back, deploy with the old `REPLICA_PATH`: its replica is unchanged.

**With `CONTENT`** (a `wp-content` archive):
- The seed phase also puts the uploads into the site's media bucket (`media.sh`, the same key that `b-dosql` uses). The c1 Worker serves `/wp-content/uploads/<path>` from the key `uploads/<path>` too.
- The printed `deploy.sh` line starts with `IMPORT_CONTENT=... IMPORT_THEMES=... IMPORT_PLUGINS=...`. `research/c1-woo-container/build.sh` copies them in with `content.sh`, under the same rules as for `b-dosql`.
- The deploy comes after the seed, so the build check accepts a theme or plugin that is in the c1 build or in the archive. Without the archive, a plugin that only the site had stops the seed phase with `NOT IN THE BUILD`.
- Run a dry run first (`DRY_RUN=1`, with `NAME`, `CLOUDFLARE_API_TOKEN` and `ACCOUNT_ID` set) to see the line.

## Variant a and a2

`a` is PHP in the Worker with MySQL through Hyperdrive: MariaDB on the box of `deploy/mysql` (`MYSQL=vultr`), or PlanetScale (`a2`, `MYSQL=external`). Every variant a site carries a Hyperdrive binding, and that includes a site made by `deploy.sh`. So the site's Worker route (`/_sqlimport`, which you get with `VARIANT=a URL=... NAME=... DUMP=site.sql ./deploy/import.sh` and no `A_LOAD_VIA`) refuses a full import: the Worker answers 409 before any statement runs ("Approach A on WfP" below). **Import a variant a site with the `mysql` client:** add `A_LOAD_VIA=mysql` and the login of "The bulk load on kind a" below: `A_LOAD_VIA=mysql VARIANT=a URL=... NAME=... DUMP=site.sql CONTENT=... ./deploy/import.sh`. On an Azure server, your machine needs the temporary firewall rule while the load runs ([reach the server from your machine](../azure-mysql/README.md#reach-the-server-from-your-machine)). Measured on RC3 `5ea1165c` (2026-12-14, Azure): the Worker route was refused, and the client route imported 214 rows in 12 tables ([mysqlimp row](https://github.com/skyphusion-labs/pagefeather/issues/1861#issuecomment-7691088173), [a2 row](https://github.com/skyphusion-labs/pagefeather/issues/1861#issuecomment-7691381273)). For the deploy line of a variant a site, use the step 4 line of [Start here, MySQL option](../../docs/guide/start-here-mysql.md) with the `IMPORT_CONTENT`, `IMPORT_THEMES` and `IMPORT_PLUGINS` values that the dry run prints. To remove the site after a test, see [Remove a site](../../docs/guide/start-here-mysql.md#remove-a-site).

The import reads server settings and checks the final row counts through the site's Worker. The DDL preflight and bulk load connect to the database through the `mysql` client.

### Approach A on WfP

**Workers for Platforms kind a (#1478):** `/_sqlimport` refuses `replace=1` with a 409 on a kind a site (it carries a Hyperdrive binding), and so any body that holds a `DROP` statement (a plain `mysqldump` has a `DROP TABLE IF EXISTS` before every `CREATE`). Both answer before any statement runs. A `replace` and a DROP both remove tables first; a later part that fails would leave a partial database with no way back. This also applies to a standalone site made by `deploy.sh`, which carries the same Hyperdrive binding: on such a site `sqlimport.py load --replace` and `deploy/import.sh` (the `/_sqlimport` path) are refused too, so use the client path below there as well.

**The bulk load on kind a goes through the `mysql` client**, against the provider database, with the statements `mysql-prepare.py` makes: `A_LOAD_VIA=mysql` in the environment of `deploy/import.sh` (or `deploy/wfp/site import`, or `tests/fixtures/load-sample-store.sh`, which sets it for a kind a site) makes `a_load` pipe the same DROP, CREATE and INSERT statements into `mysql` instead of sending them to `/_sqlimport`. Then the row counts are compared through `/_sqlimport?counts=1` (read only) and the object-cache and page-cache versions schemas (`/_ocversions`, `/_pcversions`) are handled around the load (#1659, #1478, skyphusion-labs/pagefeather#1736): `sqlimport.py unversion` removes each versions table and its triggers and reads back `table:false` and no triggers BEFORE the client runs (a stop after the client's DROP then leaves no versions row, which would keep a salt that never moves), and `sqlimport.py versions` installs them fresh (the table is new, so there is no old number to keep; both caches start their version rows at the install time in ms) after the row counts match, and reads them back. Its not-installed answer fails unless the status reads `table:false` and no triggers.

A fresh versions table starts each group at the install time in milliseconds so workers do not reuse old cached entries.

For an Azure site, use the site's own database user and database name. The onboarding output names them, but it does not contain the password. If you did not keep a password for that user, see [Azure per-site password rotation](../azure-mysql/README.md#rotation-f4). Update the existing Hyperdrive configuration with the new password before you run the import. Use the same per-site login for `MYSQL_USER` and `MYSQL_PASSWORD` on the machine that runs the client.

**The site's cron is held during the load (pagefeather#2594).** On a live kind a store the cron object runs Action Scheduler every minute. In the #1748 live run it wrote rows into the freshly loaded tables, and the row check stopped the import (`ROWS DIFFER` in `actionscheduler_actions`, `_claims`, `_logs` and `options`). So after the connection check and the DDL dry run, and before the first change, `sqlimport.py hold` sends `POST /_hold?ms=3600000` (the move hold of `runtime/move-hold.mjs`; on approach A the Worker forwards it to the cron object) and reads back `held:true`. The hold stops the next cron leg, not one already running: in the second #1748 load a leg that started seconds before the hold wrote one row into `actionscheduler_actions` after the load had made that table. So every `/_hold` answer carries `legRunning` (the cron object's run record: started, not done, younger than 15 minutes), and `hold` waits until it reads `false` twice, 5 seconds apart (`cron hold: a cron leg that started before the hold is still running; waiting for it to end`). A leg still running after 15 minutes stops the import before the first change (`CRON LEG STILL RUNNING`). A build without the field gets a warning and the row check stays the gate. `sqlimport.py unhold` (`/_hold?off=1`) ends it after the row counts match. A load that stops keeps the cron held for up to 1 hour, so the cron does not run on a partial database. A new load sets the hold again, and `POST /_hold?off=1` with the operator token ends it sooner. A site with the cron off answers `cron: off`. A site built before the route answers 404: the import warns and goes on, and the row check stays the gate. A wrong token, a transport error, a 5xx, or a hold that does not read back stops the import before anything changes (`CRON NOT HELD`), because a cron UPDATE can pass the row check; `HOLD_OPTIONAL=1` makes those a warning and loads without the hold. The hold is set once for 1 hour: a load that takes longer runs the rest without it, and the row check is then the only gate (split a very large load, or end and set the hold again with `sqlimport.py hold <url> 7200000`, the 2 hour maximum).

A leg that died or lost a write can leave an unfinished record. The hold can wait up to 15 minutes for that record to age out. The hold covers the cron object. Live visitor requests can still queue `wc_run_batch_process` while `wc_pending_batch_processes` is set. The import still requires the row counts to match (#2598).

**The DDL runs under the site's sql_mode (pagefeather#1795).** A strict server (PlanetScale: `NO_ZERO_DATE`) refuses `DEFAULT '0000-00-00 00:00:00'` in a CREATE TABLE with ERROR 1067, and the CREATE statements carry no per-statement mode (only the INSERTs do). So the client input starts with `SET SESSION sql_mode='<mode>'`: the site's recorded `HYPERDRIVE_SQL_MODE`, else the provider's mode from the one table (`deploy/provision/provider-caps.mjs`, asked through its node CLI; the provider is `HYPERDRIVE_PROVIDER` or derived from `MYSQL_HOST`). The mode passes the table's allowlist before it is written; a bad one stops the run before anything changes. A provider with no mode (azure, vultr, external) sends no SET; the same SET is valid on MySQL 8 and MariaDB. Before the versions removal and the drop, a DDL dry run (`a_load_ddl`) runs every CREATE TABLE under a scratch name `<prefix>impchk_<n>` with the same SET and drops it at once, as `/_sqlimport?preflight=1` does: a DDL the server refuses leaves the site as it was.

The login is in the environment only, never argv: `MYSQL_HOST`, `MYSQL_USER`, `MYSQL_PASSWORD`, `MYSQL_DATABASE` (optional `MYSQL_PORT`, and `MYSQL_SSL_MODE`, default `VERIFY_IDENTITY`). `MYSQL_SSL_MODE` defaults to `VERIFY_IDENTITY` (certificate and host name checked). The VERIFY modes need a CA file, or the real client stops before it connects (`ERROR 2026: CA certificate is required`): set `MYSQL_SSL_CA` to a CA bundle file (written as `ssl-ca`), or leave it unset and the first system bundle found is used (`/etc/ssl/cert.pem` on macOS, `/etc/ssl/certs/ca-certificates.crt` on Debian and Ubuntu, `/etc/pki/tls/certs/ca-bundle.crt` on Red Hat; the PlanetScale documentation uses the system bundle). None found is a refusal before anything is changed. Before the versions schema is removed, a `SELECT 1` through the same option file proves the login, the host, the TLS mode and the CA, so a connection fault changes nothing. `MYSQL_STAGED_CNF` is set by the loader and `import.sh` for their own run only; a value from an earlier shell is refused (unset it). `REQUIRED` encrypts without checking the certificate and must be named; `PREFERRED` is refused (the client would go on without TLS). On the MariaDB box of `deploy/mysql` with a self-signed certificate, set `MYSQL_SSL_MODE=REQUIRED` knowingly. Not measured here: that the real client verifies a PlanetScale certificate against the system store. The login is written to a client option file, mode 600, in a private temp directory (`mysql-login.sh`); `deploy/import.sh` and `tests/fixtures/load-sample-store.sh` write it first and unset `MYSQL_PASSWORD`, so the terraform, curl, php and python steps do not inherit it, and the directory is removed on exit and on INT, TERM and HUP. The client reads only that file (`--defaults-file`), so a `~/.my.cnf` cannot override the host, user or TLS mode. On PlanetScale the login is a short-lived password, made for the load and deleted after it:

```
pscale password create <db> main <name> --role admin --ttl 2h   # host, username, password: shown once
export MYSQL_HOST=... MYSQL_USER=... MYSQL_PASSWORD=... MYSQL_DATABASE=<db>
A_LOAD_VIA=mysql ... deploy/import.sh     # or tests/fixtures/load-sample-store.sh <site> (SITE_SOURCE=wfp|deploy|registry: see its header)
pscale password delete <db> main --name <name> --force
```

The provider must allow the client's source IP. If the client stops part way, the site's tables are already dropped: the database is empty or partial, and the script says so. An append load (no `replace`, no DROP in the body) still runs through `/_sqlimport`, on a connection of its own for each request (`runtime/sqlimport-route.mjs`). It cannot drop a table, but a part that fails still leaves the rows that earlier parts inserted; it was proven 12 of 12 on a throwaway site, which does not show that the intermittent failure is gone. `/_sqlimport` does not reinstall the versions table itself (it refuses the DROP-bearing dumps that remove it, and an append load adds tables, never drops them); the client step above does.

1. Steps 1 and 2 as for `b-dosql` (the dump in SQLite gives the prefix and the site facts).
2. `GET /_sqlimport?info=1`: the server version (MariaDB or MySQL) and its `max_allowed_packet`. The value comes from the server (`SELECT @@max_allowed_packet`, then `SHOW VARIABLES`, because through Vitess a system variable SELECT can return no row). With no value, the import stops: it never guesses a size.
3. `mysql-prepare.py` makes the statements:
   - The prefix becomes `wp_` only in table names (`DROP TABLE`, `CREATE TABLE`, `INSERT INTO`), in the option `<prefix>user_roles` and in the user meta keys that start with the prefix. The columns are found by name in the dump's `CREATE TABLE`. Never in other content: a post that names `wpx_options` keeps it.
   - The site address changes in the string values, safe for serialized data, except in `guid`.
   - Hyperdrive does not keep session settings between statements, so mysqldump's `NO_AUTO_VALUE_ON_ZERO` line would not reach its INSERTs. Each INSERT carries its own: `SET_VAR(sql_mode='NO_AUTO_VALUE_ON_ZERO')` on MySQL and PlanetScale, and `SET STATEMENT sql_mode='NO_AUTO_VALUE_ON_ZERO' FOR` on MariaDB.
   - An INSERT is split between rows to fit `max_allowed_packet` (less 1 KiB), and at most 1.4 MB (one part of the request).
   - A `CREATE TABLE` string with a backslash after `DEFAULT` becomes a hex literal. Wordfence has `binary(16) DEFAULT '\0...'`. With a backslash, the server's `sql_mode` (`NO_BACKSLASH_ESCAPES`) would decide what the string means.
   - Tables without the prefix, triggers and routines are not imported, and the script lists them.
4. **Preflight:** every `CREATE TABLE` of the dump runs first under a scratch name (`wp_impchk_<n>`) in the DDL mode (below), and is dropped again. A `CREATE` that the server refuses stops the import here, and the site is not changed.
5. `POST /_sqlimport?replace=1` (part 0), then the other parts. **`replace=1` drops every `wp_` table first. A run that stops after that, for example on an INSERT the server refuses, leaves the site EMPTY or PARTIAL.** The script prints the part, the line and the error where it stopped. Fix the cause and import again.
6. `GET /_sqlimport?counts=1`: `COUNT(*)` of every `wp_` table, compared with the rows of the dump, then `GET /`.

**DDL mode.** A `CREATE TABLE` runs as `BEGIN`, `SET SESSION sql_mode='NO_AUTO_VALUE_ON_ZERO'`, the `CREATE`, then `COMMIT` (whenever `BEGIN` ran). A `SET_VAR` hint cannot go on DDL. Through Hyperdrive and Vitess, a `SET` holds for the next statement only inside a transaction (`docs/research/approach-a2.md`, probe E2; `php/hyperdrive-db.php` does the same). The first deployed round trip into `wp-a2` (2026-11-06, from `ed0dcc8`) had no DDL mode. It stopped at `CREATE TABLE wp_actionscheduler_actions`: `Invalid default value for 'scheduled_date_gmt'` (errno 1067), PlanetScale's strict mode against `DEFAULT '0000-00-00 00:00:00'`. That happened after `replace=1`, so `wp-a2` was left empty. That is why the preflight exists. `id-zero.sh` did not show it, because its table has no date column. MariaDB's default mode may accept zero dates, and then MariaDB hides this defect. `info=1` now reports the server's `sql_mode` (null through Vitess), so a run shows which mode the server has.

**`/_sqlimport`** (`runtime/sql-import.js`):
- It serves variant `a` only, `a2` included; every other variant gets 404. It needs the `SPIKE_TOKEN` secret and its header; with no secret it refuses, unlike other spike endpoints.
- Before it runs any statement of a request, it checks all of them. It allows only `DROP TABLE IF EXISTS`, `CREATE TABLE` (column list and table options) and `INSERT ... VALUES` with literals, on a table named `wp_*`. Refused: `GRANT`, `SET` (`SET GLOBAL` included), `LOAD DATA`, `SELECT`, `INTO OUTFILE`, a function in `VALUES` (for example `LOAD_FILE`), `DATA DIRECTORY`, a comment, a second statement. Tests: `tests/sqlimport-check.mjs` and `tests/sqlimport-endpoint.mjs` (both in `run.sh`).

**With `CONTENT`:** the same path as `b-dosql`. Step 4 extracts the archive, prints the `deploy.sh` line and checks the b2 build (`deploy.sh` builds variant `a` with `ENGINE=a` and the `IMPORT_*` variables). Step 6b puts the uploads into the media bucket after the database (a site with `MEDIA=1`). No code is particular to `a` here. Run locally on 2026-11-06 against a stand-in for an `a` site (`/_sqlimport` and `/`) with the a2 dump and the WordPress 7.1.4 archive: line printed, preflight 98, every table matches (8583 rows), upload step reached (`SKIP_MEDIA=1`), `GET /` 200. Not run on a deployed `a` site.

**Query cache:** confirmed OFF, not changed. Terraform makes the Hyperdrive config of variant `a` with `caching = { disabled = true }` (`deploy/terraform/main.tf`, `cloudflare_hyperdrive_config.wp`), and `a2` is variant `a`, so it uses the same resource. The count reads do nothing to avoid a cache.

**Id 0:** `tests/a/id-zero.sh` imports rows (0, 5) into `wp_idzero_test` on a deployed site, with the hint and, as the red control, without it (`NO_HINT=1`). It must read the lowest id 0 with the hint and 1 without. It touches only that table. Measured 2026-11-06 by the lead, deployed from `03d8676` (rows in `docs/results.md`):

| Site | Server | With the hint | Without it (red control) |
| --- | --- | --- | --- |
| `wp-ref-a` | MariaDB 10.11.14 | 2 rows, lowest id 0 | 2 rows, lowest id 1 |
| `wp-a2` | PlanetScale 8.4.11-Vitess | 2 rows, lowest id 0 | 2 rows, lowest id 1 |

So the hint keeps id 0 on both servers, and without it both renumber.

**Round trip on PlanetScale, measured 2026-11-06** (`docs/results.md`). The a2 dump went back into `wp-a2`, run by the lead from a worktree that never deployed the site, with `DEPLOY_STATE=r2`:

| Run | Code | Result |
| --- | --- | --- |
| 1 (04:31Z) | `ed0dcc8`, no DDL mode | FAIL at `CREATE TABLE wp_actionscheduler_actions`: errno 1067, the zero-date default under PlanetScale's strict mode. It stopped after `replace=1`: `wp-a2` was left empty. |
| 2 | `3e1e033`, DDL mode and preflight | Pass. Preflight 98 `CREATE TABLE`; 228 statements in 1 part (52 tables dropped first); every table matches, 8583 rows in 98 tables; `GET /` 200. The site came back. |

"address changed in 3 values" on a round trip: three `http://wp-a2...` values became `https://`.

**Not measured yet: MariaDB with the DDL mode.** A round trip into `wp-ref-a` is a separate step. The a2 dump is plain mysqldump output, so it can be the source there too. With it, the address changes from `wp-a2` to `wp-ref-a`. The first run on `wp-ref-a` (from `a2a9c11`) read every count as null: `mysql-bridge.js` returns a binary-charset column as `{"$b": base64}`, and MariaDB reports `COUNT(*)` and `MIN()` that way. `sql-import.js` now decodes every cell, and a count that is not an integer is an error.

## Theme and plugins (build input)

`runtime/build.sh` copies them when `IMPORT_CONTENT` is set (`deploy/import/content.sh`):

- `IMPORT_THEMES`: theme directories (the active theme and its parent). `IMPORT_PLUGINS`: plugin directories or one-file plugins (the part before the first `/` of each entry in `active_plugins`).
- A theme or plugin of the same name in the build is replaced, so the site runs its own version, which matches its database. The exception is `sqlite-database-integration`: the runtime needs the build's pinned copy.
- Not copied: drop-ins (`wp-content/*.php`, for example `db.php`, `object-cache.php`, `advanced-cache.php`: the build has its own), and `mu-plugins`. The script lists both, so you can decide.
- Refused: a name with `/` or `..`, a name that is not in the archive, and a symbolic link in a copied tree (zip follows links, so a link could put files from your computer into the site).
- The Worker has a size limit. Each plugin adds to `site.zip`; `build.sh` prints its size.

## Uploads

`media.sh` puts each file `wp-content/uploads/<path>` at the key `uploads/<path>` of the media bucket. That is the key the Worker serves at `/wp-content/uploads/<path>`, and the key `php/r2-uploads.php` writes, so the URLs of the site do not change. The content type comes from the file name.

- It uses R2's S3 API (`curl --aws-sigv4`, as `deploy/variants/r2-empty.sh` does) with a temporary R2 credential for this site's media bucket only (object read and write), minted from the deploy token by `deploy/wfp/r2_temp.py` (#1031, the deploy/wfp path, #273). It needs Workers R2 Storage Write, not API Tokens Write. Terraform makes no key, so nothing is left to delete. The credential cannot be revoked alone: it expires after `R2_TEMP_TTL` (21600 s), and `media.sh` mints a fresh one on a refusal. Its file is mode 600 in the work directory, and it is removed after the step.
- Not sent: PHP files and dot files (for example `.htaccess`), which the Worker never runs or serves, and paths whose key is longer than 1,024 bytes.
- Content type (#1750, M14): `media.sh` never types an upload into an active type by its name. With `R2_TYPES_FILE` (lines of key, TAB, type) a key gets exactly that stored type. Without it, only image (not SVG), audio, video, PDF and plain text names are typed by name; every other name, `.svg` and `.html` included, is stored as `application/octet-stream`, which is what WordPress itself stores for a name it does not allow.
- Moving the media of one site to another site's bucket: `deploy/import/media-move.sh <source bucket> <target bucket>` (#1750). It mints an `object-read-only` credential for the source, limited to the `uploads/` prefix (the source bucket also holds database snapshots; `r2_temp.py mint <bucket> <ttl> <file> object-read-only uploads/`, the API's `permission` and `prefixes` fields, https://developers.cloudflare.com/r2/api/s3/temporary-credentials/), pulls every key under `uploads/` with `media-pull.py` (each key refused if it is not a safe local path, the stored Content-Type recorded), pushes with `media.sh` twice (the second must send 0), and reads the target back: object count and total bytes equal, key by key, and one HEAD per stored type. Keys `media.sh` does not send (`.php`, dot files, over 1,024 bytes, folder markers) are counted apart. Uploads are copied as they are, HTML and SVG included. Exit 1 on a partial copy, naming the counts; run it again to finish. The source is only read. Offline test: `tests/media-move-test.sh`. Not run live yet. It needs about the size of the uploads in free disk.
- Resumable: a key that exists with the same size is not sent again. `import.sh` runs `media.sh` twice, and the second run must send nothing. That is the check.
- Only a HEAD of 404, or a 200 with another size, means "send it" (issue #124). A HEAD that is refused or fails (401, 403, a curl error, a 5xx) is tried again for `R2_RETRY_S` (90) s, and then the file fails with the code (`fail head 403 <key>`). It never counts as missing: on 2026-11-06 (`wp-c1-w92b`) the check run sent a file again right after the first run, which is what a refused HEAD did then. A PUT of 401 or 403 is tried again in the same way. `tests/media-refuse-test.sh` covers it.
- `JOBS` (default 8) sets the requests at a time.

## The archive

`untar.py` treats the archive as untrusted. It stops and extracts nothing if a member is a link, a device or a FIFO, or has an absolute path or `..`. It makes only files and directories, with mode 644 or 755 (no setuid). It skips macOS metadata (`._name` files, which `tar` on macOS adds, and `__MACOSX/`). The archive can have `wp-content/` at its top, or the contents of `wp-content`.

## Rules and limits

- **`--hex-blob` is necessary.** Without it, mysqldump writes binary values as `_binary '...'`. The driver (3.1.3) does not read a character set introducer, so the script stops on that statement and tells you to use `--hex-blob`. Upstream issue [#456](https://github.com/WordPress/sqlite-database-integration/issues/456) (charset and collation support) is open and can be related.
- **The table prefix becomes `wp_`.** The runtime reads `wp_options` by name. The prefix changes in the dump text, before the driver reads it. The import runs the driver without the runtime's patches, and that driver cannot rename a table after it makes it: `ALTER TABLE ... RENAME TO` returns no error and does not change the table, and `RENAME TABLE` is not supported (3.1.3, measured 2026-11-06). The script also changes the option `<prefix>user_roles` and the user meta keys that start with the prefix. A table without the prefix keeps its name.
- **The site address.** `home` and `siteurl` must be the same origin with no path. WordPress in a subdirectory is not supported. Both schemes (`http://` and `https://`) of the old host change to the new origin. So does the JSON form (`https:\/\/`). A longer host (`old.example.com.other.net`) or another port does not change. The `guid` column does not change (WordPress uses it as an identifier). A `C:` serialized value (custom serialization) does not change, and the output counts it.
- **The source WordPress version must not be newer than the build's.** `import.sh` checks it after the dump is read (`version-check.py`): the source's `db_version` option (the same for `DUMP`, `SSH` and `SQLITE`) against `$wp_db_version` in the build's own `wp-includes/version.php` (`runtime/build/wordpress`, else the cached `wordpress-<WP_VERSION>.zip`; for c1 the c1 build). A newer source stops the import with exit 1 and a message naming both numbers; a source with no `db_version`, or a build it cannot read (run `runtime/build.sh`), also stops it. The reason, measured (import3, [row](https://github.com/skyphusion-labs/pagefeather/issues/1861#issuecomment-7618207661)): a WordPress 7.2 source on the 7.1.5 build logged in and served pages, but every admin page redirected to `/wp-admin/upgrade.php`. Not tested: whether `upgrade.php` completes, and what it does to a newer database. An older source passes (not tested). `IMPORT_SKIP_VERSION_CHECK=1` skips the check; the offline tests use it.
- **Generated columns stop an import, for every target** (#5286). The built-in database cannot compute them, and they would load as NULL or 0. Variant `a` (MySQL) cannot load such a dump either, because mysqldump writes a column list in its `INSERT` statements. The script names each table and column, and imports nothing. Make each one a normal column on the source first, then make the dump again. The column does not update itself after that, so change the code that reads it too.
  - `STORED`: `ALTER TABLE t MODIFY c <type>` without the expression keeps the values.
  - `VIRTUAL`: MySQL refuses `MODIFY` (error 3106, measured on 8.4.13). Add a column, then `UPDATE t SET c_new = c`, drop `c`, and rename `c_new` to `c`. Drop the indexes on `c` first, and make them again after. That `UPDATE` also changes each `ON UPDATE CURRENT_TIMESTAMP` column of the rows, with no error. Keep each one by adding it to the statement: `UPDATE t SET c_new = c, upd = upd`.
- **Not supported:** a multisite network (a `<prefix>blogs` table), and a dump that is not one site.
- **The work files hold the site's data** (user e-mail addresses and password hashes). The directory is mode 700. If you set `WORK`, remove it when you are done.
- **Numbers.** A dump file from `dbmove-file.py` and an export of the Worker both write a whole REAL value as `1.0`. An export of an older Worker writes it as `1`. The columns are REAL, so SQLite stores both as REAL. That is why step 6 compares row counts, not the text of the rows.
- **The dump file is checked before the first part (#5148).** `dbmove.py import` reads the whole file first. It sends nothing when a line is not a JSON object with SQL, when a line is over 1,500,000 bytes, when there is no end line, when a line comes after the end line, or when the row count of the end line is not correct. The message gives the line number. `dbmove-file.py from-sqlite` stops at a row over the limit and writes no file. The check does not run the SQL. An error that only the database finds, for example a constraint, still stops the import at its part, and the parts before it stay.

## Terraform state

`import.sh` reads the site's spike token, media bucket and R2 endpoint (with `NAME`) from the site's Terraform state. It initialises Terraform as `deploy.sh` does (`deploy/tf-backend.sh`). It never makes a workspace: a site it cannot find is an error that says what to do.

- **Local state (the default)** is only in the clone that ran `deploy.sh` (`deploy/terraform/terraform.tfstate.d/`). Run `import.sh` in that clone.
- **`DEPLOY_STATE=r2`** (with `STATE_BUCKET`, `STATE_ENDPOINT` and the R2 key) works from any clone. If that clone has no `sites/<name>.tfvars`, the script takes the same values from the state's outputs.
- The import applies no Terraform: it only reads outputs, so it cannot change any resource of the site.

A fresh clone failed before this with `Required plugins are not installed` (2026-11-06): the script read outputs without `terraform init`.

## Local tests cannot see the edge

A deployed `workers.dev` site has security checks at the edge that `wrangler dev` does not have. The first deployed import (2026-11-06, `wp-import-test`, Workers Paid) stopped at `dbmove.py import`, part 0, with `HTTP 403 error code: 1010`: the edge refused Python urllib's default User-Agent (`Python-urllib/3.x`). Every local test had passed. Nothing reached the object. Now `dbmove.py` sends `User-Agent: wp-on-cf-import/1` (test: `tests/test_user_agent.py`), and so do the `curl` calls of `import.sh` to the site. So a deployed run is part of the gate for this tool, not an extra.

## Fixed on the way

- `dbmove.py import` stopped at part 1 for every dump of more than one part (1.5 MB): part 0 made the tables, and `/_dbimport` refused the next part because tables existed. The second and later parts now send `append=1`.
- `/_dbimport` did not purge the page cache, so logged-out pages showed the old site until the cache time ran out. The import now asks the Worker to purge (`x-php-purge`).

## Measured

2026-11-06, `wrangler dev --env dosql-local` (local, no plan), Wrangler 4.107.0 on macOS. Source: a mysqldump 8.4 (no `--single-transaction`) of the test site of variant `a2` on PlanetScale: WordPress 7.1.4, WooCommerce with test orders and products, and the tables of the 18 plugins of the plugin suite (98 tables, 8583 rows in the dump). No customer data. Command: `URL=http://localhost:8831 SPIKE_TOKEN=local DUMP=wp-a2-dump.sql ./deploy/import.sh`. Result: 3 parts imported, every table matched (10067 rows with the driver's tables), `GET /` 200 with the site title of the source. A test on a deployed site is next; it is not **measured** on a plan yet.

Slice 2, 2026-11-06, same local Worker: `build.sh` with `IMPORT_CONTENT` from the `wp-content` of WordPress 7.1.4 (a macOS `tar` archive: 504 `._` entries skipped) built Akismet and `hello.php` into `site.zip` and `public/`. `import.sh` with `CONTENT` and `SKIP_MEDIA=1` imported the a2 dump as before (every table matched, `GET /` 200). The R2 upload (`media.sh` with the Terraform key) needs a deployed site with `MEDIA=1`: not run yet.

`c1`, 2026-11-06, local (no Docker on this computer, so no container): `tests/run.sh` runs `seed.sh` against the stand-in. It checks a good seed, a wrong SHA-256, a missing object, a restored database (it wins), and no `SEED_SHA256`. Then the `c1` build's own WordPress tree (`research/c1-woo-container/build.sh`, WooCommerce in it) ran under `php -S` with `router.php` on the a2 seed (made by `import.sh` steps 1 to 3). `/`, `/?p=1`, `wp-login.php` and the shop page were HTTP 200, with no PHP errors. The real container, Litestream and the deploy are not run yet.

Variant `a`, 2026-11-06, local (no MySQL on this computer): `mysql-prepare.py` on the a2 dump, for MySQL and for MariaDB, made 228 statements with 8583 rows. The address changed in 26 values, as `search-replace.py` does on SQLite. `checkStatement` of the endpoint allowed all 228. Eight `CREATE TABLE` statements of Wordfence were refused before the hex `DEFAULT` rewrite. The import into MySQL is not run yet.

`c1` with `CONTENT`, 2026-11-06, local: a dump whose only active plugin is `my-shop` (in no build) and an archive with `wp-content/plugins/my-shop`. With `CONTENT`, the seed dry run passed and printed `IMPORT_PLUGINS=my-shop`. Without it (the red control), it stopped: `NOT IN THE BUILD: plugin my-shop/my-shop.php`, exit 1. `research/c1-woo-container/build.sh` with `IMPORT_CONTENT` and `IMPORT_PLUGINS=my-shop` put `my-shop` in the tree; the default build did not have it. A mutation that removed the build-or-archive rule made the run with `CONTENT` stop.

**Deployed, 2026-11-06** (`docs/results.md`): `wp-import-c1`, a fresh c1 site, from `e7241ff`, run by the lead. The source was the a2 dump with `my-shop` active, plus an archive with `my-shop` and one upload.

| Step | Result |
| --- | --- |
| Seed | 3874816 bytes at `import-20261106t064157z.seed.sqlite` |
| Uploads | 1 sent; the check run 0 sent; the import key deleted |
| Deploy | with the printed line: exit 0, first answer 200 after 15 s |
| `VERIFY=1` | every table matches (10067 rows in 107 tables), `GET /` 200 |
| Upload through the site | `x.jpg` 200, 4 bytes, from R2 |
| Plugin | `my-shop.php` is in the container (200; a missing path gives 301). That it is active is shown only by the seed rows, not by `plugins.php`: there is no admin password for the a2 users. |

The first deploy of `wp-import-c1` failed at the Docker build (`read-only file system`) when the laptop disk filled. That is a result too.

## Measured on a deployed site

2026-11-06, `wp-import-test` (`VARIANT=b-dosql`, `MEDIA=1`, Workers Paid, `workers.dev`), from `plugin-parity` at `508d65d`, run by the lead. Command: `URL=... NAME=wp-import-test DUMP=wp-a2-dump.sql CONTENT=wp-content.tar.gz ./deploy/import.sh`. Source: the a2 dump above and a macOS `tar` of WordPress 7.1.4's `wp-content` with one upload.

| Step | Result |
| --- | --- |
| Dump to SQLite | 228 statements, 8583 rows in 98 tables |
| Site address | 26 values changed |
| Archive | 445 files, 504 macOS entries skipped |
| Import | 3 parts (2637, 3799, 3937 statements), 10373 statements |
| Rows | export 10067 rows: every table matches |
| Uploads | 1 sent, 0 failed; the check run: 0 sent, 1 already there |
| Media key | deleted after the step; the account token list has no import key |
| Site | `GET /` 200 with the source site's title; the upload through the site, from R2: 200 `image/jpeg`, 4 bytes |

The first deployed run stopped at the import with error 1010 (see "Local tests cannot see the edge"). This run is after that fix (#72). R2's S3 endpoint accepted `curl`'s default User-Agent.

## Tests

`deploy/import/tests/run.sh` runs offline (CI step "Import tests"); `KEEP=1` keeps its work files. The dump fixtures are hand-written in the shape of mysqldump 8.0 output; they are not a real site. The archive fixtures are made by the test. The upload loop runs against `tests/fake-s3.py`, a stand-in that accepts any `AWS4-HMAC-SHA256` request: it tests the keys, the content types and the resume, not R2 or the signature.

`deploy/import/tests/dosql-export-test.py` tests `dosql-to-mysqldump.py` (CI step "Import count and volume tests"). A stub serves `/_mysqlexport` from a real SQLite store; the converter's dump goes through the real `mysql-prepare.py`, and every value must come back equal (hostile table plus a seeded fuzz). A missed row, a write during the copy, a column that drifts and a table the target lacks must each exit non-zero naming the table. `DOSQL_TOOL=<copy>` runs the test against a mutated copy of the tool.

## Move a b-dosql site's rows (skyphusion-labs/pagefeather#1750)

`deploy/import/dosql-to-mysqldump.py` reads a b-dosql site over `/_mysqlexport` and writes a mysqldump file that `import.sh` with `A_LOAD_VIA=mysql` accepts. It is the first of the four pieces of the Free to Azure move; it does not hold the cron, load, or move media.

    umask 077
    mysqldump --no-data --skip-comments --no-tablespaces -h HOST -u USER -p DB > native.sql   # the TARGET's native DDL
    SPIKE_TOKEN=... dosql-to-mysqldump.py --url https://SOURCE --ddl native.sql --out dump.sql   # or --token-file F

- **Complete or nothing.** Per table the rows paged must equal the count before and after the copy, and the last rowid must reach MAX(rowid) (the check `runtime/mysql-export.mjs` leaves to the caller; reads can miss rows, #519). Otherwise it exits non-zero naming the table and writes no file.
- **Tables.** Under `--prefix` (default `wp_`); the driver's `_wp_sqlite_*`, other prefixes and `<prefix>skyph_cache_versions` never move. `--tables` and `--exclude` override. A source table the target's DDL lacks is an error naming it.
- **The token** comes from `--token-file` or `SPIKE_TOKEN`, never argv, and is never printed. Only `https://` is accepted, a redirect is an error and is not followed, and a `--token-file` must be a regular file of yours with mode 600. The dump holds password hashes and e-mail addresses: it is mode 600, work files are in a mode 700 directory under `$TMPDIR`, removed on exit, INT, TERM and HUP.
- **Values** are written by their JSON type (text is always a quoted string, so a title `NULL` or `0x41` stays text), columns are matched to the native DDL by name (a column on one side only is an error), and table and column names come from the native DDL only: a source table whose name is not `[A-Za-z0-9_]{1,64}` is listed under `not_moved` in the report and never written. An integer beyond 2^53 stops the run (the export already rounded it). Content equality is not proven, only counts (see #2374 for the digest follow-up).
- **Limits.** Literals use mysqldump's backslash escapes: a server in `NO_BACKSLASH_ESCAPES` mode would read them wrongly (the load path sets its own `sql_mode`; the Hyperdrive path is not measured here). Values were also loaded into a local MySQL 8.4 and compared byte for byte (239 post rows and 235 option values hex-compared, 0 differed, 2026-12-12; ad hoc, not in CI). The hold, the load and the read-back are not done by this tool.
