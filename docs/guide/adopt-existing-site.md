# Adopt an existing WordPress site on Azure MySQL

This page takes a WordPress site from a LAMP host (Linux, Apache or nginx, PHP and MySQL) to an approach A site on Azure Database for MySQL. You copy the database and the uploads. You build the site's theme and plugins into the new site. You check the copy. The old site is only read, so it stays as it is.

**Run once end to end on a live account (2026-12-15).** A store of 2,609 products and 900 orders with Classic Editor moved to Workers Paid and Azure Database for MySQL, and every count read back equal ([the live run](#the-live-run-2026-12-15)). The old host in that run was a local stand-in on the operator's Mac, so the `scp` and SSH forms of step 2 were not run. The run found two faults in the tools, both fixed in [#2595](https://github.com/skyphusion-labs/pagefeather/pull/2595): this page needs a build that has that fix. Read [Limits](#limits) before you start. Do not use this on a site you cannot rebuild. Keep the old site until you have checked the new one.

## Who this is for

- You run WordPress, with or without WooCommerce, on a normal host. You can run `mysqldump` there and make a `tar` of `wp-content`.
- You want the recommended host for a store: approach A, with your own Azure Database for MySQL ([Start here: MySQL](start-here-mysql.md)). Pagefeather is pre-alpha: test with it, and do not run a real shop on it yet.
- Your site is one WordPress, not a network (multisite), and its address has no path (not `example.com/blog`).

A blog that already runs on Workers has its own guide: [Move a blog to Azure MySQL](move-to-azure.md) ([#1750](https://github.com/skyphusion-labs/pagefeather/issues/1750)). To learn how this stack maps onto a LAMP host, read [From a LAMP host](from-lamp.md).

## What moves and what does not

**Moves:**

- Every table with the site's table prefix. The prefix changes to `wp_`. That is posts, pages, WooCommerce products and orders, comments, options, users (with their password hashes) and the tables of your plugins.
- The uploads (`wp-content/uploads`), into the new site's R2 bucket. The URLs of the uploads do not change.
- The address. Every link in the content that names the old address changes to the new address, also inside serialized values. It does not change in the `guid` column, which WordPress uses as a name.
- The names of the active theme and plugins. The build puts their code in the new site ([step 3](#3-prepare-and-read-the-deploy-line)).
- Pending WooCommerce e-mails are marked canceled, so the new site does not send the old site's mail late or twice. `IMPORT_KEEP_PENDING_EMAILS=1` keeps them pending.

**Does not move:**

- Tables without the site's prefix, and triggers, routines and events. The load lists them.
- The drop-in files of `wp-content` (`db.php`, `object-cache.php`, `advanced-cache.php`), and the `mu-plugins` folder. The build has its own drop-ins. You name an mu-plugin on purpose ([the import README](../../deploy/import/README.md#the-sites-own-mu-plugins)).
- Sessions. The new site has a new salt, so every visitor and admin is logged out.
- Upload files that end in `.php`, `.phtml` or `.phar`, files whose name starts with a dot, and keys longer than 1,024 bytes. The load counts them apart.
- Your domain, your DNS and your mail setup.

## Read these limits first

The rest are in [Limits](#limits).

- **The load replaces the whole database of the new site.** It drops the site's tables first. A load that stops part way leaves the database empty or partial. Run it again. This is why you load into a new site and never into a live one.
- **Only InnoDB tables load.** A table with `ENGINE=MyISAM`, or any engine other than InnoDB, is refused on both import paths: the `mysql` client path that this page uses, and the Worker route `/_sqlimport`. Old plugin tables are often MyISAM. [Step 1](#1-check-the-old-site) shows how to find them. Nothing is changed when the import refuses.
- **Uploads are copied as they are.** The import does not look inside a file. It stores a name that ends in `.svg`, `.html`, `.htm`, `.xhtml`, `.xml` or `.js` with the content type `application/octet-stream`, and the site sends `x-content-type-options: nosniff`, so a browser does not run it as a page. The bytes are still copied, and they are served from your site's own address. A hacked source site can have HTML or SVG with a script in `uploads`. If you do not trust the source, scan `wp-content` before you copy it.
- **The plugins and the theme are the old site's PHP, and they run in the new site.** Their names come from the database. Their files come from your archive. A plugin that was changed on the old host is changed on the new one. Review what you carry over, or pin the release from WordPress.org instead ([step 3](#3-prepare-and-read-the-deploy-line)).
- **There is no size limit on the archive.** The tools refuse a path outside the archive, a link and a device file. They do not cap the total size, so a very large archive fills the disk of the machine that runs the import. Check the free space first. The work folder was 107 MB for a 32 MB archive and a 7 MB dump (measured in the rehearsal). The import also reads the dump through PHP, which needs memory (`IMPORT_PHP_MEM`, default 2048M).
- **The work files hold password hashes and e-mail addresses.** So do the dump, the archive and a transfer bundle. Keep them in a folder only you can read (mode 700). Delete them when you are done.
- **The old site's WordPress must not be newer than the build's.** The import stops before it changes anything when it is newer.

## What you need

- A Cloudflare account on **Workers Paid** ($5 a month). Approach A is refused on Free ([Start here: MySQL](start-here-mysql.md#3-what-are-my-limits)).
- An Azure Database for MySQL server, and a database and user for this one site ([Start here: MySQL](start-here-mysql.md#step-4-make-your-store), "A new Azure database for this step"). The server bills you, also when nobody visits the site ([cost](cost.md#the-mysql-option-the-database-server)).
- A computer with macOS or Linux (on Windows, use WSL), and a clone of this repository. Install git, Node.js 22 or later, Python 3.11 or later, `curl`, `tar`, `zip`, `unzip`, `lsof`, Terraform, the `mysql` client, and **`php` with the `pdo_sqlite` extension**. [Start here, step 2](start-here.md#step-2-install-the-tools-in-your-terminal) installs most of these. It installs no PHP and no MySQL client. Check PHP with `php -m | grep -x pdo_sqlite`. It must print `pdo_sqlite`. Without it the import stops with exit 2.
- A Cloudflare API token with the permissions of [Start here: MySQL, step 1](start-here-mysql.md#step-1-set-up-cloudflare-in-your-browser). The uploads step makes short-lived R2 keys, so the token needs **Workers R2 Storage**, Edit. Set an end date on the token. Delete it when you are done.
- Free disk space: about four times the size of the archive, plus the dump (see the limit above).
- A way to open and close one Azure firewall rule for your computer. The server admits only Cloudflare's address ranges, so the load cannot reach it from your computer until you add a named rule ([reach the server from your machine](../../deploy/azure-mysql/README.md#reach-the-server-from-your-machine)). A new rule can take up to 5 minutes to work.
- On the old host: shell access, `mysqldump` (or WP-CLI), and `tar`. Or SSH access (see the note in [step 2](#2-export-the-database-and-the-files)).

Every secret comes from the environment or from a mode 600 file, never from the command line. A value you type with `export NAME=value` is not on the command line of a process, but the shell saves it in its history file. This page reads the token with a prompt instead.

## The steps

Use your own names in place of `my-store` (the new site) and `old.example.com` (the old address). Steps 1 and 2 run on the **old host**. Steps 3 to 8 run on **your computer**, from the top folder of your clone, in one shell, with `umask 077` set. A new shell loses the variables, so set them again.

```sh
umask 077
mkdir -p ~/pf-adopt && chmod 700 ~/pf-adopt     # the dump, the archive and the work files go here
```

### 1. Check the old site

These reads change nothing on the old site.

1. **The WordPress version.** The build of this repository pins one version. Read it in your clone, then read yours on the old host:

   ```sh
   sed -n 's/^WP_VERSION=//p' runtime/build.sh      # in your clone
   wp core version                                  # on the old host
   wp option get db_version
   ```

   Your version must be the same or older. If it is newer, the import stops with exit 1 and names both numbers, before it changes anything. A newer source logged in and served pages, but every admin page redirected to `wp-admin/upgrade.php` (measured by a stranger run, [import README](../../deploy/import/README.md#rules-and-limits)). Do not edit the version number to get past the check.
2. **The theme and the plugins.** Write down the active ones:

   ```sh
   wp theme list --status=active
   wp plugin list --status=active
   ```

   [Step 3](#3-prepare-and-read-the-deploy-line) turns this list into the build.
3. **The table engines.** Only InnoDB loads. List every table that is not InnoDB:

   ```sh
   mysql -e "SELECT TABLE_NAME, ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND ENGINE <> 'InnoDB'" DATABASE
   ```

   An empty answer is fine. If it lists a table, the import refuses it (see [If something fails](#if-something-fails)). Convert the table in a copy of the database, not in the live one: restore the dump into a scratch database, run `ALTER TABLE <name> ENGINE=InnoDB` there, and dump the scratch database in step 2. Check that the plugin that owns the table works on InnoDB. The scratch database holds a full copy of your users, so drop it as soon as step 2 is done (see "Clean up").
4. **One site, no subdirectory.** `wp option get home` and `wp option get siteurl` must be the same address with no path. `wp core is-installed --network` must exit 1 (not a multisite network).
5. **The counts to compare at the end.** Run the queries of [step 6](#6-read-the-counts-back) on the old database and write down the answers.

### 2. Export the database and the files

**Stop writes on the old site first** (a maintenance page, or a read-only window), and pause its WP-Cron. A write after the dump is not in the copy. A WooCommerce order that arrives during the copy is lost.

0. **A private folder on the old host.** The dump and the archive hold every password hash, e-mail address and order. Make them readable by you only, in a folder outside the web root (your home folder is fine, a folder under `public_html` is not):

   ```sh
   umask 077
   mkdir -m 700 ~/pf-export
   ```

   Check later with `ls -ld ~/pf-export` (`drwx------`) and `ls -l ~/pf-export` (`-rw-------`). If the old host gives you SSH access and you do not want any file on it, use the `SSH=` source of the import instead. It writes nothing on the old host ([import README](../../deploy/import/README.md)).
1. **The dump.** `--hex-blob` is required: without it the import stops at the first `_binary` value. The other flags are the ones that `deploy/import/remote-export.sh` uses.

   ```sh
   mysqldump --defaults-extra-file="$HOME/.old-site.cnf" --hex-blob --single-transaction --skip-lock-tables --no-tablespaces DATABASE > ~/pf-export/site.sql
   ```

   `~/.old-site.cnf` is a mode 600 file with a `[client]` section (`user`, `password`, `host`), so the password is not on the command line. `wp db export ~/pf-export/site.sql --hex-blob` also works when WP-CLI is installed.
2. **The files.**

   ```sh
   tar czf ~/pf-export/wp-content.tar.gz -C /path/to/wordpress --exclude=wp-content/cache --exclude=wp-content/upgrade wp-content
   ```

   Add the folders of your backup plugins to the excludes. The archive may have `wp-content/` at its top, or the content of `wp-content` itself. On macOS, `tar` adds `._` files. The import skips them.
3. **Scan the archive** if you do not trust the source (see the limit on uploads above).
4. **Copy both files to your computer, then delete them on the old host.** Run this on your computer (`umask 077` is set, the folder `~/pf-adopt` is mode 700):

   ```sh
   scp -p 'USER@OLD-HOST:pf-export/site.sql' 'USER@OLD-HOST:pf-export/wp-content.tar.gz' ~/pf-adopt/
   ```

   Compare the size and the SHA-256 on both sides (`shasum -a 256` on macOS, `sha256sum` on Linux). They must be equal. Then, on the old host, delete the files by their exact names and read back that the folder is empty:

   ```sh
   rm ~/pf-export/site.sql ~/pf-export/wp-content.tar.gz && rmdir ~/pf-export && ls -ld ~/pf-export
   ```

   The last command must say `No such file or directory`. Do not use a browser download from the web root, and do not email the files. If you must dump again, make the folder again.

**Read the old host over SSH instead.** `SSH=user@old-host SSH_WP=/var/www/html`, in place of `DUMP` and `CONTENT` on the import command, makes the import run `deploy/import/remote-export.sh` on the old host over `ssh`. It only reads. The old host needs bash, and WP-CLI or `php` and `mysqldump` ([import README](../../deploy/import/README.md#read-the-source-over-ssh)). It was tested only against a fake `ssh`, not a real server. This page uses files, because you can look at them.

**One file instead of two.** The transfer archive puts the dump and the files in one archive with a manifest:

```sh
python3 deploy/import/transfer-bundle.py pack --dump ~/pf-adopt/site.sql --content ~/pf-adopt/wp-content.tar.gz --out ~/pf-adopt/site-transfer.tar.gz
```

Then give `BUNDLE=~/pf-adopt/site-transfer.tar.gz` to the import in place of `DUMP` and `CONTENT`. The import checks the size and SHA-256 of each part before it reads it. `--out` must not exist. With `BUNDLE` and `VARIANT=a`, `A_LOAD_VIA` is `mysql` by default. The bundle has no size cap either, and it holds the password hashes ([import README](../../deploy/import/README.md#import-a-transfer-archive)).

### 3. Prepare and read the deploy line

Build the engine in your clone, as the deploy does. The import compares the old site's WordPress version and plugins with this build.

```sh
(cd runtime && npm ci && ./prepare.sh && ./build.sh)
```

Run a **dry run**. It reads the dump and the archive, changes nothing, and prints the `deploy.sh` line that builds the old site's theme and plugins into the new site. It needs no database login. `WORK` is a folder of yours that the dry run makes (it must not exist or must be empty). Keep it: the extracted archive in it is what the deploy copies the plugins from.

```sh
VARIANT=a URL=https://my-store.<your-workers.dev-name>.workers.dev SPIKE_TOKEN=x \
  DUMP=~/pf-adopt/site.sql CONTENT=~/pf-adopt/wp-content.tar.gz DRY_RUN=1 WORK=~/pf-adopt/work ./deploy/import.sh
```

The dry run reads the dump through PHP. It took about 2 minutes for a 7 MB dump in the rehearsal. In the live run it took 11 minutes 31 seconds for an 8.4 MB dump on a busy Mac (load average over 100 on 6 cores; 1 minute 11 seconds of CPU), and 71 seconds for the same dump in step 5 when the Mac was idle.

**On a first run the dry run exits 1. That is expected.** (If the build already has the theme and every active plugin, the dry run goes on past this check and asks the new site for its routes. There is no new site yet, so it stops with `a: /_sqlimport?info=1 failed` and exit 1. That stop is not a fault of your dump. The deploy line is printed before it.) The theme and the plugins are not in the build yet. It prints `NOT IN THE BUILD (the site will not look or work the same): ...` and stops. The line before it starts with `to build the site's theme and plugins in, deploy with:`. Copy that line. It has `IMPORT_CONTENT=...`, `IMPORT_THEMES=...` and `IMPORT_PLUGINS=...`, and ends with `./deploy/deploy.sh`.

Before it, the dry run prints what it read: the table prefix, the number of statements and rows, the address, the theme and the active plugins. Compare them with step 1.

The line names every active plugin, WooCommerce too. The build already has a pinned WooCommerce (`WOO_VERSION` in `runtime/build.sh`). The copy from your archive replaces it, so the site runs the version that matches its database. A different WooCommerce version across the move is not measured.

**Pin the plugins and themes.** Every site is code-locked: `wp-config.php` sets `DISALLOW_FILE_MODS` and `DISALLOW_FILE_EDIT`, and nobody can install a plugin from wp-admin ([#458](https://github.com/skyphusion-labs/pagefeather/issues/458), [plugins and themes](plugins-and-themes.md)). So each active plugin and theme must be in the build. For each one, choose:

| Way | Use it for | You trust |
| --- | --- | --- |
| Keep it in `IMPORT_PLUGINS` and `IMPORT_THEMES` (the printed line). The build copies it from your archive. | A paid plugin, your own plugin, a child theme, or a version you must keep. | The files of the old host, as they are. |
| Take it out of the printed line. Put its slug in `PLUGINS=` or `THEMES=`, and add a pin line (slug, version, SHA-256) to your pin list ([add a pin](plugins-and-themes.md#add-a-pin)). | A plugin or theme that WordPress.org publishes. | The release you pinned, checked by its hash. |

A child theme needs its parent in the same build. Keep the work folder `~/pf-adopt/work`: the `IMPORT_CONTENT` path must exist, now and for every later deploy of this site. It holds your site's data. **Do not delete it and do not use it as `WORK` again.** The tools refuse a folder that has files in it (`site.sqlite exists; remove it first`, `content exists; remove it first`), and the message tells you to delete the very folder you must keep. Each dry run below has its own `WORK`.

The deploy records `PLUGINS` and `THEMES`. It does not record `IMPORT_CONTENT`, `IMPORT_THEMES` or `IMPORT_PLUGINS`. A later deploy of this site (an update) must carry the same `IMPORT_` words, and the folder must still exist, or the plugins that came from the old host leave the build. Keep a copy of the extracted `wp-content` and of the line.

### 4. Make the new site

Make the database and the user for this site on your Azure server. This is the **first window** of the firewall rule: add the named rule for your computer, run `site_db.py`, delete the rule and read back that it is gone. The deploy does not need the rule. Follow "A new Azure database for this step" in [Start here: MySQL](start-here-mysql.md#step-4-make-your-store). You end with `MYSQL_HOST`, `MYSQL_USER`, `MYSQL_PASSWORD` and `MYSQL_DATABASE` in your environment. The database is empty.

Then run the deploy command of Start here for Azure, with the printed line in front. Keep `WOO_ACTIVE=1` for a site with WooCommerce. `MEDIA=1` makes the R2 bucket for the uploads. Leave it out only if the old site has no uploads.

```sh
stty -echo; printf 'Cloudflare API token: '; read -r CLOUDFLARE_API_TOKEN; stty echo; echo; export CLOUDFLARE_API_TOKEN
export ACCOUNT_ID=...          # not a secret
IMPORT_CONTENT=... IMPORT_THEMES=... IMPORT_PLUGINS=... \
  VARIANT=a MYSQL=external PLACEMENT=azure:<region> \
  WOO_ACTIVE=1 MEDIA=1 BENCH=0 NAME=my-store ./deploy/deploy.sh
```

Do not go on until it ends with exit 0. If you ran `onboard azure` before, delete its Hyperdrive configuration first, as [Start here: MySQL](start-here-mysql.md#step-4-make-your-store) says. The deploy installs a new WordPress into the empty database. The load in step 5 replaces it.

**The address.** The load writes the origin of `URL` into the database. Choose it now. By default it is the `workers.dev` address that the deploy printed. To use your own host name, give the deploy `CUSTOM_DOMAIN=<host>` and use a name that your visitors do not use yet (for example `new.example.com`), because the old site still answers on the real name. Moving the database from one address to another after the load is a separate change (`ORIGIN_MOVE`, see [the deploy reference](../../deploy/README.md)). It is not covered here.

### 5. Load the database and the uploads

1. **Dry run against the new site.** It reads the new site's own routes (the server version and packet size) and the dump. It must exit 0 and print `theme and active plugins: all in the build`. A table that is not InnoDB stops it here, and nothing is changed. `NAME` makes the import read the site's token from its Terraform workspace in this clone (or set `SPIKE_TOKEN`). `MYSQL_*` is the login of step 4.

   ```sh
   VARIANT=a A_LOAD_VIA=mysql URL=https://my-store.<your-workers.dev-name>.workers.dev NAME=my-store \
     DUMP=~/pf-adopt/site.sql CONTENT=~/pf-adopt/wp-content.tar.gz DRY_RUN=1 WORK=~/pf-adopt/work-check ./deploy/import.sh
   ```

   This dry run uses its own folder `work-check`. It does not touch the Azure server, so the firewall rule stays closed. When you have read the output, delete `work-check` by its exact path (`rm -r ~/pf-adopt/work-check`). Keep `work`.

   Read the last lines. They show the server version, the dump's prefix and the site's (`wp_`), the number of statements and rows, how many values got the new address, the pending e-mails, and every table it will not import.
2. **Load.** This is the **second window** of the firewall rule. Add the named rule for your computer now (a new rule can take up to 5 minutes, [reach the server from your machine](../../deploy/azure-mysql/README.md)). `MYSQL_*` and the Cloudflare variables must be set. The import makes and removes its own work folder, so leave `DRY_RUN` and `WORK` out.

   ```sh
   VARIANT=a A_LOAD_VIA=mysql URL=https://my-store.<your-workers.dev-name>.workers.dev NAME=my-store \
     DUMP=~/pf-adopt/site.sql CONTENT=~/pf-adopt/wp-content.tar.gz ./deploy/import.sh
   ```

   The import writes the login to a mode 600 option file and removes `MYSQL_PASSWORD` from its own environment, so no child process holds it. It does these things in this order:

   1. It proves the connection with `SELECT 1`.
   2. It runs every `CREATE TABLE` under a scratch name and drops it again (`a: DDL dry run: 52 CREATE TABLE statements ...`).
   3. It **holds the new site's cron** and reads the hold back (`cron hold: the site's cron is held until ... (read back)`). If a cron run started just before the hold, it waits for that run to end (`cron hold: a cron leg that started before the hold is still running; waiting for it to end`). Without the hold, the new site's own WooCommerce cron writes rows into the tables while they load, and step 5 stops with `ROWS DIFFER` ([#2594](https://github.com/skyphusion-labs/pagefeather/issues/2594), seen twice in the live run).
   4. It removes the site's cache-version tables and reads that back.
   5. It **drops the site's tables and loads the dump with the `mysql` client** (`a: loading 136 statements ...`).
   6. It compares the row count of every table with the dump (`rows: every table matches (93768 rows in 52 tables)`), then ends the cron hold (`cron hold: ended and read back (held false)`).
   7. It installs a fresh cache-version schema and reads it back.
   8. It sends the uploads to R2 twice. The second run must send 0 (`media: 0 sent, 152 already there, 0 failed`).
   9. It asks for the home page (`GET / -> 200, title: ...`).

   The numbers are from the live run. Yours differ. The load took 2 minutes 9 seconds for the 8.4 MB dump and 152 files. The upload step needs `CLOUDFLARE_API_TOKEN` and `ACCOUNT_ID`.

   If the load stops before step 5, nothing of the site changed. A stop after the hold keeps the site's cron held for 1 hour, so the cron does not run on a partial database. The next load sets the hold again.

If the load stops after step 4 began, the database is empty or partial, and the message says so. Fix the cause and run the same command again.

### 6. Read the counts back

The load compared the new database with the dump. This step compares the new database with the old one. Run the same queries on both. On the new site the prefix is `wp_`. On the old database use its own prefix.

```sh
cat > ~/pf-adopt/counts.sql <<'SQL'
SELECT 'products_published', COUNT(*) FROM wp_posts WHERE post_type='product' AND post_status='publish';
SELECT 'orders', COUNT(*) FROM wp_posts WHERE post_type='shop_order';
SELECT 'orders_hpos', COUNT(*) FROM wp_wc_orders WHERE type='shop_order';
SELECT 'attachments', COUNT(*) FROM wp_posts WHERE post_type='attachment';
SELECT 'users', COUNT(*) FROM wp_users;
SQL
CA=${MYSQL_SSL_CA:-/etc/ssl/cert.pem}     # on Debian and Ubuntu: /etc/ssl/certs/ca-certificates.crt
MYSQL_PWD="$MYSQL_PASSWORD" mysql -h "$MYSQL_HOST" -u "$MYSQL_USER" --ssl-mode=VERIFY_IDENTITY --ssl-ca="$CA" --batch --skip-column-names "$MYSQL_DATABASE" < ~/pf-adopt/counts.sql
```

`VERIFY_IDENTITY` needs a CA file. Without `--ssl-ca` the client stops with `ERROR 2026: CA certificate is required` (measured). Use the same file as the import. `MYSQL_PWD` holds the password for this one command, so it is not in the arguments. The import removed `MYSQL_PASSWORD` from its own environment only, not from your shell. A store with HPOS (WooCommerce, Settings, Advanced, Features) keeps its orders in `wp_wc_orders`, not in `wp_posts`: `orders` then reads 0 on both databases and `orders_hpos` holds the count (the live run: 0 and 900). If a database has no `wp_wc_orders` table, the query stops with `ERROR 1146`: delete that line for both databases.

All the numbers must be equal on the two databases. If you also count the tables, the new database has 2 more: `wp_skyph_cache_versions` and `wp_skyph_page_version`, the site's own cache-version tables (step 5, item 7). In the live run: 52 tables in the dump, 54 in the new database, and no table of the dump missing. The number of attachments is not the number of files: WordPress keeps resized copies, and some files are not attachments. Read the files from the upload step instead. It printed `media: N files to check (skipped php=... dot=... long=...)`, and `N` plus the skipped files equals the files under `wp-content/uploads` on the old host.

**Delete the Azure firewall rule now,** when the count query has run. This ends the second window. Read back that the rule is gone. If a step fails and you stop, delete the rule before you stop.

### 7. Check the new site

The post-install check ([#1723](https://github.com/skyphusion-labs/pagefeather/issues/1723)) reads the home page, the shop and one product page as the operator (the `x-d1-failures` header must be 0). It reads each as a guest twice (the second read must be a cache `HIT`), and it reads the cache-version tables. It exits 0 when every check passes, 1 when one fails, and 2 on a wrong command.

```sh
SPIKE_TOKEN="$(cd deploy/terraform && terraform workspace select my-store >/dev/null && terraform output -raw spike_token)" \
  WOO_ACTIVE=1 deploy/doctor --check https://my-store.<your-workers.dev-name>.workers.dev
```

Then look at the site yourself:

1. Open the home page. It must show your title and your theme.
2. Log in at `/wp-login.php` with a user of the OLD site. The admin password that the deploy made does not work any more: the load replaced the users. Delete that password from your notes.
3. **Update the database if WordPress asks.** When the old site ran an older WordPress than the build, wp-admin opens `Database Update Required`. Click **Update WordPress Database**. The import does not run this step. In the live run the old site was at database version 61833 and the build at 64486 (WordPress 7.2): every wp-admin page went to `upgrade.php` until the update ran, and then it said `Update Complete`.
4. Open **Plugins**. Each plugin you wrote down in step 1 must be there. A plugin that is missing is a gap in the build, not a fault of the copy.
5. Open **Settings**, **General**. Both addresses must be the new address.
6. Open three images from the old uploads, and one product page.
7. E-mail is off until you set it up ([Start here, limits](start-here.md#3-what-are-my-limits)).

### 8. Switch over

This page does not move your domain. When the new site passes the checks, point your host name at it in a separate change ([Bring your own domain](byo-domain.md) and `CUSTOM_DOMAIN` in [the deploy reference](../../deploy/README.md)). Keep the old site, with writes stopped, until you are sure. A write that you allow on the old site after the dump is not on the new one.

## If something fails

The old site is only read. It stays whole until you delete it.

| What happened | State left | What to do |
| --- | --- | --- |
| The dry run says `NOT IN THE BUILD` | Nothing changed | Deploy with the printed line (step 4). `ALLOW_MISSING=1` skips the check and is not advised. |
| `mysql-prepare: statement N is refused (ENGINE MyISAM is not InnoDB); nothing was written` | Nothing changed | Convert the table in a copy of the old database (step 1, item 3), dump again, run again. |
| `version check:` says the old WordPress is newer | Nothing changed | The new site cannot take that database. |
| `php has no pdo_sqlite extension` (exit 2) | Nothing changed | Install PHP with `pdo_sqlite` ([what you need](#what-you-need)). |
| `the connection check failed` | Nothing changed | The login, the host, the TLS mode, the CA file or the firewall rule is wrong. Fix it. |
| `the DDL dry run failed` | Nothing changed | The server refused a `CREATE TABLE`. Fix the cause it names. |
| `the mysql client stopped` | The database is empty or partial, and its cache-version tables are removed | Run the same load command again. It replaces everything. |
| `CRON NOT HELD: /_hold answered ...` | Nothing changed | The site did not take the cron hold (a 5xx, a network fault, or a hold that did not read back). Fix the cause it names and run the load again. `HOLD_OPTIONAL=1` loads without the hold and is not advised. A build before [#2595](https://github.com/skyphusion-labs/pagefeather/pull/2595) answers 404: the import warns and goes on, and is likely to stop with `ROWS DIFFER`. Deploy again from a clone that has the fix. |
| `CRON LEG STILL RUNNING after 900 s` | Nothing changed; the cron stays held for 1 hour | Run the load again. |
| `ROWS DIFFER` after the load | The new site is loaded and wrong | Do not use it. Load again. If the table names are `actionscheduler_*` or `options`, the site's own cron or a request wrote rows during the load ([#2594](https://github.com/skyphusion-labs/pagefeather/issues/2594)). Check that the load printed `cron hold: ... held until`. |
| The upload step stops part way | The bucket is partly full | Run the load command again. A key that is there with the same size is not sent again. |
| The check fails | The site stays | Read the failing line. It names the page and the header. |
| Any stop while the firewall rule is open | The rule is still there | Delete the rule and read back that it is gone, then read the row for your error. Add the rule again when you run the load again. |

**Undo.** Nothing changes the old site, so there is nothing to undo there. To throw the new site away, follow [Remove a site](start-here-mysql.md#remove-a-site). `deploy/destroy.sh` does not delete your database. Delete it by hand, or it keeps billing.

**Clean up.** On **your computer**: delete `~/pf-adopt` and the work folders (they hold password hashes and e-mail addresses), each by its exact path. Delete the API token in Cloudflare. Check that the Azure firewall rule is gone. On the **old host**: check that `~/pf-export` is gone (step 2, item 4); delete `~/.old-site.cnf` (it holds the database password); and drop the scratch database of step 1, item 3 (`mysql -e 'DROP DATABASE SCRATCHNAME'`, then `SHOW DATABASES` must not list it). Keep your old host's own backups as you planned.

## Limits

- **One live run.** The path was run once end to end on Workers Paid and Azure ([the live run](#the-live-run-2026-12-15)). The old host was a stand-in on the operator's Mac, so the `scp` and SSH forms of step 2 and a real LAMP host's `mysqldump` were not run. One store, one plugin from an archive (Classic Editor), one theme.
- **The hold covers the site's cron, not its visitors.** During the load the new site still answers requests on its address. A request that boots WordPress can write rows (WooCommerce schedules a background job at the end of a request while one is pending), and the row check then stops the load with `ROWS DIFFER`. Load before anyone knows the new address. A cron run that starts in the few seconds between the import's two checks of the hold is not seen ([#2598](https://github.com/skyphusion-labs/pagefeather/issues/2598)); the row check catches it.
- **Counts, not rows.** The tools compare the number of rows in each table, and the files by size and SHA-256. They do not compare each row's content. The address rewrite is checked in the rehearsal only by reading values back.
- **A link where the host name is followed by a dot or a longer name is not rewritten.** In the rehearsal, the default Privacy Policy draft says `https://old.example.com.` at the end of a sentence. It kept the old address (1 post of 2,611 that had it). Search your content for the old host name after the load.
- **Password hashes.** Users move with their hashes. One carried admin login was tested on a new site ([#479, M3](https://github.com/skyphusion-labs/pagefeather/issues/479)). A general proof that every hash works without the old salt is not measured.
- **No write freeze.** Nothing on the old site stops writes for you. You stop them (step 2).
- **One database prefix becomes `wp_`.** A table without the prefix is not imported. A multisite network and a site in a subdirectory are refused.
- **Update the deploy line each time.** See the note on `IMPORT_` in step 3.
- **Azure each query costs about 15 ms,** and a post save makes about 100 queries ([start-paid limits](start-paid.md#at-a-glance)). The other limits of approach A are on the [limits page](limits.md).
- **The first deploy can take 11 minutes** ([Start here: MySQL](start-here-mysql.md#step-4-make-your-store)). In the live run it took 24 minutes 25 seconds on a heavily loaded Mac; a later deploy of the same site took about 4 minutes.

## How this page was tested

### The live run (2026-12-15)

[#1748](https://github.com/skyphusion-labs/pagefeather/issues/1748), on Cloudflare Workers Paid and the Azure server `adopt1215-mysql` (MySQL 8.0.46, East US). The steps were run as this page gives them. Times are UTC.

- **The old site.** The pinned sample store (WordPress 7.2, WooCommerce 11.2.1, theme Twenty Twenty-Five: 2,609 published products, 900 HPOS orders) plus Classic Editor 1.7.0 and 24 attachments (152 files), on a local MySQL 8.4 that stood in for the old host.
- **Steps 1 and 2.** The dump was 8.4 MB and the archive 37.8 MB. The SHA-256 of both was equal after the copy, and the old-host folder was deleted and read back.
- **Step 3.** The dry run exited 1 with `NOT IN THE BUILD (the site will not look or work the same): plugin classic-editor/classic-editor.php` and printed the deploy line.
- **Step 4.** The first window: one named firewall rule, `site_db.py create`, the rule deleted and read back (`get_after 404`). The deploy with the printed line exited 0 (12:23:13 to 12:47:38).
- **Step 5.** The dry run exited 0 with `theme and active plugins: all in the build` (71 seconds). The first load (12:49:25) stopped with `ROWS DIFFER` in `wp_actionscheduler_actions`, `_claims`, `_logs` and `wp_options`: the new site's cron wrote rows during the load, and approach A had no route to hold it ([#2594](https://github.com/skyphusion-labs/pagefeather/issues/2594)). After the first fix the second load (13:04:26) held the cron and still stopped, on one row (`wp_actionscheduler_actions` 3516 in the dump, 3517 in the database): a cron run that started seconds before the hold wrote it. Workers analytics for that minute showed only the import's 7 requests and the cron alarm. After the second fix, the third load (13:14:31 to 13:16:40) exited 0: `cron hold: ... held until 2026-12-15T14:15:28Z (read back)`, `rows: every table matches (93768 rows in 52 tables)`, `cron hold: ended and read back (held false)`, `media: 152 sent`, then `media: 0 sent, 152 already there, 0 failed`, `GET / -> 200`. Each load had its own firewall window, deleted and read back.
- **Step 6.** The same queries on both databases: published products 2609, `shop_order` posts 0, HPOS orders 900, attachments 24, users 1 on both. Tables 52 and 54 (the two cache-version tables).
- **Step 7.** `deploy/doctor --check` exited 0 (operator `x-d1-failures 0` and guest cache `HIT` on the home page, the shop and a product; the versions table complete). The old admin logged in with the old password. wp-admin asked for the database update (61833 to 64486), which ended with `Update Complete`. Plugins listed Classic Editor and WooCommerce as active. Settings, General showed the new address for both. Three images from the uploads answered 200 with the same SHA-256 as the archive, and a product page answered 200.
- **Fixes from the run.** [#2595](https://github.com/skyphusion-labs/pagefeather/pull/2595): approach A forwards `/_hold` to the cron object, the import holds the cron for the load, waits for a cron run in flight, and stops on a hold that fails for any reason other than an old build. This page: the hold in step 5, the database update in step 7, the table count in step 6, and the rows in [If something fails](#if-something-fails).
- **Not run live.** The `scp` and SSH forms of step 2, a real LAMP host, the transfer archive (`BUNDLE=`), a custom domain, and step 8.

### The rehearsal

Dated 2026-12-15, at main `018d0c8e`, on a Mac with no cloud account. This was before the live run.

- **The old site.** A real WordPress 7.2 with WooCommerce 11.2.1 and Classic Editor, installed with WP-CLI against a local MySQL 8.4 (`lamp_` prefix, strict `sql_mode`). A script added 2,609 published products, 900 orders and 60 attachments with 60 files. This is not the maintainer's sample store: that dump is in a private bucket ([#2173](https://github.com/skyphusion-labs/pagefeather/issues/2173)), and the Docker that wp-env needs was not running. The script made a store with the same product and order counts.
- **The steps.** Step 1 reads, the `mysqldump` of step 2 (6.9 MB) and the `tar` (32 MB), the dry run of step 3 (exit 1, `NOT IN THE BUILD`, the deploy line), the build of that line (`ENGINE=a runtime/build.sh` with the `IMPORT_*` words, the build step of `deploy.sh`), the dry run and the load of step 5, and the queries of step 6.
- **The new site.** A second local MySQL 8.4 with the `sql_mode` of an Azure server (`ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION`), a user with the per-site grants of `site_db.py`, and `REQUIRE SSL`.
- **Read back.** Products 2,609, orders 900, attachments 61, users 1, tables 48 on both databases. The load printed `rows: every table matches (106515 rows in 48 tables)`, and the upload step sent 68 files, then 0.
- **The transfer archive.** `transfer-bundle.py pack` made a 32.8 MB bundle (mode 600). The import with `BUNDLE=` loaded it into a second local database with the same read-back: 2,609 products, 900 orders, 61 attachments, 1 user, 48 tables. Both runs shared one stand-in S3 server, so the second run's uploads read "already there".
- **The MyISAM refusal.** With one table changed to `ENGINE=MyISAM`, the import stopped with `mysql-prepare: statement 14 is refused (ENGINE MyISAM is not InnoDB); nothing was written`, and the target database was unchanged. The Worker route's statement check refuses the same statement (`ENGINE MyISAM is not InnoDB`, `runtime/sql-import.js`).

- **The work folders (review fix, 2026-12-15).** Before the fix, step 3 and step 5, item 1 gave the same `WORK`. Run in a row on `deploy/import/tests/fixture.sql` and a small archive: the first run exit 1 (`NOT IN THE BUILD`, as the page says), the second run exit 2 with `site.sqlite exists; remove it first`. With a separate `WORK=.../work-check` for the second run, it got past that point and stopped at the same `NOT IN THE BUILD` check (exit 1), with no refusal. This used an archive that lacks a plugin, so the run did not reach the live routes.
- **The old-host folder (review fix).** Under `umask 077`: `mkdir -m 700` gave `drwx------`, the dump and the archive were `-rw-------`, a copy with `cp -p` kept the mode and the same SHA-256, and after the delete `ls -ld` said `No such file or directory`. The `scp` form was not run (no old host).

**What the rehearsal did not run.** The real site's routes: stand-ins answered `/_sqlimport?info=1`, `?counts=1`, the cache-version routes and the home page, with real counts from the local MySQL. R2: a stand-in S3 server took the uploads, with a key given in the environment. The Terraform state (`NAME`), the temporary R2 key, the Azure firewall rule, the Hyperdrive connection, the Azure certificate chain (the local server used `MYSQL_SSL_MODE=REQUIRED`), the deploy itself, `deploy/doctor --check`, and the SSH source.
