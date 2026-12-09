# Runbook: the live import proof

**This procedure has NOT yet been run end to end on current main. No path below has a live result since the layout move ([#1841](https://github.com/skyphusion-labs/pagefeather/issues/1841)).**

This runbook proves that import works on every path that offers it. It is the exit criterion that Conrad added to [#1861](https://github.com/skyphusion-labs/pagefeather/issues/1861) on 2026-12-09 ([the comment](https://github.com/skyphusion-labs/pagefeather/issues/1861#issuecomment-7556148039)). The newcomer guide points to import (`docs/guide/start-here.md:93`), so the announcement covers it.

How import works, its rules and its limits are in [deploy/import/README.md](../../deploy/import/README.md). This page only says how to prove each path on a live site.

## The paths

| Path | Command | Offline test of the live step | Last live result |
| --- | --- | --- | --- |
| Approach A (`a`) | `VARIANT=a ... deploy/import.sh` | none for the real MySQL load | local stand-in only, 2026-11-06 (`deploy/import/README.md:192`); not on a deployed `a` site |
| Approach A on PlanetScale (`a2`) | the same, with `HYPERDRIVE_PROVIDER=planetscale` | none | round trip on `wp-a2`, 2026-11-06, before the DDL mode of [#1795](https://github.com/skyphusion-labs/pagefeather/issues/1795) |
| `b-dosql` | `deploy/import.sh` | the script runs against `wrangler dev` | `wp-import-test`, 2026-11-06 (`deploy/import/README.md:293`) |
| `c1` | `VARIANT=c1 ... deploy/import.sh`, three phases | the seed step runs against a stand-in | `wp-import-c1`, 2026-11-06 (`deploy/import/README.md:280`) |
| WfP `site import <name>` | `deploy/wfp/site import <name>` | the caller-key R2 path has none (`deploy/wfp/README.md:268`) | none |
| `npx pagefeather` | **there is no import command** | not applicable | not applicable |

Every "last live result" is before the layout move, and the a, a2 and WfP paths have changed since. Treat all of them as unproven.

**`npx pagefeather` has no import command.** `deploy/provision/cli.mjs` knows `add`, `remove`, `list`, `update` and `hostname`, and nothing else (`deploy/provision/cli.mjs:121`). It refuses a command it does not know. The npm path points to this repository for import ([#1861 comment](https://github.com/skyphusion-labs/pagefeather/issues/1861#issuecomment-7556148039)); the docs must say so. To import into a site, use one of the other paths. There is nothing to run for npx here, so the proof for that path is a doc check: read the npm page text and confirm it names this repository for import.

## Rules for every run

- Use a throwaway site on a test account. Never the production account. Never the production site map `wp-wfp-sites` with id `6b50a17e` ([#2067](https://github.com/skyphusion-labs/pagefeather/issues/2067)). The paid test account has an id that starts with `32ce15b8`.
- **The import replaces the whole database of the target** (`deploy/import/README.md:43`). A run that stops part way on `a` can leave the site empty or partial (`deploy/import/README.md:171`). That is why you use a new site.
- The source is only read. Nothing in the script connects to it (`deploy/import.sh:4`).
- The work files hold the source's user e-mail addresses and password hashes. The work directory is mode 700. Remove it at the end, by its exact path.
- Do not put a real customer's data in the source. Use a stock WordPress that you made for this proof.
- A test deploy goes to a `workers.dev` address only ([AGENTS.md](../../AGENTS.md), "Safety").
- Do not put a secret in an issue, a log or a results row. Write a result, not a token.

## Make the source

You need one source site for all paths, so the paths compare like with like.

1. A stock WordPress with: some posts, some pages, at least two users (one an administrator), uploads (at least 10 images), a theme that is not the default, and at least two active plugins.
2. Make the dump with `--hex-blob` (`deploy/import/README.md:11`). Without it the import stops at the first `_binary` value (`deploy/import/README.md:242`):

   ```sh
   wp db export site.sql --hex-blob
   ```

   or

   ```sh
   mysqldump --single-transaction --hex-blob -u <user> -p <database> > site.sql
   ```

   For a PlanetScale target, make the dump with MySQL's `mysqldump` and WITHOUT `--single-transaction` (`deploy/import/README.md:41`).
3. Make the archive of `wp-content`:

   ```sh
   tar czf wp-content.tar.gz -C <path to wordpress> wp-content
   ```

4. Write down the facts of the source. These are the "expected" side of every compare below. Run them on the source server, with WP-CLI:

   ```sh
   wp post list --post_type=post --post_status=publish --format=count
   wp post list --post_type=page --post_status=publish --format=count
   wp user list --format=count
   wp theme list --status=active --field=name
   wp plugin list --status=active --field=name
   ```

   Without WP-CLI, run the same counts in SQL on the source database (replace `wp_` with your table prefix):

   ```sql
   SELECT post_type, post_status, COUNT(*) FROM wp_posts GROUP BY post_type, post_status;
   SELECT COUNT(*) FROM wp_users;
   ```

   Also write down one administrator user name and keep that password in a file with mode 600 (not in the shell history). Call the file `<password file>`.

## The environment

The same names as `deploy/deploy.sh`. Replace each `<angle>` value.

```sh
export CLOUDFLARE_API_TOKEN=<the test account deploy token>
export ACCOUNT_ID=<the full id of the test account>
export NAME=<site name>
export DUMP=<path>/site.sql
export CONTENT=<path>/wp-content.tar.gz
```

The token needs the groups in `deploy/wfp/README.md` ("The deploy token", line 66). The uploads step needs Workers R2 Storage Write and no API Tokens permission (`deploy/import/README.md:228`).

## Step 0: the dry run, for every path

The dry run reads the dump and the archive and prints the `deploy.sh` line that builds the site's theme and active plugins in. It writes nothing to the account (`deploy/import/README.md:23-25`).

```sh
URL=https://<name>.<your-subdomain>.workers.dev DUMP=$DUMP CONTENT=$CONTENT SPIKE_TOKEN=x DRY_RUN=1 ./deploy/import.sh
```

Check the output:

- A line `prefix ..., N statements, M rows in K tables`, then `home ...  siteurl ...`, then `theme ... (parent ...)` and `active plugins: ...`. They must match the facts of the source (`deploy/import.sh:161-164`).
- A line `to build the site's theme and plugins in, deploy with: IMPORT_CONTENT=... IMPORT_THEMES=... IMPORT_PLUGINS=... ./deploy/deploy.sh`. Use it as printed. It is also kept in `$WORK/import-line.txt` (`deploy/import.sh:271`).
- `pending emails: N would be canceled` (or `0`), when the source has WooCommerce actions (`deploy/import/README.md:124`).
- On a fresh clone the line `NOT IN THE BUILD ...` and exit 1 are normal. The build does not yet hold the source's theme and plugins. That is what the line is for (`deploy/import.sh:273-276`).
- The last line is `DRY_RUN: stopped before the import`, with exit 0, only when the theme and plugins are in the build.

On variant `a` the dry run goes on to read the target: `a_prepare` calls `/_sqlimport?info=1` on `URL` before the dry-run stop (`deploy/import.sh:289-292`). So for `a` and `a2`, a dry run needs a deployed site at `URL`, or it stops with `a: /_sqlimport?info=1 failed`. The `IMPORT_*` line is printed before that, so you can take it from the output.

Keep the `WORK` directory it prints (`work files: ...`). Set `WORK=<that path>` in the later runs of the same path only when the path says so (c1 does).

## The compare: do this after every path

Run all five checks for each path. Write each answer in the Results section.

Set these. `URL` is the address that the deploy or `site import` printed.

```sh
export URL=https://<host of the new site>
export WORK=<the work directory of the import run>
```

### 1. The import's own check (rows of every table)

The import prints its own comparison. On `b-dosql`, `a`, `a2`, WfP `b-dosql` and WfP `a` it is the per-table row count: what the import sent, against what the target holds (`deploy/import/count-check.py`). The line is:

```
rows: every table matches (<M> rows across <K> tables)
```

On a mismatch the script exits 1 and names each table (`deploy/import/count-check.py:28-31`). On `c1` the same comparison is the `VERIFY=1` run, which prints `rows: every table matches (...)` (`deploy/import/c1.sh:88`).

`count-check.py` counts rows per table. It is not the post, page and user count. The next check is.

### 2. Post, page and user counts

Three sources must agree: the source site (step "Make the source"), the SQLite copy that the import sent, and the live target.

The copy that was sent is `$WORK/site.sqlite`. Its tables use the prefix `wp_`:

```sh
sqlite3 "$WORK/site.sqlite" "SELECT post_type, post_status, COUNT(*) FROM wp_posts GROUP BY post_type, post_status;"
sqlite3 "$WORK/site.sqlite" "SELECT COUNT(*) FROM wp_users;"
```

This must equal the source SQL above, row for row. If it does not, the dump read lost rows, and the live site cannot be right.

The live target. These use the WordPress REST API, which is WordPress core behavior and is not measured by this repo. Posts and pages that are published answer to everyone. The total is in the header `X-WP-Total`:

```sh
curl -q -sS -A wp-on-cf-import/1 -D - -o /dev/null "$URL/wp-json/wp/v2/posts?per_page=1" | grep -i '^x-wp-total'
curl -q -sS -A wp-on-cf-import/1 -D - -o /dev/null "$URL/wp-json/wp/v2/pages?per_page=1" | grep -i '^x-wp-total'
```

Compare with the source: `post_type=post` and `post_status=publish`; `post_type=page` and `post_status=publish`.

The user count needs a login. In wp-admin, make an application password for the administrator (Users, Profile, Application Passwords). Put `<admin user>:<application password>` in a file with mode 600, `<credential file>`. Then:

```sh
curl -q -sS -A wp-on-cf-import/1 -K <(printf 'user = "%s"\n' "$(cat <credential file>)") -D - -o /dev/null "$URL/wp-json/wp/v2/users?per_page=1" | grep -i '^x-wp-total'
```

This must equal `SELECT COUNT(*) FROM wp_users` of the source. If Application Passwords do not work on the target, read the counts from wp-admin: the list screens for Posts, Pages and Users show `All (N)` and `Published (N)`. Say in the Results which way you read them.

### 3. Media returns 200

The import extracts the archive to `$WORK/content/wp-content` (`deploy/import.sh:259`). The upload step sends each file of `uploads/` to the media bucket. It does not send PHP files, dot files and keys over 1,024 bytes (`deploy/import/README.md:231`). The URL of a file is `/wp-content/uploads/<path>`, the same as on the source (`deploy/import/README.md:228`).

First, the upload step's own numbers. Its second run is the check, and the script stops with `media: the check run sent files again` if it is not clean (`deploy/import.sh:206-207`). In the output read:

```
media: <N> sent, ... 0 failed
media: 0 sent, <N> already there, 0 failed
```

`N` must equal the number of files that the step should send:

```sh
find "$WORK/content/wp-content/uploads" -type f ! -name '.*' ! -name '*.php' | wc -l
```

Second, the live answer. Ask for a sample of 20 files through the site. Every answer must be 200:

```sh
UP="$WORK/content/wp-content/uploads"
find "$UP" -type f ! -name '.*' ! -name '*.php' | sort | awk 'NR % 7 == 1' | head -20 | while IFS= read -r f; do
  rel=${f#"$UP"/}
  printf '%s %s\n' "$(curl -q -s -m 60 -A wp-on-cf-import/1 -o /dev/null -w '%{http_code}' "$URL/wp-content/uploads/$rel")" "$rel"
done
```

Any line that does not start with `200` is a failure. Copy it into the Results. If the archive has fewer than 7 files, change `7` to `1`.

### 4. The active theme and plugins

The import checks that the theme and the active plugins are in the build, and prints `theme and active plugins: all in the build` (`deploy/import.sh:277`). That is a check of files. This step checks what is ACTIVE on the live site.

The source answer:

```sh
python3 -I -c 'import json, sys; s = json.load(open(sys.argv[1]))["site"]; print("theme:", s["stylesheet"], "parent:", s["template"]); print("plugins:", ", ".join(s["active_plugins"] or []))' "$WORK/report.json"
```

The live answer, with the application password of step 2. These routes are WordPress core and need a login:

```sh
curl -q -sS -A wp-on-cf-import/1 -K <(printf 'user = "%s"\n' "$(cat <credential file>)") "$URL/wp-json/wp/v2/themes?status=active" | python3 -I -c 'import json, sys; print([t["stylesheet"] for t in json.load(sys.stdin)])'
curl -q -sS -A wp-on-cf-import/1 -K <(printf 'user = "%s"\n' "$(cat <credential file>)") "$URL/wp-json/wp/v2/plugins?status=active" | python3 -I -c 'import json, sys; print([p["plugin"] for p in json.load(sys.stdin)])'
```

Both lists must equal the source. A plugin that the build dropped (for example `sqlite-database-integration`, which the runtime pins itself, `deploy/import/README.md:221`) is the only expected difference. Name any other difference. If the REST routes are not available, open Appearance and Plugins in wp-admin and read the active ones.

### 5. An admin login

Log in with the user and password of the SOURCE site. The import keeps the users and password hashes (`deploy/import/README.md:43`). In a browser, open `$URL/wp-login.php` and log in. Then also run this, so the result has a record:

```sh
J=$(mktemp)
curl -q -sS -A wp-on-cf-import/1 -b 'wordpress_test_cookie=WP%20Cookie%20check' -c "$J" -o /dev/null -w 'login: %{http_code}\n' \
  --data-urlencode 'log=<admin user>' --data-urlencode 'pwd@<password file>' \
  --data-urlencode "redirect_to=$URL/wp-admin/" "$URL/wp-login.php"
curl -q -sS -A wp-on-cf-import/1 -b "$J" -o "$J.body" -w 'wp-admin: %{http_code}\n' "$URL/wp-admin/"
grep -c 'id="wpadminbar"' "$J.body"
rm -f "$J" "$J.body"
```

Expect `login: 302`, `wp-admin: 200`, and a count of 1 or more. A wrong password gives `login: 200` (the form again). The `pwd@file` form makes curl read the password from the file, so it is not in the arguments.

Also read the home page. The import does it for you: `GET / -> 200, title: <the source site's title>` (`deploy/import.sh:315-319`). The title must be the source's title.

## Path 1: approach A (`a`) and A on PlanetScale (`a2`)

**What it proves:** the kind a load through the `mysql` client, and for a2 the DDL under the site's `sql_mode` ([#1795](https://github.com/skyphusion-labs/pagefeather/issues/1795), `deploy/import/README.md:160`). This is the path that has not run live since the layout move.

**Why `A_LOAD_VIA=mysql`.** A kind a site carries a Hyperdrive binding. `/_sqlimport` refuses `replace=1` with a 409 there, and any body with a `DROP`. So the load goes through the `mysql` client against the provider database (`deploy/import/README.md:156-158`). The same is true of a site made by `deploy.sh` (`deploy/import/README.md:156`).

**Prerequisites:**

- Workers Paid. R2 on, for the uploads.
- A MySQL, MariaDB or PlanetScale database. The provider must allow the source IP of the machine that runs the `mysql` client (`deploy/import/README.md:171`).
- The `mysql` client on this machine.
- A CA bundle for TLS. `MYSQL_SSL_MODE` defaults to `VERIFY_IDENTITY`. Set `MYSQL_SSL_CA` to a CA bundle file, or leave it unset and the first system bundle found is used (`deploy/import/README.md:162`).
- For PlanetScale, make a short password and keep it in the shell only (`deploy/import/README.md:164-168`):

  ```sh
  pscale password create <database> main <password name> --role admin --ttl 2h
  export MYSQL_HOST=<host> MYSQL_USER=<user> MYSQL_PASSWORD=<password> MYSQL_DATABASE=<database>
  ```

**Make the target site.** Use the line from the dry run, with the variant. For a2, `HYPERDRIVE_PROVIDER=planetscale` derives the `sql_mode` and turns the object cache versions off (`deploy/deploy.sh:27-28`):

```sh
IMPORT_CONTENT=<from the dry run> IMPORT_THEMES=<from the dry run> IMPORT_PLUGINS=<from the dry run> \
  VARIANT=a MYSQL=external MEDIA=1 NAME=$NAME ./deploy/deploy.sh
```

`MYSQL=external` also needs `MYSQL_HOST`, `MYSQL_USER`, `MYSQL_PASSWORD` and `MYSQL_DATABASE` (`deploy/deploy.sh:10-15`). The full list of deploy options is in the header of `deploy/deploy.sh`.

**Import:**

```sh
A_LOAD_VIA=mysql VARIANT=a URL=https://<name>.<your-subdomain>.workers.dev NAME=$NAME DUMP=$DUMP CONTENT=$CONTENT ./deploy/import.sh
```

Read in the output, in order:

- `a: <server version> (<flavour>), max_allowed_packet <n>, ...` and the prefix line `a: the dump's prefix <p> becomes the site's wp_` (`deploy/import/mysql.sh:21-27`).
- A preflight of every `CREATE TABLE`. On the 2026-11-06 round trip it was 98 (`deploy/import/README.md:210`). A refused `CREATE` stops here and the site is not changed.
- The row check: `every table matches`. This is the line to quote.
- The uploads step, then `GET / -> 200`.

The step order that matters on failure: the load drops every table of the site's prefix first. A run that stops after that leaves the site empty or partial, and the script says where (`deploy/import/README.md:171`). Fix the cause and import again.

For a2, name in the Results the `sql_mode` the run used. It is in the output of the DDL dry run.

Then run the five compares above.

**Delete the database password** (PlanetScale):

```sh
pscale password delete <database> main --name <password name> --force
unset MYSQL_PASSWORD
```

## Path 2: `b-dosql`

**Prerequisites:** Workers Free or Paid. R2 on for `MEDIA=1`.

```sh
IMPORT_CONTENT=<from the dry run> IMPORT_THEMES=<from the dry run> IMPORT_PLUGINS=<from the dry run> \
  VARIANT=b-dosql MEDIA=1 NAME=$NAME ./deploy/deploy.sh
URL=https://<name>.<your-subdomain>.workers.dev NAME=$NAME DUMP=$DUMP CONTENT=$CONTENT ./deploy/import.sh
```

`NAME` reads `SPIKE_TOKEN` from the Terraform workspace of `deploy.sh`. Local state is only in the clone that ran `deploy.sh`; run the import in that clone, or use `DEPLOY_STATE=r2` (`deploy/import/README.md:253-254`).

Read: `dump to SQLite`, `address changed in N values`, the import parts, `rows: every table matches`, the two media lines, and `GET / -> 200`.

Also run the **SQLite source** form on this path once (`deploy/import/README.md:47-65`). Use the file that the import made (`$WORK/site.sqlite`) or a c1 store, as `SQLITE`:

```sh
URL=https://<name>.<your-subdomain>.workers.dev NAME=$NAME SQLITE=<file> CONTENT=$CONTENT ./deploy/import.sh
```

It refuses a WAL that is not empty, a driver newer than the pin, a prefix other than `wp_`, and a multisite (`deploy/import/README.md:57-62`). This replaces the database again. Run the five compares after it.

Then run the five compares above.

## Path 3: `c1`

**What to know first:** the `c1` variant is retired as a product path (`research/c1-woo-container`, [#214](https://github.com/skyphusion-labs/pagefeather/issues/214), [AGENTS.md](../../AGENTS.md)), and `VARIANT=c1` still deploys it. Run it because the import README documents it. If the lead drops c1, mark this path "not run: variant retired" in the Results.

**Prerequisites:** Workers Paid, and Docker on this machine for the container build. The 2026-11-06 deploy failed once at the Docker build when the disk filled (`deploy/import/README.md:291`).

Three phases (`deploy/import/README.md:134-148`):

1. Seed. The site `NAME` must already exist as a c1 site.

   ```sh
   VARIANT=c1 URL=https://<name>.<your-subdomain>.workers.dev NAME=$NAME DUMP=$DUMP CONTENT=$CONTENT ./deploy/import.sh
   ```

   Read: `c1: seed <bucket>/import-<time>.seed.sqlite (<size> bytes, SHA-256 <sha>)`, the uploads lines, and the two lines it prints: the `deploy.sh` line and the check line. Keep `WORK`.
2. Deploy with the printed line, as printed. It has `REPLICA_PATH=<new path> SEED_SHA256=<sha>`.
3. Check, with the same `WORK`:

   ```sh
   VARIANT=c1 VERIFY=1 WORK=$WORK URL=https://<name>.<your-subdomain>.workers.dev NAME=$NAME DUMP=$DUMP ./deploy/import.sh
   ```

   Expect `rows: every table matches (...)` and `GET / -> 200`. If it says `the container loaded no seed`, a replica exists at the path or `SEED_SHA256` is not set (`deploy/import/c1.sh:73-75`).

Then run the five compares above.

## Path 4: WfP `site import <name>`

**What it proves:** the whole import through `deploy/wfp/site import`, including the **caller-key R2 path**, which has no offline test (`deploy/wfp/README.md:268`, `deploy/wfp/README.md:257-268`). `site import` runs `deploy/import.sh` against one site that `site add` made. It replaces the site's whole database.

**Prerequisites:**

- The shared stack from `up.sh` on the test account (`deploy/wfp/README.md:24`), and a site from `site add`. The site must carry the theme and plugins: build with the `IMPORT_*` line from the dry run. `site add` builds nothing unless you set `BUILD=1` (`deploy/wfp/site:18`). Use the same `WFP_STATE` as `up.sh`.
- The deploy token needs Workers R2 Storage Write (the credential for the bucket), and the groups for the site commands (`deploy/wfp/README.md:66`).
- For a kind a site, also: `DUMP` (not `SQLITE`), and the whole of Path 1 for the client load: `A_LOAD_VIA=mysql` and `MYSQL_HOST`, `MYSQL_USER`, `MYSQL_PASSWORD`, `MYSQL_DATABASE` in the environment (`deploy/wfp/site:489-491`; `deploy/import/README.md:156-158`).

**Make the site:**

```sh
BUILD=1 IMPORT_CONTENT=<from the dry run> IMPORT_THEMES=<from the dry run> IMPORT_PLUGINS=<from the dry run> \
  ./deploy/wfp/site add <name>
```

**Import, twice**, once for each input (`deploy/wfp/README.md:260-261`). The second replaces the database made by the first, so run the five compares after each:

```sh
DUMP=$DUMP CONTENT=$CONTENT ./deploy/wfp/site import <name>
SQLITE=<driver-made SQLite file> CONTENT=$CONTENT ./deploy/wfp/site import <name>
```

The SQLite input is for a b-dosql site only. A kind a site refuses it (`deploy/wfp/site:491`).

`site import` reads the site's origin, `SPIKE_TOKEN` and bucket from the site's own workspace. Nothing comes from `deploy/terraform` (`deploy/wfp/README.md:264`). Read in the output:

- the media lines from the caller-key path: `media: <N> sent, ... 0 failed`, then `media: 0 sent, <N> already there, 0 failed`;
- `site <name>: the temporary credential file is removed; the credential expires within 21600 s` (`deploy/wfp/site:512`);
- `site import <name>: done, https://<host>`.

**The caller-key path.** The import README says `site import` "makes a key for the bucket and deletes it" (`deploy/import/README.md:81`), and the header of `import.sh` and the WfP README list `MEDIA_BUCKET`, `R2_ENDPOINT`, `R2_KEY_ID` and `R2_SECRET` as the four inputs. The code does something else. `site import` mints a temporary R2 credential for the bucket (`lib.sh r2_temp_mint`), and passes it as `R2_CRED_FILE` and `R2_CRED_REFRESH`, with `R2_KEY_ID` and `R2_SECRET` unset (`deploy/wfp/site:495-509`, `deploy/import.sh:192-207`). The credential file is deleted, and the credential itself cannot be revoked: it expires after `R2_TEMP_TTL` (21600 s). Prove the path that the code takes: the check is that the uploads arrive, and the second media run sends nothing.

To prove the path where the caller gives `R2_KEY_ID` and `R2_SECRET` directly, you need your own R2 key for the bucket and a direct `deploy/import.sh` run with `MEDIA_BUCKET`, `R2_ENDPOINT`, `R2_KEY_ID` and `R2_SECRET` set and `NAME` empty. No code path in this repo does that. Do it only if the lead asks, and say so in the Results.

Then run the five compares above. The site address is `https://<host>` from the last line.

## Teardown and read-back

Do this for each site, after you have written the compare results.

**Remove the sites made by `deploy.sh`** (a, a2, b-dosql, c1):

```sh
NAME=$NAME ./deploy/destroy.sh
```

It deletes the Worker, then asks the API until it says 404, then the data plane (`deploy/destroy.sh:36-59`). Read the line `destroy: Worker <name> is gone (API: 404)`. Then read it yourself:

```sh
curl -q -s -o /dev/null -w '%{http_code}\n' -K <(printf 'header = "Authorization: Bearer %s"\n' "$CLOUDFLARE_API_TOKEN") \
  "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT_ID/workers/scripts/$NAME"
curl -q -s -o /dev/null -w '%{http_code}\n' -m 60 "$URL/"
```

The first must print `404`. The second must not print `200` with the imported site's page. `destroy.sh` does not delete a MySQL box made with `MYSQL=vultr` unless its state is selected (`deploy/destroy.sh:96`); a2 and external databases are yours to delete.

**Remove a WfP site:**

```sh
./deploy/wfp/site remove <name>
./deploy/wfp/site list
```

`site remove` checks that every part is gone and that the workspace is deleted (`deploy/wfp/README.md:163`). `site list` must not show the name. A kind a site with a PlanetScale database made by `deploy/onboard` can offer to delete the database, and asks you to type its name (`deploy/wfp/README.md:209-218`). The database read-back is `pscale api organizations/<org>/databases/<database>`: 404 after.

**Remove the PlanetScale password and database** of a2 if they were made for this proof (`pscale password delete ...` above; the database with its own `pscale database delete`).

**Remove the work directory.** It holds the source's data. Remove it by the exact path that the import printed (`work files: ...`):

```sh
rm -rf <the exact WORK path>
```

Also remove the source files you made: `site.sql`, `wp-content.tar.gz`, `<password file>` and `<credential file>`. Delete the application password in the source if it is not a throwaway site. Read back that the work path is gone: `ls <the exact WORK path>` must fail.

## Where the code and the README disagree

Found when this runbook was written (main `0a46c7e2`):

- the import README said `site import` "makes a key for the bucket and deletes it" (fixed in this PR). `deploy/wfp/README.md:264` says a temporary R2 credential. The code mints a temporary credential that cannot be revoked and expires (`deploy/wfp/site:472-478`). The header of `deploy/import.sh:44-46`, and `deploy/wfp/README.md:268`, name `R2_KEY_ID` and `R2_SECRET` as the caller-key inputs. `site import` does not set them; it passes `R2_CRED_FILE` (`deploy/wfp/site:508`). The `R2_KEY_ID` and `R2_SECRET` branch of `media_step` (`deploy/import.sh:201-203`) is still in the code, and no caller in this repo reaches it.
- The import README (Use, step 2) said a dry run only reads the dump and the archive (fixed in this PR). On variant `a`, the dry run also needs a live site (`deploy/import.sh:289-292`).

## Results

Fill this in at the first real run of each path. Do not fill it from memory or from this page. A failed step is a result; keep it.

Run date (UTC), repo commit and who ran it: <fill in>

| Path | Site and host | Deploy exit | Import exit and last line | Rows match | Posts / pages / users (source, sent, live) | Media (sent, 200 of 20) | Theme and plugins | Admin login | Torn down and read back |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| a | | | | | | | | | |
| a2 | | | | | | | | | |
| b-dosql (dump) | | | | | | | | | |
| b-dosql (SQLite) | | | | | | | | | |
| c1 | | | | | | | | | |
| WfP site import (dump) | | | | | | | | | |
| WfP site import (SQLite) | | | | | | | | | |
| npx | no import command; docs name this repository | not applicable | not applicable | not applicable | not applicable | not applicable | not applicable | not applicable | not applicable |

Also record: which paths were not run and why; any doc that was wrong or missing; the `docs/results.md` row ids ([AGENTS.md](../../AGENTS.md), "What measured means").
