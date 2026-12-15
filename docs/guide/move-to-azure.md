# Move a Free blog to Azure MySQL

This page moves a blog from Workers Free to a new approach A site on Azure Database for MySQL. The Free blog stays as it is. You make a second site, copy the data into it, check the copy, and then you choose which site to use.

**Run once end to end, on Workers Paid.** On 2026-12-15 the whole path ran on a test account: a built-in-database blog to an approach A site on Azure, with posts, pages, a comment, users and uploads equal on both sides ([run record](#the-2026-12-15-run)). The old blog ran on Workers Paid in that run. A move from a blog on Workers Free is not measured. Read [Limits](#limits) before you start.

## Who this is for

- You run a try-it blog on Workers Free: a site made with the built-in database (`VARIANT=b-dosql` in [Start here](start-here.md), or `worker add --kind wp`).
- You want it on the recommended host: an approach A site with your own Azure Database for MySQL ([Start here (Workers Paid)](start-paid.md)).
- Your blog is small. The data is posts, pages, users, comments and uploads. No one has timed this on a real blog.

You do not need to move. A Free blog keeps working on Free. The move is optional.

## What moves and what does not

**Moves:**

- Every table with the prefix `wp_` that the new site also has. That is posts, pages, `wp_postmeta`, `wp_options`, terms, comments, links, `wp_users` and `wp_usermeta`. Users and password hashes are in the last two.
- The uploads in the media bucket: every key under `uploads/`.
- Every link in your content that names the old site address changes to the new address. It changes in text values and in serialized values. It does not change in the `guid` column.

**Does not move:**

- **Theme and plugin code.** The new site runs the theme and plugins of the release bundle. `worker add` has no `--plugins` or `--themes` flag. The database says which plugins are active, so a plugin that the new site does not have shows as active and does not run.
- **Sessions.** The new site has a new `WP_SALT`. Every visitor and every admin is logged out.
- **The old address.** The new site has a new `workers.dev` address. Moving a custom domain is not covered here.
- **The versions table** (`wp_skyph_cache_versions`). The load makes a new one.
- **Tables that do not start with `wp_`, and the driver tables** (`_wp_sqlite_*`).
- **Uploads that the tool does not send.** A name that ends in `.php`, `.phtml` or `.phar`, a name or folder that starts with a dot, a key longer than 1,024 bytes and a folder marker are counted apart, not copied.

**The new site's admin password stops working after the load.** The load replaces the whole database, so the users are the users of the old blog, and the file's password should no longer work. Log in with the old blog's users. Delete `my-site.admin.json` afterward.

## What you need

- A Cloudflare account on **Workers Paid** ($5 a month). Approach A is refused on Free. The old blog may stay on Free or Paid.
- An Azure Database for MySQL server ([deploy/azure-mysql](../../deploy/azure-mysql/README.md)) and its admin login, in a mode 600 file. Step 1 makes the site's database, its user and its Hyperdrive config. The server bills you apart from Cloudflare, also when nobody visits the site ([cost](cost.md#the-mysql-option-the-database-server)).
- The old blog's address, its media bucket name and its spike token (see [Before you start](#before-you-start)).
- A clone of this repository on macOS or Linux (on Windows, use WSL), with these installed: Node.js 22 or later, `python3`, `curl`, `git`, `php` with the `pdo_sqlite` extension, and the `mysql` and `mysqldump` clients. Check PHP with `php -m | grep -x pdo_sqlite`. The tools of [Start here, step 2](start-here.md#step-2-install-the-tools-in-your-terminal) cover most of this; they install no PHP and no MySQL client.
- The clone must have the build of the pagefeather engine (`runtime/build/`). `deploy/deploy.sh` makes it. If you have not run `deploy.sh` in this clone, run `runtime/build.sh` first. The import compares the old blog's WordPress version with this build.
- A Cloudflare API token on the account of the new site. The 2026-12-15 run used one token with these account permissions, and every step passed with it: **Workers Scripts** Write, **Workers KV Storage** Write, **Workers R2 Storage** Write (the media step makes short-lived R2 keys with it), **Hyperdrive** Write, **Account: SSL and Certificates** Write (`onboard azure`), and **Account Settings** Read. Set an end date on the token and delete it when you are done.
- Free disk space: about the size of your uploads, for the media step.
- A way to open and close one Azure firewall rule for your own computer. The Azure server admits only Cloudflare's address ranges, so the copy cannot reach it from your computer until you add a named rule. The pattern, with the trap that removes the rule, is in [Azure MySQL: admin access](../../deploy/azure-mysql/README.md#admin-access-no-standing-rule). A new rule can take up to 5 minutes to work.

Every secret comes from a file or the environment, never from the command line.

## Before you start

1. **Make a private folder for the work files.** They hold your users' e-mail addresses and password hashes.

   ```sh
   umask 077
   mkdir -p ~/pf-move
   ```

2. **Get the old blog's spike token into a file** (mode 600). If you made the blog with `deploy.sh`, it is a Terraform output of the clone that made it. Run this in that clone:

   ```sh
   ( cd deploy/terraform && terraform workspace select my-blog >/dev/null && terraform output -raw spike_token ) > ~/pf-move/old.token
   ```

   If you made the blog with `worker add --kind wp my-blog --token-file <file>`, that file is the token. Copy it to `~/pf-move/old.token` and keep mode 600.
3. **Find the old blog's media bucket.** A blog made with `deploy.sh` and `MEDIA=1` has the bucket `my-blog-media`. A blog made with `worker add --kind wp` has `pf-sa-my-blog-media`. A blog made without a media bucket has none to copy; where its uploads live is not measured.
4. **Write down the counts of the old blog.** In wp-admin, open **Posts**, **Pages**, **Media** and **Users**, and write down the number in each **All (n)** header. You compare them at the end.

## The steps

Use your own names in place of `my-blog` (old) and `my-site` (new). Run every command from the top folder of your clone, with `umask 077` set in the same shell.

### 1. Open the firewall rule and make the database

Open the named rule for your IP ([admin access](../../deploy/azure-mysql/README.md#admin-access-no-standing-rule)), and wait until it works. Every step that talks to the server from your computer needs it: this step, steps 4 and 7.

**Your address can change during the move.** If a step that worked before now times out, read your address again (step 1 of admin access). If it changed, make a second rule for the new address, with its own name. Delete every rule you made in step 9. In the 2026-12-15 run the address changed after 6 minutes, with WARP off.

Then make the site's database, its user and its Hyperdrive config with `onboard azure` ([onboarding](onboarding.md#step-2-set-up-the-hyperdrive-configuration)). It needs the server's admin login in the environment, from your mode 600 file, never typed on the command line:

```sh
export CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=...
export AZ_MYSQL_HOST=<server>.mysql.database.azure.com AZ_MYSQL_ADMIN_USER=... AZ_MYSQL_ADMIN_PASSWORD=...
node deploy/onboard/onboard.mjs azure --name my-site --placement azure:<region> --out ~/pf-move/onboard.env
```

It prints the Hyperdrive config id (`hyperdrive_id`), the database (`my-site` without the hyphens: `mysite`) and the user. It keeps no password of the site user.

### 2. Make the new site

```sh
npx pagefeather@<version> worker add --kind a my-site --hyperdrive <config-id> --placement azure:<region> --token-file ~/pf-move/new.token --admin-file ~/pf-move/new.admin.json
```

[Start here (Workers Paid)](start-paid.md#make-the-site) explains this command, the pinned version, the 2 minutes it takes and its exit codes. The new token file `new.token` is the new site's spike token.

Do not go on until the post-install check passes. In the 2026-12-15 run, version 0.5.0 exited 1 with one failed line, `/_ocversions: ... no versions table`, on a site that worked. If that is the only failed line, install the table and check again (from your clone):

```sh
printf 'header = "x-spike-token: %s"\n' "$(cat ~/pf-move/new.token)" | curl -q -s -K - -X POST 'https://my-site.<your-workers.dev-name>.workers.dev/_ocversions?op=install'
SPIKE_TOKEN="$(cat ~/pf-move/new.token)" deploy/doctor --check https://my-site.<your-workers.dev-name>.workers.dev
```

The check must print `site check: passed`.

### 3. Write the database login

The load connects to the new database with the `mysql` client. `onboard azure` kept no password for the site user, so use the server's admin login, limited to the site's database by `MYSQL_DATABASE`. It stays in your shell, as in step 1:

```sh
export MYSQL_HOST="$AZ_MYSQL_HOST" MYSQL_USER="$AZ_MYSQL_ADMIN_USER" MYSQL_PASSWORD="$AZ_MYSQL_ADMIN_PASSWORD" MYSQL_DATABASE=mysite
```

The other way is the site user: rotate its password ([rotation](../../deploy/azure-mysql/README.md#rotation-f4)), and put the new password in the site's Hyperdrive config before the load. That way was not run.

Optional: `MYSQL_PORT`, and `MYSQL_SSL_MODE` (default `VERIFY_IDENTITY`; it needs a CA bundle, and the loader finds the system one). The load writes the login to a mode 600 option file, removes your `MYSQL_PASSWORD` from its children and deletes the file when it ends ([import README](../../deploy/import/README.md#approach-a-on-wfp)).

### 4. Get the new site's own table layout

The new site's tables are made by its own install. The converter needs their `CREATE TABLE` text, because the old blog's layout differs.

The login goes in a client option file (mode 600), not on the command line, and the client checks the server certificate and name. On Linux, use `/etc/ssl/certs/ca-certificates.crt` in place of `/etc/ssl/cert.pem` (macOS):

```sh
printf '[client]\nhost=%s\nuser=%s\npassword=%s\nssl-mode=VERIFY_IDENTITY\nssl-ca=%s\n' "$MYSQL_HOST" "$MYSQL_USER" "$MYSQL_PASSWORD" /etc/ssl/cert.pem > ~/pf-move/my.cnf
mysqldump --defaults-file=$HOME/pf-move/my.cnf --no-data --skip-comments --no-tablespaces "$MYSQL_DATABASE" > ~/pf-move/native.sql
grep -c '^CREATE TABLE' ~/pf-move/native.sql
```

The count must be 13 or more (the WordPress tables and the versions table). The file can also hold the versions triggers; the converter reads only the `CREATE TABLE` statements.

### 5. Hold the old blog's cron

The hold stops the old blog's scheduled jobs from writing while you copy. It holds for 60 seconds to 2 hours (`ms` is milliseconds). It ends by itself.

```sh
printf 'header = "x-spike-token: %s"\n' "$(cat ~/pf-move/old.token)" | curl -q -s -K - -X POST 'https://my-blog.<your-workers.dev-name>.workers.dev/_hold?ms=3600000'
```

The answer must be `"held":true`. A `404` means the old blog was built before this route and cannot be moved without a redeploy ([Limits](#limits)).

**The hold does not block visitors or admins.** A comment, or a save in wp-admin, during the copy is a write. The converter notices a write that adds or removes a row, and stops (next step). It does not notice an edit of a row that already exists, such as a changed post. Do not edit the old blog until the copy is done.

### 6. Export the rows and convert them

```sh
python3 deploy/import/dosql-to-mysqldump.py --url https://my-blog.<your-workers.dev-name>.workers.dev --ddl ~/pf-move/native.sql --out ~/pf-move/dump.sql --token-file ~/pf-move/old.token
```

Run it from your clone. The tool reads the old blog table by table over `/_mysqlexport`, and writes a mysqldump file. It prints a JSON report with the rows of each table (`per_table`) and any table it did not move (`not_moved`).

**It writes the file only if the copy is complete.** For every table, the rows it read must equal the count before the copy and the count after it, and the last row id must reach the highest row id. If not, it exits non-zero, names the table and leaves no file. Run it again.

End the hold when it is done:

```sh
printf 'header = "x-spike-token: %s"\n' "$(cat ~/pf-move/old.token)" | curl -q -s -K - -X POST 'https://my-blog.<your-workers.dev-name>.workers.dev/_hold?off=1'
```

### 7. Load the database

**Run the dry run first.** It reads the dump and the new site, and it stops before it changes anything.

```sh
DRY_RUN=1 VARIANT=a A_LOAD_VIA=mysql URL=https://my-site.<your-workers.dev-name>.workers.dev SPIKE_TOKEN="$(cat ~/pf-move/new.token)" DUMP=~/pf-move/dump.sql ./deploy/import.sh
```

Read the output. It prints the server version, the table prefix, the number of statements and rows, and how many values got the new address. It must not say `NOT IN THE BUILD` and it must exit 0. If it does say that, see [Limits](#limits).

**Check the new site's WordPress version yourself.** The dry run compares the old blog with the build in your clone (`source db_version 61833, build's 64486 (WordPress 7.2): not newer`), not with the new site's Worker. Read the new site's number:

```sh
mysql --defaults-file=$HOME/pf-move/my.cnf -N -e "SELECT option_value FROM wp_options WHERE option_name='db_version'" "$MYSQL_DATABASE"
```

It must be equal to or higher than the `source db_version` of the dry run. If it is lower, the new site runs an older WordPress than the old blog: do not load. Make the new site with a release at least as new as the old blog. In the 2026-12-15 run, the first old blog was built from main (64486) and the new site, made with 0.5.0, had 61833. The dry run passed all the same. The run made the old blog again from the v0.5.0 tag (61833 on both sides). A `worker update` of the new site to a newer bundle was not run.

Then run the same line without `DRY_RUN=1`:

```sh
VARIANT=a A_LOAD_VIA=mysql URL=https://my-site.<your-workers.dev-name>.workers.dev SPIKE_TOKEN="$(cat ~/pf-move/new.token)" DUMP=~/pf-move/dump.sql ./deploy/import.sh
```

**The load replaces every `wp_` table of the new site.** It checks the connection first, then runs every `CREATE TABLE` under a scratch name (the server must accept them), removes the new site's versions tables, loads, compares the row counts, installs a fresh versions schema and reads it back, and requests the home page. If a step fails, it says so and exits non-zero ([import README](../../deploy/import/README.md#approach-a-on-wfp)).

The destination hold pauses its cron object. A live request can still queue WooCommerce batch processing while the site has pending batches. Keep traffic off the destination during the load and check the row counts. See [the MySQL import steps](../../deploy/import/README.md#approach-a-on-wfp) (#2598).

`SPIKE_TOKEN="$(cat ...)"` puts the token in the environment of that one command, not in its arguments.

### 8. Copy the uploads

Skip this step if the old blog has no media bucket.

```sh
deploy/import/media-move.sh my-blog-media pf-sa-my-site-media
```

The second name is the new site's bucket: `worker add` makes `pf-sa-<name>-media`. The old blog is only read. The tool makes two short-lived R2 keys, one for each bucket. The old one can read only `uploads/`. They cannot be revoked alone, so they expire (the old one in 900 seconds by default, the new one in 7200). It pulls every key to a private folder, pushes it, runs the push again (it must send 0), and compares the two buckets. It exits 0 only when all of this holds. If it stops part way, run the same command again; a key that is already there with the same size is not sent again.

Uploads are copied as they are, HTML and SVG files included.

### 9. Close the firewall rule

Remove every named Azure rule you made (one for each address, step 1), each by its exact name, and read back that none is left ([admin access](../../deploy/azure-mysql/README.md#admin-access-no-standing-rule)). A rule left open is a standing hole.

## Read it back

Do not call the move done until every line is true.

1. **Per-table counts.** The converter's report listed the rows of each table. The load printed `rows: every table matches (N rows in M tables)`. The load compares the new database with the dump. The converter compares the old blog with itself, before and after the copy. Together they say that the dump is whole, and that the new database equals the dump.
2. **By-type counts.** Per-table counts do not tell you how many posts, pages or users you have. In the new site's wp-admin, read **All (n)** under **Posts**, **Pages**, **Media** and **Users**, and compare them with the numbers you wrote down. You can also read the header `X-WP-Total` of `https://my-site.<your-workers.dev-name>.workers.dev/wp-json/wp/v2/posts?per_page=1` (and `/pages`). Read the old blog's numbers with care: a read on the built-in database can miss rows ([#519](https://github.com/skyphusion-labs/pagefeather/issues/519)). That is why the converter counts rows itself.
3. **Media.** `media-move.sh` exited 0. That means: the object count and the total bytes of the new bucket equal the pulled set, key by key; the second push sent 0; and each stored content type reads back. The Media screen can show fewer items than the bucket has objects, because the bucket can also hold the resized copies that WordPress makes. Open two or three images on the new site as well.
4. **Health.** The new site's home page answers 200 with your blog's title. Log in with an old user. Open **Settings**, **General** and check the two addresses. Check **Plugins**: a plugin that the new site does not have is a gap in your site, not a fault of the copy.
5. **Not read back.** The tools compare counts, not each row's content. The converter's values were compared byte for byte against a local MySQL 8.4 once (ad hoc, not in CI); that is not a check of your data.

## If something fails

The old blog is never written, except by the hold. It stays whole until you delete it.

| What happened | State left | What to do |
| --- | --- | --- |
| The converter exits non-zero (a table is short, or a write happened) | Nothing written anywhere. The hold may still be on. | End the hold (step 5, `?off=1`). Run the hold and the converter again. |
| You forgot to end the hold, or the shell died | The old blog's scheduled jobs wait. Visitors are not blocked. | It ends by itself at the time you set, at most 2 hours. Or end it now with `?off=1`. |
| `/_hold` or `/_mysqlexport` answers 404 | Nothing | The old blog was built before these routes. See [Limits](#limits). |
| The dry run or the load says the server refused a `CREATE TABLE` | Nothing changed | Fix the cause it names. Run again. |
| The load stops after it drops tables | The new site's database is empty or partial, and its versions schema is removed | Run the load again. It replaces everything, so it is safe to repeat. Or remove the new site (below). |
| The row counts differ after the load | The new site is loaded and wrong | Do not use it. Hold again, convert again, load again. The old blog is the source of truth. |
| `media-move.sh` stops part way | The new bucket is partly full | Run it again. |

**Undo.** Nothing replaced the old blog, so there is no cut-over to undo. The old address keeps serving. To throw the new site away, follow [Remove the site](start-paid.md#remove-the-site): `worker remove my-site` deletes the Worker and its KV namespace. Then delete by hand what it keeps: the media bucket (empty it first), the Hyperdrive config, and the database and its user (`python3 -I deploy/azure-mysql/site_db.py drop --database mysite --user <user>`, with the admin login in the environment and the firewall rule open). The 2026-12-15 run removed all of these this way and read each back gone.

**Clean up.** Delete `~/pf-move` (it holds password hashes and e-mail addresses), the token files, and the API token in Cloudflare. Check that the Azure firewall rule is gone.

## Limits

- **Run once, on Workers Paid, on a small blog.** One run on 2026-12-15 (below): 188 rows in 12 tables and 3 uploads. A blog on Workers Free, a big blog and the time a real blog takes are not measured. Do not use this on a blog you cannot rebuild. Keep the old blog.
- **An address followed by a full stop is not changed.** The replace changes the old address only where no letter, digit, `.`, `:` or `-` follows it (`deploy/import/search-replace.py`), so that `https://blog.example` does not match inside `https://blog.example.org`. In the 2026-12-15 run one value kept the old address: the draft Privacy Policy page says `Our website address is: https://<old>.workers.dev.` (the host is followed by a full stop). Search your content for the old address after the load.
- **A blog made with `worker add --kind wp`.** Version 0.5.0 of the package cannot make one: it needs a local bundle (`BDOSQL_BUNDLE_DIR`), and with one it stops at the upload (`binding OC_KV ... must have a namespace_id`; fixed on main by #2565, after 0.5.0). The 2026-12-15 run made its old blog with the CLI of a clone of main and a bundle built from the v0.5.0 tag.
- **Your plugins and theme do not move.** A new site made by `worker add` has the release bundle only. The import checks the plugins against the build in your clone, not against the new site's Worker. If your clone's build has a plugin that the Worker does not, the check passes and the plugin is still missing. Compare the active plugins of the old and the new site yourself. `ALLOW_MISSING=1` skips the check and is not advised.
- **No freeze.** There is no write freeze for a Free blog; the hold stops only the cron. A write that adds or removes a row during the copy makes the converter stop. An edit of an existing row is not detected, and the copy can then hold the old value. Do not edit the old blog during the copy. Counts cannot prove that no row was edited.
- **An old blog may lack the export route.** A site built before the route `/_mysqlexport` has no export. The fix is a redeploy with the same command that made it. That changes the old blog's code. Whether a redeploy keeps the data on Workers Free is not measured.
- **Memory on Free.** A page of 2,000 rows with very large posts may pass the 128 MiB memory limit of a Free Worker. Not measured. `--page` makes pages smaller.
- **A new address.** The old and the new sites have different addresses. Search engines and links point to the old one.
- **One account.** The media step expects both buckets in the account of your token. Two accounts are not covered here.
- **Password hashes.** Users move with their hashes. One carried admin login was tested on a new site ([#479, M3](https://github.com/skyphusion-labs/pagefeather/issues/479)). A general proof that a hash works without the old `WP_SALT` is not measured.
- **Newer source.** If the old blog's WordPress is newer than the build in your clone, the import stops before it changes anything.
- **A big dump needs memory.** The import reads the dump through PHP. `IMPORT_PHP_MEM` raises the limit ([import README](../../deploy/import/README.md)).
- **Azure.** Each query on the MySQL option costs about 15 ms, and a post save makes about 100 of them ([start-paid limits](start-paid.md#at-a-glance)). The other limits of approach A are on the [limits page](limits.md).

## The 2026-12-15 run

One run of every step above, on a test account on Workers Paid, with the Azure server `adopt1215-mysql` (MySQL 8.0.46, East US). Times are UTC. The full record is on [#1750](https://github.com/skyphusion-labs/pagefeather/issues/1750).

- Tools: a clone at main `018d0c8e` (the import, the converter, `media-move.sh`, `onboard.mjs`, `site_db.py`, the CLI for the old blog). New site: `npx pagefeather@0.5.0 worker add --kind a` (the release bundle, verified against its pin). Old blog: `worker add --kind wp` with a b-dosql bundle built from the tag v0.5.0 (`d0b44f8e`).
- 10:40 firewall rule; `onboard azure` made the database, the user and the Hyperdrive config (`VERIFY_IDENTITY`, the CA reused). 10:40 to 10:44 `worker add --kind a`: exit 1 on `/_ocversions` only; `POST /_ocversions?op=install`, then `deploy/doctor --check` passed. 10:46 the address changed; a second rule.
- 11:14 to 11:17 the old blog; 3 posts, 1 page, 1 comment and 3 uploads made through REST. 11:17 hold, converter (12 tables, 188 rows, the completeness check held), hold off. Dry run: `source db_version 61833, build's 64486`; new site 61833.
- 11:17:40 to 11:18:03 the load: `rows: every table matches (188 rows in 12 tables)`, both versions schemas installed and read back, `GET / -> 200, title: mv1215-old`.
- 11:18:07 to 11:18:13 `media-move.sh`: 3 sent, second run 0 sent, `media read-back: equal (3 objects, 1135 bytes)`.
- Read back as the admin, through REST (`X-WP-Total`), old and new: posts 4 and 4, pages 3 and 3, media 3 and 3, comments 2 and 2, users 1 and 1. The old blog's admin password logged in to the new site; the new site's own admin password was refused. All 3 uploads read over HTTP from both sites had equal SHA-256. `home` and `siteurl` named the new address.
- 11:19 to 11:22 removal: both Workers, their KV namespaces, both media buckets, the Hyperdrive config, the database and its user, both firewall rules and the API token, each read back gone.
