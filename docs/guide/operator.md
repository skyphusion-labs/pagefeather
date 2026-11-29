# Run WordPress sites on your own Workers for Platforms account

This is the day-one walkthrough for one operator who runs a couple of WordPress sites on their own Cloudflare Workers for Platforms account, every part as code (issue #35). It is not a hosting product or a sign-up flow: you run the commands, on your account. Each site is a `b-dosql` WordPress (PHP and its SQLite database in one Durable Object). The reference and its design are in `deploy/wfp/` and on issue #35.

**Names on this page.** The built-in database option is `b-dosql` in the engineering docs and commands, and the MySQL option is approach A.

**Plugins and themes:** you add them when you deploy, not in wp-admin. [How to add, update and remove them](plugins-and-themes.md).

## What you need

- A Cloudflare account on the **Workers for Platforms Paid** plan and the **Workers Paid** plan. A pagefeather Workers for Platforms account costs $30 a month for two or more sites. That is the Workers for Platforms Paid plan ($25) plus the Workers Paid plan ($5). The reference account runs both. The Workers for Platforms price includes 20 million requests, then $0.30 per million. It includes 60 million CPU ms, then $0.02 per million. It includes 1,000 namespace scripts, then $0.02 each. Another site at rest costs about $0, up to the 1,000 included scripts. Cloudflare's WfP pricing page does not say whether Workers Paid is strictly required, so plan for both. The full table is in [cost.md](cost.md).
- Your Cloudflare **account id**, exported as `ACCOUNT_ID`. Every command below uses it.
- Node and Wrangler (4.107.0 or later), and this repository.
- Terraform (1.5 or later).
- A Cloudflare **API token** with edit on: Workers Scripts, Workers KV, Workers for Platforms and R2. It does not need API Tokens: the short-lived keys that empty a bucket and put an import's uploads are R2 temporary credentials made from this token (#273), so the token can itself be made through the API. It is exported as `CLOUDFLARE_API_TOKEN`.
- Optional, recommended: keep the Terraform state in R2 (so it survives your shell). Set `WFP_STATE=r2` and the R2 state bucket's S3 key in `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`. Without it the state is local to the clone.

Nothing is configured in the dashboard; everything below is a command.

## Day one: an empty account to a couple of sites

You supply your account and a site list. The sites stay up; nothing here tears them down.

```sh
export CLOUDFLARE_API_TOKEN=...
export ACCOUNT_ID=<your Cloudflare account id>
export SITES="shop blog"            # your site names; the default is "one two"
# optional: export WFP_STATE=r2 AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=...
# optional: export CACHE_PROBE=0    # skip the Workers Cache measurement probe
./deploy/wfp/up.sh
```

`up.sh` builds `b-dosql` once, then makes the shared pieces (the dispatch namespace, the KV site map, the outbound Worker) and each site in `SITES`. It prints each site's address, `https://wp-<name>.<your-subdomain>.workers.dev`, and leaves them running. Each site installs WordPress on first boot; the admin user is `admin` and its password is a Terraform output:

```sh
( cd deploy/wfp/terraform/site && terraform workspace select shop && terraform output -raw admin_password )
```

Open a site's address, log in at `/wp-login.php`, and it is a working WordPress with WooCommerce available.

## Add or remove a site

```sh
./deploy/wfp/site add news       # one command; refuses if any part of "news" already exists
./deploy/wfp/site remove blog    # one command; verifies every part is gone
./deploy/wfp/site list           # the sites you have
```

Adding or removing a site changes no other site. The removal is verified like a teardown: the script is gone, the bucket emptied and deleted, the map entry removed.

## Update a site, with a way back

```sh
./deploy/wfp/site update shop    # one site
./deploy/wfp/site update --all   # every site, one at a time, stopping at the first failure
```

An update re-uploads the site with the current build; the site's data (its SQLite) is kept. Before it changes anything it snapshots the data to R2, and it verifies the new version is live before declaring success. If the verify fails it rolls back: it restores the data from the snapshot (a rollback drops any write made since the snapshot) and re-deploys the code that was live, from the rollback artifact it keeps in the site's own R2 bucket (`_build/artifact/<build id>.tar.gz`, #466). With no artifact of the live build, it restores the data only and says to deploy the old build by hand. If the data restore itself fails after its retries, the command exits 3, marks the site, and prints the command that restores it (`deploy/wfp/site restore <name>`); until that runs, `site update` refuses the site (#515). The only interruption is a one-second cold boot of the next request; the address never stops resolving.

## What is isolated

Each site has its own user Worker, its own Durable Object and data, its own R2 media bucket, its own secrets, and its own per-call CPU and subrequest limits. One site cannot read another's bucket, object or secrets. `deploy/wfp/bindings.py` checks after every upload that each script binds only its own resources.

## Pageview analytics (opt-in)

Each site can record its own pageviews to a Cloudflare Analytics Engine dataset. This is privacy friendly: there is no cookie, no IP address, no user agent and no query string, so there is no need for a cookie banner and no GA plugin. It is server side and operator facing. It is not a public feed and not a billing plane.

It is OFF by default, because the writes are metered and analytics has a privacy cost. Turn it on when you add or update a site by setting `WP_ANALYTICS`:

```sh
export WP_ANALYTICS=on
./deploy/wfp/site add news        # or: ./deploy/wfp/site update news
```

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

The addresses above are on `workers.dev`, which needs no domain. To give the sites custom hostnames (`<site>.<your-zone>`) instead, run the deployment in phase B: set `WFP_CUSTOM_DOMAIN=1` and `WFP_SUBDOMAIN` to a zone you have routed on this account, before `up.sh`.

```sh
export WFP_CUSTOM_DOMAIN=1
export WFP_SUBDOMAIN=sites.your-domain.com
SITES="shop blog" ./deploy/wfp/up.sh
```

Every site then gets `<name>.sites.your-domain.com`, routed by one shared dispatcher, each with its own certificate (the first deploy waits while Cloudflare issues it). Phase B is proven end to end (issue #138, closed).

To add another custom-hostname site to a phase B deployment later, carry the same two variables on `site add`:

```sh
WFP_CUSTOM_DOMAIN=1 WFP_SUBDOMAIN=sites.your-domain.com ./deploy/wfp/site add news
```

## Known limit: one phase for the whole deployment

The phase (A `workers.dev`, or B custom hostnames) is chosen once, at `up.sh`, for every site in the deployment. `up.sh` stands up the one shared dispatcher only in phase B, and a per-site `site add` does not stand it up, so phase A and phase B sites cannot be mixed cleanly in the same deployment: pick one phase for all of a deployment's sites. Two sites on `workers.dev` (phase A) or two on custom hostnames (phase B) both work today; a mixed deployment does not.

## Tear it all down

Your sites stay up until you remove them. To take the whole deployment down:

```sh
./deploy/wfp/down.sh             # removes every site and the shared pieces, checking each is gone
```

## If a command stops

- A new `workers.dev` name or a new KV namespace can refuse the first request or write for a few seconds (a transient Cloudflare API error); the scripts retry the small deploys and wait for the site to answer, so a single transient does not fail a run. If `site` or `cross` refuses with "setup not green", the shared setup did not finish: run `up.sh` again and check it exits 0.
- Every command checks the live state through the API, not just its own exit code, so a half-finished step is caught rather than assumed done.

## Lost the admin password?

`/_install` sets the admin password only when the site is new. This sets a password on a site that is already installed. It calls WordPress's own password function. The same request works on these sites and on the MySQL option, because both run `/_install`.

The spike token is the Terraform output `spike_token`, beside `admin_password` above. On a single site it is `terraform output -raw spike_token` in `deploy/terraform`. Put the token and the new password in the environment. Do not type them in the command, and do not put them in the URL. The password must be at least 12 characters. The user is `admin` unless you set `ADMIN_USER` to another login.

```sh
curl -sS -m 60 -X POST -K <(printf 'header = "x-spike-token: %s"\nheader = "x-admin-password: %s"\nheader = "x-admin-user: %s"\n' "$SPIKE_TOKEN" "$ADMIN_PASSWORD" "${ADMIN_USER:-admin}") "https://wp-shop.<your-subdomain>.workers.dev/_admin-password"
```

A good answer is `{"ok":true,"user":"admin"}`. No token, or a wrong token, is refused.

## The operator token: rotate it, watch it, switch the data routes off (#1521)

Each site has one operator token (`SPIKE_TOKEN`, the Terraform output `spike_token`). With it, `/_dbexport` reads the whole database, and `/_dbimport` or `/_sqlimport` replaces it. Anyone who holds it can copy or wipe the site, so treat a leak as a data breach. There are three controls.

**Rotate it.** For a site that `deploy/deploy.sh` made, from the machine that holds its Terraform state:

```sh
export CLOUDFLARE_API_TOKEN=... ACCOUNT_ID=...
NAME=my-site SITE_ORIGIN=https://my-site.<your-subdomain>.workers.dev ./deploy/rotate-token.sh
```

It makes a new token in the state, pushes it as the Worker's `SPIKE_TOKEN` secret (a new version; no code deploy), and reads back from outside that the new token answers 200 and the old one 403 on `/_build`. It prints neither token. If the push fails after the state changed, run it again with `PUSH_ONLY=1`. Any request with the old token fails as soon as the new version serves. The read back stops at the first answer pair (new 200, old 403), from the machine that runs the script; it shows that the new version serves there, not in every location, so give the new version a minute before you rely on it. Do this for each site, for example in a loop over the names. **Not covered:** `deploy/wfp` sites keep their token in that tool's state; they have no rotation command yet.

**Watch it.** Each destructive call writes one log line, `@event operator-call {...}`: its kind (`export` or `import`; a restore is an import), the route, the method, whether `replace=1` or `append=1` was set, and the outcome (`allowed` or `refused`). It holds no SQL, cookie, header or body, and no address (the token names no one; the platform's request log has the caller's address). The event is written only when the site's Workers Logs are on: it needs `OBSERVABILITY=1` (events only) or `full`. With `OBSERVABILITY=0`, the default, the line is not kept anywhere, and a refused or allowed call leaves no trace. Search your Workers Logs for `operator-call`. A request with a wrong token gets 403 and no event.

**Switch the data routes off.** `OPERATOR_DATA_ROUTES=off` (a recorded setting, like the others; unset or `on` leaves the routes as they are, and that is the default because the deploy, update and restore tools use them) makes `/_dbexport`, `/_mysqlexport`, `/_dbimport` and `/_sqlimport` answer **403** `operator-data-routes-off`, and logs each refusal. Any value but `on` or `off` stops the deploy. To import, to update with a rollback point, or to restore, set it back to `on`, redeploy, do the work, and turn it off again. The switch does not touch the scheduled snapshot (its own key) or the page routes. **It does not make the token harmless.** With the routes off, the token still opens `/_admin-password` (it sets an admin password and writes no event), `/_install`, and `/_pf/wp-cli` when that endpoint is on. Treat a leaked token as a breach and rotate it.

**Not on `deploy/wfp`.** `OPERATOR_DATA_ROUTES` works for sites made by `deploy/deploy.sh` only. `deploy/wfp` (kind a and b-dosql) does not record it, so it refuses the variable with a message instead of dropping it: an update without the variable would turn the routes back on with no warning. Rendering it for a kind a site is tracked in #1539.

Limits: the token is still one static secret with no rate limit on wrong guesses, and the Terraform state holds every site's token in plain text (so who reads the state, reads the token). Those are tracked in the threat model (#1519, T1 and T18).

## A SaaS-zone site (the provisioning CLI)

The commands above are `deploy/wfp/site`. They manage a site that has a Terraform workspace. A site made on a SaaS zone (`WFP_SAAS_ZONE_ID` set) has no workspace. Use `deploy/provision/cli.mjs` for that site. With no SaaS zone, that CLI refuses and names `deploy/wfp/site`.

```sh
node deploy/provision/cli.mjs update blog
node deploy/provision/cli.mjs remove blog                 # deletes nothing; exits non-zero
node deploy/provision/cli.mjs remove blog --delete-data   # removes the site, including its database and media
```

`update` re-uploads the user Worker from the bundle directory you set (`BDOSQL_BUNDLE_DIR`, or `A_BUNDLE_DIR` for approach A). It keeps the bindings that are live now, and it keeps the secret names. It does not send the secret values again. It does not send a migrations block, so the database inside the Durable Object stays. It refuses when that Worker is not in the namespace. It does not snapshot the database, and it does not roll back a bad upload. An approach A site also needs `--placement <aws|gcp|azure>:<region>`, so the upload does not leave the Worker unplaced. `--placement none` is refused. The compatibility date and the compatibility flags come from the live script (its script details), not from the bundle on disk. `--compat-date <YYYY-MM-DD>` and `--compat-flags <a,b>` change them on purpose, and the command prints the old and new values.

`remove` without `--delete-data` deletes nothing. It prints the parts, names the data it kept (the site code, which holds the database, and the media bucket), and exits non-zero. With `--delete-data` it removes the custom hostname, the DNS record, the user Worker (and the database in it), the cache namespace, the email queues, the search index, the media bucket, and the site-map entry last. The Analytics Engine dataset has no delete, so it stays. A name that is not in the site map is refused before any delete.

This CLI path is built and unit-tested, and measured on a live throwaway 2026-11-24 (results.md row "#782 update round-trip"). The reference path's update, with its snapshot and its rollback, stays `deploy/wfp/site update`.

## Where the detail is

- The design and the measured results: issue #35 and `docs/wfp.md`.
- The per-site and shared resources, and the day-one internals: `deploy/wfp/README.md`.
- The cost line: the top-level `README.md`.
