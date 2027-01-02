# Run WordPress sites on your own Workers for Platforms account

This is the day-one walkthrough for one operator who runs a couple of WordPress sites on their own Cloudflare Workers for Platforms account, every part as code (issue #35). It is not a hosting product or a sign-up flow: you run the commands, on your account. Each site is a `b-dosql` WordPress (PHP and its SQLite database in one Durable Object). The reference and its design are in `deploy/wfp/` and on issue #35.

**Names on this page.** The built-in database option is `b-dosql` in the engineering docs and commands, and the MySQL option is approach A.

**Plugins and themes:** you add them when you deploy, not in wp-admin. [How to add, update and remove them](plugins-and-themes.md).

## What you need

- A Cloudflare account on the **Workers for Platforms Paid** plan and the **Workers Paid** plan. A pagefeather Workers for Platforms account costs $30 a month for two or more sites. That is the Workers for Platforms Paid plan ($25) plus the Workers Paid plan ($5). The reference account runs both. The Workers for Platforms price includes 20 million requests, then $0.30 per million. It includes 60 million CPU ms, then $0.02 per million. It includes 1,000 namespace scripts, then $0.02 each. Another site at rest costs about $0, up to the 1,000 included scripts. Cloudflare's WfP pricing page does not say whether Workers Paid is strictly required, so plan for both. The full table is in [cost.md](cost.md).
- Your Cloudflare **account id**, exported as `ACCOUNT_ID`. Every command below uses it.
- The tools, and this repository: git, Node.js 22 or later, Python 3.11 or later, curl, zip, unzip and lsof (and the `mysql` client, only for an Azure server). The install lines are in [Start here, step 2](start-here.md#step-2-install-the-tools-in-your-terminal). You do not install Wrangler. The scripts run their own pinned copy through `deploy/wr` (the version is in `deploy/tools/package.json`), so `wrangler` does not need to be on your PATH.
- Terraform (1.5 or later).
- A Cloudflare **API token** with the permissions in [the measured list](../../deploy/wfp/README.md#the-deploy-token): Workers Scripts, Workers KV Storage and Workers R2 Storage (all Write) and Vectorize (Read at least). Account Settings Read is not needed for `site add` and `site remove` (measured 2026-12-30 without it). That list has no Workers for Platforms group: Workers Scripts covers the dispatch namespace, and the measured token had none. Set an end date on the token and delete it when you are done; the account permissions reach every Worker, KV namespace and bucket of the account (Cloudflare has no narrower scope). It does not need API Tokens: the short-lived keys that empty a bucket and put an import's uploads are R2 temporary credentials made from this token (#273), so the token can itself be made through the API. It is exported as `CLOUDFLARE_API_TOKEN`.
- Optional, recommended: keep the Terraform state in R2 (so it survives your shell). Set `WFP_STATE=r2` and the R2 state bucket's S3 key in `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`. Without it the state is local to the clone.

Nothing is configured in the dashboard; everything below is a command.

## Day one: an empty account to a couple of sites

You supply your account and a site list. The sites stay up; nothing here tears them down.

If Ctrl-C interrupts the token prompt and hides terminal input, run `stty echo` to restore it.

Run this block alone. Then run the next block.

```sh
printf 'Cloudflare API token: '
if stty -echo; then
  IFS= read -r CLOUDFLARE_API_TOKEN && export CLOUDFLARE_API_TOKEN
  stty echo
  printf '\n'
else
  printf '%s\n' 'Run this prompt in a terminal that supports stty.' >&2
fi
```

```sh
export ACCOUNT_ID=<your Cloudflare account id>
export SITES="shop blog"            # your site names; the default is "one two"
# optional: export WFP_STATE=r2 AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=...
# optional: export CACHE_PROBE=0    # skip the Workers Cache measurement probe
./deploy/wfp/up.sh
```

`up.sh` builds `b-dosql` once, then makes the shared pieces (the dispatch namespace, the KV site map, the outbound Worker) and each site in `SITES`. It prints each site's address, `https://wp-<name>.<your-subdomain>.workers.dev`, and leaves them running. Each site installs WordPress on first boot; the admin user is `admin` and its password is a Terraform output:

```sh
( cd deploy/wfp/terraform/site && unset TF_WORKSPACE && terraform workspace select shop >/dev/null && TF_WORKSPACE=shop terraform output -raw admin_password )
```

Open a site's address, log in at `/wp-login.php`, and it is a working WordPress with WooCommerce available.

**Only the shared pieces, no site.** `SITES=none ./deploy/wfp/up.sh` makes the shared pieces (the dispatch namespace, the KV site map, the outbound Worker) and no site. Use it on a new account when you add your sites later with `site add`, for example the kind a sites of the [onboarding guide](onboarding.md). A kind a `site add` after `up.sh` builds approach A itself, so you do not set `BUILD=1`.

**Stack names and overrides.** Default names include the dispatch namespace `wp-wfp`, the outbound Worker `wp-wfp-outbound`, the site map (a KV namespace) `wp-wfp-sites`, the purge budget Worker `pf-purge-budget`, the stale-entry probe `wp-probe`, and for each site `<name>` the dispatcher `wp-<name>`, the user Worker `site-<name>` and the media bucket `wp-wfp-<name>-media`. For an account that holds another stack, set `NAMESPACE` (the dispatch namespace), `WFP_OUTBOUND` (the outbound Worker) and `WFP_SITEMAP_TITLE` (the site map title). `WFP_OUTBOUND` and `WFP_SITEMAP_TITLE` must be a lower case name of 3 to 52 characters (a-z, 0-9, hyphen); a bad value stops the command with exit 2 before any write (`deploy/wfp/lib.sh`, the block that starts "cf1209"). Set the same values for every command of that stack: `up.sh`, `site` and `down.sh`. A `down.sh` run with other values looks for the default names, not your stack.

Set `WFP_PROBE=wp-wfp-probe-<stack>` to give the stale-entry probe a separate name. Use the same value for `up.sh` and `down.sh`.

Known limit. `pf-purge-budget`, the `wp-` and `site-` prefixes and the media bucket pattern have no override. On an account that holds another pagefeather stack, they are the same names, so the two stacks collide on them. `pf-purge-budget` is one per account by design. This needs a code change; it is tracked in [#2226](https://github.com/skyphusion-labs/pagefeather/issues/2226).

## Add or remove a site

The CLI command `site remove` needs write access to the state folder for the
site lock and record. Run it from a writable folder or use `--state <dir>`
to select your existing state folder. The default is `./.pagefeather`.

```sh
./deploy/wfp/site add news       # one command; refuses if any part of "news" already exists
./deploy/wfp/site remove blog    # one command; verifies every part is gone
./deploy/wfp/site list           # the sites you have
```

Adding or removing a site changes no other site. The removal is verified like a teardown: the script is gone, the bucket emptied and deleted, the map entry removed.

**A kind a site made with onboarding:** for Azure, `site remove` also drops the site's database and user on the shared server (`deploy/azure-mysql/site_db.py`; see [onboarding](onboarding.md#step-1-choose-a-mysql-provider)), but only after the same confirm as PlanetScale: you type the database name, or you set `DELETE_DATABASE=<the exact database name>` when there is no terminal. It also needs the server admin login in `AZ_MYSQL_ADMIN_USER` and `AZ_MYSQL_ADMIN_PASSWORD`. Your machine must be allowed through the server firewall while the drop runs, so make the temporary rule first and delete it after, by its exact name, with the read back ([reach the server from your machine](../../deploy/azure-mysql/README.md#reach-the-server-from-your-machine); with WARP on, the rule needs the WARP egress address, which is shared). With no confirm, or no admin login, the remove KEEPS the database and user, prints the exact command that drops them by hand, and exits 0. **Save that command.** When the remove has finished, a second `site remove` finds no site (it says "nothing to remove") and cannot drop the database; a kept database bills until it is dropped. The command is `AZ_MYSQL_HOST=<server>.mysql.database.azure.com AZ_MYSQL_ADMIN_USER=<admin> AZ_MYSQL_ADMIN_PASSWORD=<admin password> python3 -I deploy/azure-mysql/site_db.py drop --database <database> --user <user>`. For PlanetScale, `site remove` also deletes the PlanetScale database that onboarding made for the site, after you type its name (or set `DELETE_DATABASE=<the exact database name>` when there is no terminal), and reads it back gone. A database the tool did not make is kept: the remove prints the billing warning and the hand command. A service token with `delete_databases` covers every database of the organization; for the remove, use `pscale auth login` or a separate token. The steps and limits are in [Stop it](onboarding.md#get-planetscale-through-cloudflare).

## Update a site, with a way back

```sh
./deploy/wfp/site update shop    # one site
./deploy/wfp/site update --all   # every site, one at a time, stopping at the first failure
```

An update re-uploads the site with the current build; the site's data (its SQLite) is kept. Before it changes anything it snapshots the data to R2, and it verifies the new version is live before declaring success. If the verify fails it rolls back: it restores the data from the snapshot (a rollback drops any write made since the snapshot) and re-deploys the code that was live, from the rollback artifact it keeps in the site's own R2 bucket (`_build/artifact/<build id>.tar.gz`, #466). With no artifact of the live build, it restores the data only and says to deploy the old build by hand. If the data restore itself fails after its retries, the command exits 3, marks the site, and prints the command that restores it (`deploy/wfp/site restore <name>`); until that runs, `site update` refuses the site (#515). When the restore sends nothing to the database (the read from R2 fails, or the snapshot is missing, damaged or not whole), the database is not changed: the command rolls the code back, says so, exits 3, sets no mark and does not block a later update (#4861). The only interruption is a one-second cold boot of the next request; the address never stops resolving.

### A site that answers 503 after an import stopped

A database import has one request per part. From the first part until the
last one, a `b-dosql` site answers each visit with 503, `Retry-After` and the
header `x-pf-importing: 1`. It runs no PHP on any path: no cron, no WP-CLI,
and no operator path that starts WordPress, such as `/_install`, `/_activate`
or `/_runcron`. Those answer the same 503. It takes no snapshot, and
`/_dbexport` and `/_mysqlexport` answer 409 (#4984).

The end line closes the import only when its `rows` is the number of `INSERT`
lines that the parts had, from the first part. If it is not, the site refuses
that part and the import stays open. A dump line that names one of the engine's
own tables is refused too. A dump does not hold the request-frame tables
(`_wp_frame`, `_wp_frame_r2`, `_wp_frame_mark`, `_wp_plugin_hold`), or the change list of the
experimental read replicas (`_wp_replica_dirty` and its `_wp_replica_watch_` triggers). The site skips
the lines for them that a dump from an older build holds.

Nothing ends an open import by time, because the database is only part of a
site. To end it, send a whole import:

- A site made with `site add`: `./deploy/wfp/site restore <name> [snapshot key]`.
- An import by hand with `runtime/dbmove.py`: run the same `import` command again with `--replace`.
- A new standalone Worker that `pagefeather site restore` did not finish: discard it, as [Recover a standalone Worker](#recover-a-standalone-worker) says.

## What is isolated

Each site has its own user Worker, its own Durable Object and data, its own R2 media bucket, its own secrets, and its own per-call CPU and subrequest limits. One site cannot read another's bucket, object or secrets. `deploy/wfp/bindings.py` checks after every upload that each script binds only its own resources.

## Pageview analytics (opt-in)

Each site can record its own pageviews to a Cloudflare Analytics Engine dataset. This is privacy friendly: there is no cookie, no IP address, no user agent and no query string, so there is no need for a cookie banner and no GA plugin. It is server side and operator facing. It is not a public feed and not a billing plane.

It is OFF by default, because the writes are metered and analytics has a privacy cost. Turn it on when you add or update a site by setting `WP_ANALYTICS`:

```sh
export WP_ANALYTICS=on
node deploy/provision/cli.mjs add --kind wp news   # the SaaS-zone CLI; or: npx pagefeather@0.8.0 wfp site add --kind wp news
```

For `--kind wp`, set `BDOSQL_BUNDLE_DIR` to a b-dosql bundle built with `OPCACHE_REMOTE=0`. A default build has empty pack zips, and this command does not upload the packs, so `add` refuses it (0.7.2 does not check this) ([#4472](https://github.com/skyphusion-labs/pagefeather/issues/4472); what that build costs is in [framework.md](framework.md#the-one-surface-provision-a-site)).

`deploy/wfp/site` does not read `WP_ANALYTICS`.

The site then binds an Analytics Engine dataset named `wp-wfp-<name>-analytics` (its own, per site), and records one data point per front-end page view. Each point holds the host, the request path (with the query string removed), the HTTP status (200 or 404), and the coarse Cloudflare country code when the edge provides it. The one field that could identify a reader, the index, is set to the site host, never to a visitor.

### Read your pageviews

Analytics Engine has no dashboard. You read it with the SQL API, from your own machine, with the same account id and a token that can read Analytics Engine. The dataset name has hyphens, so it is double quoted in the `FROM` clause. Replace `news` with your site name.

Top pages in the last 24 hours:

```sh
curl -s "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT_ID/analytics_engine/sql" \
  -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
  --data "SELECT blob2 AS path, SUM(double1) AS views
          FROM \"wp-wfp-news-analytics\"
          WHERE timestamp >= NOW() - INTERVAL '1' DAY
          GROUP BY path ORDER BY views DESC LIMIT 20"
```

Views per day for the last week, and views by country:

```sh
# per day
--data "SELECT toStartOfDay(timestamp) AS day, SUM(double1) AS views
        FROM \"wp-wfp-news-analytics\"
        WHERE timestamp >= NOW() - INTERVAL '7' DAY
        GROUP BY day ORDER BY day"

# by country
--data "SELECT blob4 AS country, SUM(double1) AS views
        FROM \"wp-wfp-news-analytics\"
        WHERE timestamp >= NOW() - INTERVAL '7' DAY
        GROUP BY country ORDER BY views DESC"
```

The columns are `blob1` host, `blob2` path, `blob3` status, `blob4` country, and `double1` the view count (always 1, so `SUM(double1)` is the number of views and `COUNT(*)` is the number of sampled rows). A write takes a few seconds to be queryable. If the double quoted name is rejected, run `SHOW TABLES` against the same endpoint to confirm the exact dataset name first.

Analytics Engine keeps data for 90 days. The free allowance is 10 million writes and 1 million reads a month, which is far more than a normal site needs. Turn the feature off by setting `WP_ANALYTICS=off` on the next update; the dataset and its stored points are untouched.

## Custom hostnames

The addresses above are on `workers.dev`, which needs no domain. To give the sites custom hostnames (`<site>.<your-zone>`) instead, run the deployment in phase B: set `WFP_CUSTOM_DOMAIN=1`, `WFP_SUBDOMAIN` (a lower-case DNS name inside a zone you have routed on this account) and `WFP_ZONE_ID` (that zone's id, 32 lower-case hex), before `up.sh`. Neither has a default: `up.sh` and `site add` stop with exit 2, before any write, and name the one that is missing or wrong.

```sh
export WFP_CUSTOM_DOMAIN=1
export WFP_SUBDOMAIN=sites.your-domain.com
export WFP_ZONE_ID=...   # the id of your-domain.com
SITES="shop blog" ./deploy/wfp/up.sh
```

Every site then gets `<name>.sites.your-domain.com`, routed by one shared dispatcher, each with its own certificate (the first deploy waits while Cloudflare issues it). Phase B is proven end to end (issue #138, closed).

To add another custom-hostname site to a phase B deployment later, carry the same variables on `site add`:

```sh
WFP_CUSTOM_DOMAIN=1 WFP_SUBDOMAIN=sites.your-domain.com WFP_ZONE_ID=... ./deploy/wfp/site add news
```

To check a WfP custom hostname without changing the site map, use:

```sh
npx pagefeather@0.8.0 site hostname my-blog status --edge cloudflare-wfp --read-only
```

Without `--read-only`, status saves the current provider state when it
differs from the saved state. The CLI reports the target before that
write. Site creation reports the bundle source and, for MySQL, the
Hyperdrive origin hostname. Override values stay out of the report.

## Limits: what edge security `up.sh` installs

With no SaaS zone set, `up.sh` installs no WAF and no rate-limit rule, and its last line says so: `WAF: no SaaS zone set: this deploy installed NO WAF or rate-limit rules`. Not covered then: the managed WordPress rules, the `wp-login.php` challenge, the `xmlrpc.php` flood block, and the block of the probe paths (`wp-config.php`, `.env`, `/.git/`, PHP under `/wp-content/uploads/`). A site on `workers.dev` cannot have a zone WAF, because `workers.dev` is not your zone. Phase B on your own zone gets none of it either.

To get the zone WAF (three rulesets on Pro and up, two on Free), name a SaaS home zone, both values or neither: `WFP_SAAS_ZONE_ID` (its id) and `WFP_SAAS_FALLBACK` (a lower-case hostname inside it). The zone may be Free (fewer rules: no managed ruleset, one rate limit; `up.sh` reads the plan and says what it skipped, #1899) or Pro and up (all three), must serve nothing else (a `*/*` route sends every hostname on it to the dispatcher), and the token then also needs Zone WAF Edit, Workers Routes Edit and DNS Edit on it. `down.sh` removes the SaaS route, record and rulesets too, but only when you confirm: it reads the state, and if the state holds them it refuses (exit 2, every resource listed, no site removed) until you set `WFP_SAAS_DOWN=<the SaaS zone id>`. Details: [deploy/wfp/README.md](../../deploy/wfp/README.md#limits-what-edge-security-this-installs-1889).

## Known limit: one phase for the whole deployment

The phase (A `workers.dev`, or B custom hostnames) is chosen once, at `up.sh`, for every site in the deployment. `up.sh` stands up the one shared dispatcher only in phase B, and a per-site `site add` does not stand it up, so phase A and phase B sites cannot be mixed cleanly in the same deployment: pick one phase for all of a deployment's sites. Two sites on `workers.dev` (phase A) or two on custom hostnames (phase B) both work today; a mixed deployment does not.

## Tear it all down

Your sites stay up until you remove them. To take the whole deployment down:

```sh
./deploy/wfp/down.sh             # removes every site and the shared pieces, checking each is gone
```

If the shared state holds a SaaS home (the route, record and WAF rulesets), `down.sh` lists them and exits 2 before it removes anything. To remove them too, run it again with `WFP_SAAS_DOWN=<the SaaS zone id>`.

## Check the Cloudflare target before deploying

Add `--preflight` to the command you plan to run. It reads and stops:

```sh
npx pagefeather@0.8.0 site add my-blog --preflight
npx pagefeather@0.8.0 site list --edge cloudflare-wfp --preflight
```

The 0.6.0 spelling, `preflight worker add my-blog` and `preflight wfp site list`, still works in 0.8.0.

Use the same environment and account you plan to deploy to. The JSON
result names the account, credential source, and target. It also shows
which reads succeeded. Write permission, plan eligibility, and database
logins still need the operation's own checks. The preflight makes no
provider writes. You can preflight `wfp site hostname status` without
updating the site map. The hostname status command itself can update it.

## If a command stops

- A new `workers.dev` name or a new KV namespace can refuse the first request or write for a few seconds (a transient Cloudflare API error); the scripts retry the small deploys and wait for the site to answer, so a single transient does not fail a run. If `site` or `cross` refuses with "setup not green", the shared setup did not finish: run `up.sh` again and check it exits 0.
- Every command checks the live state through the API, not just its own exit code, so a half-finished step is caught rather than assumed done.
- Every `terraform init` in `deploy/` goes through one helper, `deploy/lib/tf-init.sh`. It retries only a failure of the provider registry or the network (4 tries, waits of 5, 10 and 15 s). Any other failure (a changed backend, a state lock, a lock file or checksum mismatch, an R2 credential error, a config error) stops at once with the init's own exit status. A `site remove` whose init fails stops with a non-zero exit, deletes nothing more, and prints what it already removed and which parts are still there (read from the API by name: yes, no or unknown). Run `site remove` again when the registry answers.
- The helper keeps a provider cache at `~/.pagefeather/tf-plugin-cache` (mode 0700; never under `/tmp`). It refuses a cache path that is a symlink, is owned by another user, or can be written by group or other. Set `TF_PLUGIN_CACHE_DIR` to use your own path (the same rules apply) or `PF_TF_PLUGIN_CACHE=off` to run without one. `PF_TF_INIT_TRIES` (1 to 6) and `PF_TF_INIT_DELAY_S` (0 to 20) change the bounds; any other value is refused. The tracked `.terraform.lock.hcl` decides which provider bytes run: a cache entry that does not match it is refused and downloaded again, and the helper never changes the lock file.
- Limit: the cache saves the provider download, not the registry request. Measured on 2026-12-10 with Terraform 1.17.3: an init with a warm cache made no download, but it still asked registry.terraform.io, and it failed when the registry was unreachable. A first init needs the registry. The retry is what covers a slow registry. Two `terraform init` runs at the same time must not share one cache directory.
- Before you look at the logs of a live `b-dosql` site (not kind a) with `wrangler tail`, read [the warning](../../deploy/README.md#before-you-start-wrangler-tail-on-a-live-site): a start or a stop of a tail can replace the running PHP object.

### Inspect an incomplete standalone removal

Pass a new report file when removing a Worker. The CLI saves the account
and resource IDs before it starts deleting. For SQLite, this command
also removes the database with the Worker.

```sh
npx pagefeather@0.8.0 site remove my-blog --delete-data --confirm my-blog --report my-blog.remove.json
```

From 0.8.0, the command ends with exit status 2 before the first delete
when a failed read is the one thing that stops the proof for a resource.
There is then no report file. Correct the cause and run the same command
again. When another reason already keeps every resource, the command
deletes the Worker and exits 3, also with a failed read (see
[limits](limits.md#standalone-worker-media-bucket-checks-2254)). 0.7.2
deletes the Worker in both cases and exits 3.

Exit status 3 means the removal could not confirm all of its work. Use
the saved report after the Worker is gone:

```sh
npx pagefeather@0.8.0 worker remove-status my-blog --report my-blog.remove.json
```

The follow-up reads the Worker, media bucket and cache namespace. It
reports whether each storage resource is absent, present or unverified.
For present storage it also reports whether it found another binding
or could not finish checking. The follow-up makes no changes.
Approach A removal preserves the MySQL database and media.

## Lost the admin password?

`/_install` sets the admin password only when the site is new. This sets a password on a site that is already installed. It calls WordPress's own password function. The same request works on these sites and on the MySQL option, because both run `/_install`.

The spike token is the Terraform output `spike_token`, beside `admin_password` above. On a single site it is `terraform output -raw spike_token` in `deploy/terraform`. Put the token and the new password in the environment. Do not type them in the command, and do not put them in the URL. The password must be at least 12 characters. The user is `admin` unless you set `ADMIN_USER` to another login.

```sh
curl -sS -m 60 -X POST -K <(printf 'header = "x-spike-token: %s"\nheader = "x-admin-password: %s"\nheader = "x-admin-user: %s"\n' "$SPIKE_TOKEN" "$ADMIN_PASSWORD" "${ADMIN_USER:-admin}") "https://wp-shop.<your-subdomain>.workers.dev/_admin-password"
```

A good answer is `{"ok":true,"user":"admin"}`. No token, or a wrong token, is refused.

## Resume a standalone npm install

Start with the retry, token, and admin file paths you will keep through the
install. Supply an existing Hyperdrive configuration and explicit placement
when using `--kind a`.

```sh
pagefeather site add blog --retry-file blog.retry.json --token-file blog.token --admin-file blog.admin.json
```

If the command stops before upload, rerun the same command with the original
files. If an upload may have deployed, repeat the command with `--resume`.
The CLI verifies the saved Worker ID, attempt tag, and storage before it
finishes WordPress with the saved credentials. It stops if it cannot verify
that the upload deployed. A resumed run also asks the site for some of its static
files and compares each one with the release of the CLI that you run, because
no file records the release that made the site. It does not end with exit 0
when one is wrong (exit 1), or when it cannot load the release bundle and so
checks none (exit 3). The retry files then stay. When another release made the
site, a file can differ although the site is good. To repair a wrong file, run
`pagefeather site update <name>` with the same CLI and account (with `--kind a`
add `--placement` as in the add, `none` included). This updates the site to the
release of that CLI and uploads its static files. Then repeat the command with
`--resume`. Keep the retry files together on the machine where
you started the install. Resume requires `--retry-file` and the original token
file: pass the same `--token-file`, or none if the first run used the default
`<name>.token` and you run it from the same folder (in a release after 0.5.0, #3040).
Keep the original admin file too. For the example above the three retry files
are `blog.retry.json`, `blog.retry.json.claim` (the Worker ID), and
`blog.retry.json.upload` (the upload marker).

The folder of the token file and of the admin file must be there and writable.
The first run checks this before it writes the retry file.

The retry file records the paths of the token file and of the admin file. A
rerun with another path stops, names the recorded paths and changes nothing. When
a recorded folder is not there, make it first.
This also stops a run from another folder, because a default path depends on the
current folder. A record from an earlier release can have no token path. Then
that path is not compared.

When a file is at a recorded path and it is not what this add wrote, the run
does not write over it. Move that file away, then run the same command again. Do
not move a file away before a run with `--resume`: that run needs both files.

`worker preview add` with `--retry-file` uses the same rules for the paths and
for the two files.

Before the upload, the run syncs the admin file, the token file and their
folders to disk. When a sync fails, the run sends no upload and names the file.
Correct the disk or the file, then run the same command again.

A `site add` that stops at once, for example when you stop the process, keeps
the retry lock `<retry file>.lock`. The next run refuses. Make sure that the
process in that file does not run, then delete only the lock file. Use the same
command with the same files. A run that used a retry file takes over its own
token and admin files. A run deletes a token or admin file only when it made
that file itself. The next section tells what each file of the retry record
means.

With `--json`, a `site add` on `cloudflare` has a top-level list `made`. It
names each step that can still have something in the account or on the site:
`probe`, `reservation`, `database`, `bucket`, `kv`, `packs`, `script`,
`route` and `install`. The list is empty when nothing can remain. It can name
a step that made nothing, because a lost reply proves nothing.

The same answer can have a top-level object `identity` with `workerId` and
`nonce`. It is there only when this run sent the upload and then read the
reservation of its retry file back. An earlier run with the same retry file can
have made that reservation. An add with no retry file, a retry
file with no token file, and `--resume` give no `identity`. No `identity`
proves nothing about the site.

A rerun adds what the retry files show to be possible from an earlier run, also
when it stops at once. It reads them from the `--retry-file` words. So an empty
list from a rerun without `--retry-file`, or with a `--retry-file` that has no
value or names another file, is not proof that nothing is left.

### Files of an add that stopped

A run writes each record to a temporary file and then links it to its name. So
a stop leaves the record complete or absent. The temporary names are
`<record>.pagefeather-new`, and for the lock
`<retry file>.lock.<process>.<random>.pagefeather-new`. A run never reads a
temporary file. The next run with the same retry file removes it. Do not give
the admin file or the token file a name that the records use: the run refuses
it.

A record can be empty or not complete in these cases: an earlier release wrote
it, the folder cannot hold a hard link, or the retry file name is too long for
the temporary name. Then the run names the file and refuses. Make sure that no
`pagefeather` command for the site runs. Then do the step for that file:

| File | What it holds | Step for an empty or partial file |
|---|---|---|
| `<retry file>` | The nonce and the target of the add. The run made nothing in the account before this file was complete. | Delete the file. Run the same command again. |
| `<retry file>.claim` | The ID of the reserved Worker. | Delete the file. Run the same command again. The run finds the reservation by its tag. |
| `<retry file>.upload` | The mark that the upload can have started. The run sends no upload before this file is complete. | Delete the file. Run the same command again, without `--resume`. |
| `<retry file>.lock` | The process that uses the retry file. An empty lock names no process. | Delete only the lock file. Run the same command again. |

A run can also find a temporary file at the name that it must use, when two
commands use one retry file. The refusal names the file. Make sure that no other
command uses the retry file, delete the temporary file, then run again.

A successful add removes its records in this order: the retry file, the
`.claim` file, the `.upload` file. So when the retry file is absent and one of
the other two is there, an earlier run finished the install and stopped while it
removed its records, or somebody removed the retry file. The run and
`worker preview add` then stop, with or without `--resume`, and change nothing.
Do not add with this retry file again. Check whether the site is there. If it is,
remove the files that the message names. If there is no site, keep the files and
follow [Cancel an empty reservation](#cancel-an-empty-reservation): the `.claim`
file holds the Worker ID and the nonce that prove which reservation is yours.

When a run stopped after it removed all the records, only the lock can be left.
The refusal says that no record file is beside the lock. Check whether the site
exists before you delete the lock. After the records and the lock are gone, no
file shows the earlier run.

If a run stops after the `.upload` file is complete and before the upload
request, no upload was sent, but the run cannot know that. `--resume` finds no
deployment and refuses. Use
[Cancel an empty reservation](#cancel-an-empty-reservation).

The run also syncs the folder of each record. A folder that cannot be synced,
or that you can write and not read, does not stop the run. Another error of
that sync removes the record and stops the run before the upload. Run the same
command again. If the run cannot remove the record, the message names the file:
delete it, then run again.

In a folder that other users can write to, such as a shared folder with the
sticky bit, another user can put a file at a record name or a temporary name.
Then the add refuses. Keep the retry file in a private folder.

### Cancel an empty reservation

A failed upload can leave a reserved name. `worker remove` requires a marked
deployment, so it cannot release an empty reservation. A missing deployment
can also be temporary. Never clear the upload marker to force another upload.

**If you started without a retry file**, stop all installers for the name.
Wait at least three minutes after the last write. Check
`GET /accounts/{id}/workers/workers`. The scripts list can omit a reservation.
Match the account, name, Worker ID and creation time to records of your attempt.
Confirm that the tag list is empty and there are no versions or deployments.
(With only an `.upload` file the tag list holds one tag, as step 2 below says.)
If you cannot prove ownership or any check fails, stop. Otherwise use the
verified ID in steps 3 and 4 below. A name alone is insufficient.

**If you used a retry file**, follow all four steps.

1. Stop all installers for this name. Wait at least three minutes after the
   last write. Try `--resume` again if the upload started and the retry file is
   there.
2. If the reservation still appears empty, check the account and name against
   the retry file. When the retry file is gone, check them against your own
   records of the attempt. In Cloudflare, confirm the Worker ID matches the
   `.claim` file and the only tag is `pagefeather-add-<nonce>` with the nonce of
   the retry file, or of the `.claim` file when the retry file is gone. Verify
   that the Worker has **no versions and no deployments**. Stop if any check
   fails or you cannot read the records. With only an `.upload` file, you have no
   saved ID: use the steps for an add without a retry file, and confirm that the
   one tag holds the nonce in that file.
3. To abandon the attempt, [delete the empty Worker](https://developers.cloudflare.com/api/tooling/workers/delete/)
   by its saved ID with `cf workers delete <worker_id>` in that account.
   Check the confirmation before you accept it. Do not force deletion.
   Verify that the ID and name are gone before starting with new file paths.
4. Keep the old files private. Check the R2 bucket and KV namespace listed
   by the failed add. Remove them separately only if they belong to this
   attempt, are empty and have no other users. Keep the Hyperdrive config
   and database.

## A SaaS-zone site (the provisioning CLI)

The commands above are `deploy/wfp/site`. They manage a site that has a Terraform workspace. A site made on a SaaS zone (`WFP_SAAS_ZONE_ID` set) has no workspace. Use `deploy/provision/cli.mjs` for that site. With no SaaS zone, that CLI refuses and names `deploy/wfp/site`.

```sh
node deploy/provision/cli.mjs update blog
node deploy/provision/cli.mjs remove blog                 # deletes nothing; exits non-zero
node deploy/provision/cli.mjs remove blog --delete-data --confirm blog   # removes the site, including its database and media
node deploy/provision/cli.mjs remove blog --delete-data --confirm blog --keep-database   # the same, but leaves the Hyperdrive config and the PlanetScale database
```

`update` re-uploads the user Worker from the bundle directory you set (`BDOSQL_BUNDLE_DIR`, or `A_BUNDLE_DIR` for approach A). It keeps the bindings that are live now, and it keeps the secret names. It does not send the secret values again. It does not send a migrations block, so the database inside the Durable Object stays. It refuses when that Worker is not in the namespace. It does not snapshot the database, and it does not roll back a bad upload. An approach A site also needs `--placement <aws|gcp|azure>:<region>`, so the upload does not leave the Worker unplaced. `--placement none` is refused. For approach A it also reads and checks the bundle's remote packs before it writes anything, uploads them as the script's assets, and replaces the `ASSETS`, `OPCACHE_REMOTE` and `SITE_REMOTE` bindings (#4472; measured on 2026-12-24 on two approach A sites of the Workers for Platforms edge, [run record](../results/runs/4470-wfp-update-packs.md); limits: a local bundle folder, the CLI from a clone, and static files did not work on those sites then, [#4489](https://github.com/skyphusion-labs/pagefeather/issues/4489)). A local bundle takes its packs from `<A_BUNDLE_DIR>/../release` or `A_PACKS_DIR`, and packs of another build than the modules are refused: the modules must hold the build id of the packs and the sha256 of each pack, so a second build of the same source is refused too. If the pack upload passes and the Worker upload then fails, run `update` again: Cloudflare attaches uploaded assets to a Worker only with a Worker upload, so the old Worker keeps its own packs (from Cloudflare's direct upload documentation and a unit test, not measured on a live site). For kind `wp` this command cannot carry packs (#4473): a b-dosql bundle with empty pack zips is refused, and so is a site whose live script reads remote packs. No bundle, an `OPCACHE_REMOTE=0` build included, can update such a site with this command until #4473, and the site keeps its current build. The compatibility date and the compatibility flags come from the live script (its script details), not from the bundle on disk. `--compat-date <YYYY-MM-DD>` and `--compat-flags <a,b>` change them on purpose, and the command prints the old and new values.

Every remove takes one rule on every edge: exactly one of `--keep-data` or `--delete-data`, and `--delete-data` also needs `--confirm <name>` with the site's own name. A wrong or missing `--confirm` is refused before any request. `--keep-database` alone is the old spelling of `--keep-data`; it never adds `--delete-data` or `--confirm`. `remove` without `--delete-data` deletes nothing. It prints the parts, names the data it kept (the site code, which holds the database, and the media bucket), and exits non-zero. With `--delete-data` it removes the custom hostname, the DNS record, the user Worker (and the database in it), the cache namespace, the email queues, the search index, the media bucket, and the site-map entry last. The Analytics Engine dataset has no delete, so it stays. A name that is not in the site map is refused before any delete.

For a kind a site that onboarding made, `--delete-data` also deletes the site's Hyperdrive config and its PlanetScale database (#2053). The command proves they are this site's before it deletes anything (the whole remove is refused, and nothing is deleted, when it cannot):

- The site code has exactly one Hyperdrive binding.
- The config is named exactly like the site, and it is MySQL on a `*.connect.psdb.cloud` host with the database named exactly like the site.
- No other Hyperdrive config uses that database: none names it (the `@replica` and `@primary` forms and upper case count), and none connects with a login that is a password of the database. No other script of the same dispatch namespace binds the config. A site in another namespace or another Cloudflare account is not seen.
- The database is read again just before the delete: it must have the same id, and the login must still be a live password named `hyperdrive`. Otherwise it is kept.
- The config's login is a live password of the database named `hyperdrive` (the name onboarding gives it; `PS_PASSWORD_NAME` if you set another when you onboarded).

The order is: the site code, then the Hyperdrive config, then the database. Each is read back (HTTP 404) before the command says it is gone. You confirm the database by name: set `DELETE_DATABASE=<the exact database name>`, or type the name on the terminal. The command reaches PlanetScale with `PLANETSCALE_SERVICE_TOKEN_ID`, `PLANETSCALE_SERVICE_TOKEN` and `PSCALE_ORG`. Use a token for this one remove, with database-level access on the one database: `read_database`, `read_branch` and `delete_database`. An organization access of `delete_databases` also works, but it covers every database of the organization, so do not give it. The database-level `delete_database` is not measured on a live account (see [Stop it](onboarding.md#get-planetscale-through-cloudflare) for what was measured). Do not use the token you made the database with: it has no delete access, and it must not get it.

If the removal stops part way (an error from Cloudflare, or a read-back that is not yet gone), the command still names the Hyperdrive config and the database with their hand commands and exits 3; a removal that throws before the data step deletes neither. With no token, no organization, or no confirmation, the database is **kept**, not skipped without a word: the command deletes the Hyperdrive config, prints `LEFT BEHIND: PlanetScale database <name>` with the hand command (`pscale database delete <name> --org <org>`), says the database keeps billing, and exits 3 (PARTIAL). A config that is not on PlanetScale is kept and named. `--keep-database` removes the site and leaves the Hyperdrive config and the database alone (the way out of a refusal). The PlanetScale delete call is unit-tested against a stand-in API and is not measured on a live account; the reads use the contract the repo path measured (pscale 0.360.0, 2026-12-08).

The same commands run with no clone as `npx pagefeather@0.8.0 site ... --edge cloudflare-wfp` (0.6.0 spells it `wfp site ...`; 0.4.x spells it `site ...`; 0.5.x keeps that as an alias), from version 0.4.2 with the data delete above. See [Onboarding, the npm package](onboarding.md#the-npm-package-no-clone) and its [limits](limits.md#the-npm-package-npx-pagefeather).

This CLI path is built and unit-tested, and measured on a live throwaway 2026-11-24 (results.md row "#782 update round-trip"). The reference path's update, with its snapshot and its rollback, stays `deploy/wfp/site update`.

## Where the detail is

- The design and the measured results: issue #35 and `docs/research/wfp.md`.
- The per-site and shared resources, and the day-one internals: `deploy/wfp/README.md`.
- The cost line: the top-level `README.md`.

## Update a standalone Worker

```sh
pagefeather site update blog
```

After the upload the command asks the site for one of each kind of static file,
and it reads the home page at `https://<name>.<subdomain>.workers.dev/` a number
of times. It follows no redirect and sends no token. The old version can still
answer for some time after an upload. On a Workers Free account (12 updates,
2026-12-29) it answered up to 72 seconds after the upload, and Cloudflare states
no limit. So the command does not stop with a good or unreadable result before
120 seconds after the upload. It stops to read the home page after about two and
a half minutes at most.
`check` in the output is one of these:

| `check` | Meaning | Exit status |
| --- | --- | --- |
| `passed` | The home page answered 2xx three times in a row, the last one 120 seconds or more after the upload, and the static files that were checked are correct. The check does not read which build answered, so it does not prove that the new build did. | 0 |
| `failed` | The home page answered 5xx, or a static file is wrong. | 1 |
| `not-checked` | No answer, a redirect, 401, 403, 404 or another status, or no `workers.dev` address. | 3 if the home page answered 2xx before the update. 0 if it did not. |

`homepage.httpStatusBefore` is the answer before the upload. If it was 5xx too,
a `failed` check does not show that the update is the cause. A site behind
Cloudflare Access, or with `workers.dev` off, gives `not-checked`. Open such a
site and see that it works.

The output also names the version that was live before the update
(`previousVersionId`) and the command that goes back to it (`rollback`). The
command does not run by itself. `rollback` is `null` when the version has no
usable id, or when the update changed the resource bindings (`site rollback`
refuses such a version). A rollback of the code does not roll back the database.
An update takes no copy of the database: take one before the update if you need
it (`site backup`, below).

## Recover a standalone Worker

For a SQLite site (`--kind wp`), the database export is one copy of the
database, and the site counts its tables in that same copy. So a visitor or cron
write during the backup does not fail it. A write that lands after the export is
not in the backup. A media upload or delete during the backup still fails it, so
stop media changes first. A site built by an older release sends no counts, and
any write during its backup can fail it: run `pagefeather site update <name>`
first. For a MySQL site (`--kind a`), a write during the dump can fail the
backup, so stop site writes and background jobs first. There is no command that
pauses writes. `--writes-paused` is required: it records that you did what your
site needs.

On a SQLite site, the export holds the site's PHP until the last line is read,
so other uncached requests wait and can answer 503
([Uncached requests can queue or fail](limits.md#uncached-requests-can-queue-or-fail-on-the-built-in-database-3668-3815)).

Run the npm command against the same Cloudflare account that owns the Worker. Use the token
file from `worker add --token-file` for SQLite. The directory must be new and
private to the operator. Copy the complete directory to storage you control.

```sh
pagefeather site backup blog --out blog.backup --writes-paused --token-file blog.token
pagefeather site check blog --backup
pagefeather site restore blog-recovered --from blog.backup --keep-source --token-file blog-recovered.token
pagefeather site rollback blog --version <version-id> --keep-data
```

Backup checks the database export and every R2 upload. The manifest records
hashes and sizes, and the site inspection record goes in the site's R2 bucket.
The same Cloudflare token writes that record. A `verified` result from
`worker doctor <name> --backup` reports the last check recorded in R2.
It does not check that the local directory still exists. The hashes are
stored with the data. They detect corruption but cannot prove that nobody
changed both the data and the manifest. Restore only from a trusted copy.

The Cloudflare token needs Workers reads and R2 object reads and writes for
backup. Restore needs standalone deployment and storage permissions. The backup
contains database data and files under `uploads/`. Site code and settings come
from the new Worker deployment. The database keeps its user accounts and any
absolute URLs already stored in content. Use your normal link migration to
rewrite those URLs.

For MySQL, install the Oracle `mysql` and `mysqldump` clients. Supply
`MYSQL_HOST`, `MYSQL_DATABASE`, `MYSQL_USER`, and `MYSQL_PASSWORD` through
your normal secret store, with `MYSQL_PORT` if it differs from 3306. Set
`MYSQL_SSL_CA` if the database's CA is outside the system trust bundle. The
host, port, and database must match the active Hyperdrive origin. Restore takes
`--hyperdrive <target-id> --placement <region|none>` and credentials for the
empty target database. Grant the restore user privileges only on that
database. Escape underscores in the database grant when MySQL interprets
them as wildcards. The CLI uses the direct MySQL connection and keeps the
source database and Hyperdrive configuration. It saves the standalone WordPress
tables and regenerates the object-cache versions table when enabled. Custom
database views, triggers, and routines require a provider backup.

The first npm format handles SQLite import records up to 1.5 MiB, database
exports up to 256 MiB, and REST media objects up to 300 MB each. The backup
refuses encrypted or explicitly content-encoded media objects.

If restore fails after provisioning, the CLI tries to disable the target's
workers.dev route. Check that the route is off. Inspect the target before
you discard anything. The Worker, R2 bucket and any KV namespace can remain.
For MySQL, run `pagefeather site remove <target>` to discard the Worker.
For SQLite, add `--delete-data` only if you can discard the target database.
Check the removal output for retained storage. Remove it only if unshared.

Worker removal leaves Hyperdrive and MySQL intact. An import can leave a
partly populated database. Use a fresh, empty target database and matching
Hyperdrive configuration for the next restore. Drop the partial schema
separately only after you confirm it is disposable and distinct from the
source. Use a new token file.

Rollback changes only the Worker deployment. It keeps the database and
media. It cannot reverse schema changes or Durable Object migrations.
