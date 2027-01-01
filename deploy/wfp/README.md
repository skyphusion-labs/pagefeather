# deploy/wfp: WordPress sites on Workers for Platforms

A reference deployment for one operator with a couple of sites on their own Workers for Platforms account (issue #35). Each site is a `b-dosql` WordPress (PHP and its SQLite database in one Durable Object) as a user Worker in a dispatch namespace. Every resource comes from this directory. Terraform makes the data plane. The Workers are uploaded from the Wrangler configs that `lib.sh` `render_user` builds. For b-dosql, that call is thin: `deploy/provision/wrangler-toml.mjs` emits the TOML (#328 PR 2).

The design is on issue #35 (the slice 1 comment): one origin per site, never a path prefix. The capability findings are in `docs/research/wfp.md`.

New to this? The day-one walkthrough for an operator is [docs/guide/operator.md](../../docs/guide/operator.md).

## What it makes

| | Per site `<name>` | Shared |
| --- | --- | --- |
| Workers | the user Worker `site-<name>` in the namespace; its dispatcher `wp-<name>` on `workers.dev` (phase A), or the one dispatcher `wp-dispatch` with a Custom Domain per site (phase B, #138) | the outbound Worker `wp-wfp-outbound`; the account's purge budget `pf-purge-budget` (#699) |
| Data | its Durable Object and SQLite (made with the script); the media bucket `wp-wfp-<name>-media` | the site map, KV `wp-wfp-sites` |
| Secrets | `WP_SALT`, `SPIKE_TOKEN` (script secrets), `ADMIN_PASSWORD` (Terraform output) | the operator's API token |
| Limits | `cpuMs` and `subRequests` in its site map entry | |
| Address | `https://wp-<name>.<subdomain>.workers.dev` (phase A), or `https://<name>.<WFP_SUBDOMAIN>` (phase B) | the dispatch namespace `wp-wfp` |

Every dispatcher copy is the same script and the same config, and only the name differs (`tests/render-test.sh`; `check.py` compares the deployed script hashes). A copy maps the request's own hostname through the site map:

- a host with no entry gets `404` with `x-wfp-error: no-site`;
- an entry whose script is not deployed gets `404` with `x-wfp-error: not-deployed`.

## Day one

```sh
export CLOUDFLARE_API_TOKEN=...   # the deploy token: see "The deploy token" below. No API Tokens permission (#273)
export ACCOUNT_ID=...             # your Cloudflare account id. No default: every tool stops with exit 2 without it
# Optional, both or neither: a SaaS home zone you own (see "Limits: what edge security this installs" below).
# export WFP_SAAS_ZONE_ID=...  WFP_SAAS_FALLBACK=fallback.your-zone.example
# A test site never goes on the account this file sets (docs/runbooks/test-sites.md). The Skyphusion reference deploy sets its own ACCOUNT_ID, WFP_ZONE_ID, WFP_SUBDOMAIN, WFP_SAAS_ZONE_ID and WFP_SAAS_FALLBACK with:  . deploy/wfp/reference.env
# Nothing else in deploy/wfp names a Skyphusion account, zone or subdomain, and no value above has a default (#1889).
./deploy/wfp/up.sh                # SITES="one two" by default
./deploy/wfp/down.sh              # removes all of it; every step is checked against the API (a SaaS home in the state needs WFP_SAAS_DOWN=<zone id>, see Limits)
```

**Stack names and overrides.** Default names include the dispatch namespace `wp-wfp`, the outbound Worker `wp-wfp-outbound`, the site map (a KV namespace) `wp-wfp-sites`, the purge budget Worker `pf-purge-budget`, the stale-entry probe `wp-probe`, and for each site `<name>` the dispatcher `wp-<name>`, the user Worker `site-<name>` and the media bucket `wp-wfp-<name>-media`. For an account that holds another stack, set `NAMESPACE` (the dispatch namespace), `WFP_OUTBOUND` (the outbound Worker) and `WFP_SITEMAP_TITLE` (the site map title). `WFP_OUTBOUND` and `WFP_SITEMAP_TITLE` must be a lower case name of 3 to 52 characters (a-z, 0-9, hyphen); a bad value stops the command with exit 2 before any write (`deploy/wfp/lib.sh`, the block that starts "cf1209"). Set the same values for every command of that stack: `up.sh`, `site` and `down.sh`. A `down.sh` run with other values looks for the default names, not your stack.

Set `WFP_PROBE=wp-wfp-probe-<stack>` to give the stale-entry probe a separate name. Use the same value for `up.sh` and `down.sh`. By default it is `wp-probe`.

Known limit: `pf-purge-budget`, the `wp-` and `site-` prefixes and the media bucket pattern have no override. On an account that holds another pagefeather stack, they are the same names, so the two stacks collide on them. `pf-purge-budget` is one per account by design. This needs a code change; it is tracked in [#2226](https://github.com/skyphusion-labs/pagefeather/issues/2226).

A Worker configured with `tail_consumers` can send unredacted events to another Worker. The query-string redaction for Workers Logs does not cover that stream. The deploy warns when the selected configuration names a tail consumer (#1951).

On a `b-dosql` site (not kind a), a start or a stop of `wrangler tail` can replace the running PHP object. Read [the warning](../README.md#before-you-start-wrangler-tail-on-a-live-site) before you start one.

`up.sh` (day one; afterwards `site add` and `site remove` change one site at a time):
1. builds `b-dosql` once (`runtime`);
2. applies `terraform/shared` (the namespace and the site map). **With a SaaS zone set (phase A too, #1976) this is in stages, because Cloudflare refuses a `*/*` route to a Worker that does not exist (HTTP 400, code 10019) and the dispatcher `wp-dispatch` needs the site map id and the outbound Worker:** stage 1 applies only the namespace and the site map (a `-target` pair, read by the same no-delete guard); then the outbound Worker and `wp-dispatch` are deployed, once (phase B does not deploy it again); then the full apply makes the fallback record, the rulesets and last the route (#1907). Stage 1 is skipped when the state already holds the namespace and the site map (a rerun, or a state made before #1889 whose five SaaS resources sit at un-indexed addresses: a `-target` call fails on those, and the full apply records the moves); a state that cannot be read stops `up.sh` with exit 2 before any write. With no SaaS zone it is one apply and the order below is unchanged;
3. deploys the outbound Worker (before the dispatcher, whose config binds it, when a SaaS zone is set);
4. deploys the account's purge budget `pf-purge-budget` when it is absent (see below);
5. runs `site.sh up <name>` for each site;
6. makes the stale-entry probe with the name in `WFP_PROBE`;
7. runs `check.py`, which prints its record and writes it to a private temp file outside the clone (the last line names it), so a plain `up.sh` leaves the clone clean (#1933). To keep the record as `day1-<time>.json` in a directory, set `RESULTS_DIR=<dir>` (for a research record, `deploy/wfp/results`).

Over a site that was applied before, `site.sh up <name>` (and so `up.sh`) keeps the hostname, Custom Domain, zone and kind that its Terraform workspace records (#5141). It does not move a site. It refuses with exit 2 and changes nothing when the run asks for `WFP_CUSTOM_DOMAIN=1` and the site has no Custom Domain, or when the run asks for the other kind. A kind a site needs `deploy/wfp/site update`.

A first apply that failed can record the hostname and the Hyperdrive id of a site that is not complete. To finish it, run the command again with the same settings. `site.sh up` refuses with exit 2 when a Custom Domain site is run again without `WFP_CUSTOM_DOMAIN=1`, and when a kind a site is run again without `SITE_KIND=a`.

**An up over a site that has a build (#5208).** `site.sh up` uploads the build that is in `runtime/build`. Over a site whose entry has a `config_hash`, it first runs the same inputs check as `site update`, and refuses with exit 2 before any change of that site: a plain build over a content build or over the mark of a content upload, or a staged build that does not prime a live WooCommerce. `up.sh` runs `site.sh up` after the shared part, so with `up.sh` the shared part is already applied when this content refusal comes. The OPcache of the staged build proves the priming (#5225): the WooCommerce files in `build/opcache.zip` and in the packs of its build ID must reach the floor of `runtime/opcache-check.py`. The build ID proves nothing (a failed `opcache.sh` leaves a `-wooprimed` ID), and `WOO_ACTIVE` at the `up` does not change a staged build. When the Store API of a down site does not answer, set `WOO_ACTIVE=0` or `1`; `1` also needs a primed build. A site with no `config_hash` (a first apply or upload that did not finish) is refused only when a plain build would replace a recorded or live content build. `ALLOW_PLAIN_BUILD=1` allows the plain build. Every staged build must also reach the total floor of that script: `up`, `site add` and a `BUILD=0` update refuse an empty, missing or unreadable cache. `up.sh` with sites checks this before the shared part. Limit: the content check reads the suffix of the build ID, so a content build with a hand-set `BUILD_ID_OVERRIDE` counts as plain.

`site.sh up <name>` keeps the order that the site map's caching needs (KV can take 60 s or more, and it caches "absent"):
1. the site's Terraform workspace (its bucket, its secrets, its map entry);
2. the user Worker;
3. the dispatcher, which is its hostname;
4. a wait, then the install.

Before the install, `site.sh up` waits for the site to answer from its own user Worker. A platform 404, or the dispatcher's `no-site` or `not-deployed`, means "not yet": on 2026-11-06 a new namespace script was "not deployed" for a moment after its upload. Before the workspace, `site.sh up` waits until the site map accepts a test write. A new KV namespace can refuse writes for a while: on 2026-11-06 it answered 404 code 10013 right after it was made.

`site.sh down` goes the other way: the hostname, the user Worker, then the bucket and the workspace.
- The user Worker counts as gone when the namespace list no longer has it. A deleted script's single GET can still answer 200, with an empty record.
- The bucket is emptied with a short-lived key that can reach only that bucket. The key is made with `-target` and depends on nothing, so a down never creates anything.

Options:
- `SITES`;
- `BUILD=0` (use the build that is there). On `site update` it also needs `BUILD_ID=<the staged build id>` (the id in `runtime/build/build-id.js`), or the update is refused before any change, and `site update --all` with `BUILD=0` is refused (#1670). With `BUILD=0`, the staged build ID decides whether the update has content inputs (a `-c<8 hex>` suffix) and its OPcache decides whether it primes WooCommerce, not the variables of the run (#5215, #5225);
- `WFP_STATE=r2` (requires Terraform 1.10 or later for state locking in the R2 state bucket `wp-on-cf-tfstate`, with `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`);
- `CHECK=0`;
- `SITE_WAIT` (seconds to wait for a new site, default 300; 1800 with `WFP_CUSTOM_DOMAIN=1`).


## The deploy token

`CLOUDFLARE_API_TOKEN` is one account token. It needs no API Tokens permission (#273), so it can be made through the API.

**Measured 2026-11-14** (the #512 live proof on the throwaway pf512, main `48bdc2a`, wrangler 4.107.0, run by the lead): `site add` (146 s) and `site remove` (29 s) ran to the end with a token that had exactly these groups and no API Tokens permission: Account Settings Read, Vectorize Write, Workers AI Read, Workers KV Storage Write, Workers R2 Storage Write, Workers Scripts Write. So that set was enough for the site commands. It does not show that each group is needed.

**Measured 2026-12-30** (#4758, paid account, workers.dev only, search off): a kind a site ran `up.sh`, `site add` (v0.8.0 code), `update`, `export`, `import`, `remove` and `down.sh` to the end with a token that had only Workers Scripts Write, Workers KV Storage Write, Workers R2 Storage Write, Hyperdrive Write and Workers AI Read: no Account Settings Read, no Vectorize group and no SSL and Certificates group. `site add` and `site remove` printed `could not check search: HTTP 403 (the token has no Vectorize Read)` and went on. A `b-dosql` site, a site with search on and a zone were not in the run.

**Measured 2026-12-30** (#5126, paid test account, workers.dev only, search off). Each token had only the groups named here:

- `b-dosql` site, Workers Scripts Write, Workers KV Storage Write and Workers R2 Storage Write: `up.sh`, `site add` (v0.8.0 code), `update`, `export`, `import`, `list`, `remove` and `down.sh` ran to the end. `site restore` was not run (no snapshot key was passed), so it is not proven.
- kind a site, the same three groups and Hyperdrive Write: the same commands except `restore`, and a second site with `add`, `update`, `import` from a dump, `update` and `remove`.

**For the site commands** (`site add`, `update`, `remove`, `import`, `restore`, `list`), on the account. This table uses the API group names (`Write`). The dashboard calls the same groups **Edit**. The account's permission group list (`GET /accounts/{id}/tokens/permission_groups`) lists them as **Write**: Workers Scripts Edit is the group `Workers Scripts Write`. The other pages use the dashboard names. Other token lists: [Start here](../../docs/guide/start-here.md#step-1-set-up-cloudflare-in-your-browser) (b-dosql), [Start here: MySQL](../../docs/guide/start-here-mysql.md#step-1-set-up-cloudflare-in-your-browser) and the [npm package](../../docs/guide/onboarding.md#the-npm-package-no-clone).

| Permission | Why (the code that needs it) | Status |
| --- | --- | --- |
| Workers Scripts Write | the user Worker in the dispatch namespace and the dispatcher (`wrangler deploy`, `/workers/dispatch/namespaces`, `/workers/scripts`), `/workers/subdomain`, and the script settings for the log redaction (`obs_settings.py`) | in the measured set |
| Workers KV Storage Write | the site map entry (`terraform/site`, `cloudflare_workers_kv`; `lib.sh entry_build` reads it) | in the measured set |
| Workers R2 Storage Write | the media bucket (`cloudflare_r2_bucket`), the snapshots, the recorded inputs and the rollback artifacts (S3 keys derived from this token, `snapshot.py`), and the parent of the temporary bucket credentials (`r2_temp.py`) | in the measured set |
| Vectorize Read (optional with search off) | `site add` and `site remove` read the site's search index for its footprint (`lib.sh site_footprint`) | not needed with search off (#1785, measured 2026-12-30 on kind a and `b-dosql`): a 403 is printed, the command goes on, and `site remove` says that the search index was NOT checked. That it is needed with search on is by the code, not measured |
| Vectorize Write | with `WP_VECTORIZE_SEARCH=1`, the per-site index is made and deleted (`ensure_search_index`, `remove_search_index`) | not needed with search off (2026-12-30, `b-dosql` and kind a); that search on needs it is by the code, not measured |
| Workers AI Read | with `WP_VECTORIZE_SEARCH=1`, the site's `AI` binding for the embeddings | not needed with search off (2026-12-30, `b-dosql` and kind a); that search on needs it is by the code, not measured |
| Hyperdrive Edit | kind a sites only (`site add`, `site remove`); a `b-dosql` site needs no Hyperdrive permission (below) | in the 2026-12-30 kind a set; that kind a needs it is by the code, not measured (no run without it) |
| SSL and Certificates Read | kind a sites only, and only when you set `MYSQL_CA_CERTIFICATE_ID`: the create of the Hyperdrive config reads that certificate | without it the create is refused (HTTP 403, `SSL Read permission is required`), measured in 2026-12 by a box job (`tools/box/jobs/mr1214-latency`) |
| Account Settings Read | no call in deploy/wfp was traced to it (`tokens/verify` needs no permission) | not needed for kind a or `b-dosql` (2026-12-30) |

A `b-dosql` site needs no Hyperdrive permission: it has no Hyperdrive config, so `site remove` does not require Hyperdrive Read for it (#1590). When the token is refused the Hyperdrive list (HTTP 403) and the site's workspace is known to be `b-dosql`, the step prints "not read" and goes on. For a kind a site, or a site with no workspace (a failed kind a add), the read still fails closed. Kind a sites need Hyperdrive Edit (by the code, not measured).

With `WFP_CUSTOM_DOMAIN=1` (phase B, CR gated), the site's Custom Domain also needs, on that zone: Workers Routes Edit and DNS Edit. Not measured.

**For `up.sh` and `down.sh` (the shared pieces, `terraform/shared`)**: the dispatch namespace and the site map namespace (Workers Scripts and Workers KV Storage, above), and nothing on any zone. **Only when you set a SaaS zone** (`WFP_SAAS_ZONE_ID`, below), the token also needs, on that zone: Zone WAF Edit (the managed, custom and rate-limit rulesets, `waf.tf`), Workers Routes Edit and DNS Edit (`saas-home.tf`), and SSL and Certificates Edit (the zone fallback origin, `saas-home.tf`, #1975; `up.sh` reads the custom hostnames first, which needs SSL and Certificates Read, so a token without it is refused with that name, never read as "SaaS off"). **Cloudflare for SaaS must be on for that zone first** (a zone setting, not a plan tier): without it the `*/*` Worker route is refused (HTTP 400, code 100327). Enable it in the dashboard (Custom Hostnames, Enable; non-Enterprise zones enter payment details), steps at https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/start/enable/. Cost per the plans page (https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/plans/): 100 custom hostnames are included on Free, then $0.10 each per month; other plans were not measured here, read that page. `up.sh` checks it before any write (`GET /zones/<id>/custom_hostnames?per_page=1`, exit 2 if off, unreadable or unexpected; the ON answer was measured live 2026-12-08, the OFF answer is from the docs, live check pending). The stack also sets the zone fallback origin to `WFP_SAAS_FALLBACK` (a Pro zone's plan gains this one resource). `up.sh` reads the zone's plan first and asks only for what that plan allows (the table in "The WAF rules by zone plan", below). The managed ruleset and a second rate-limit rule need a Pro or higher zone; a Free zone answers HTTP 400 (not 403) to them, so the Free tier does not ask for them. With `access_enabled`, Access: Apps and Policies Edit (`access.tf`). These are named from the Terraform resources and are not measured with a scoped token.

**The optional admin gate (`access.tf`, #246, #1700).** With `access_enabled`, Cloudflare Access gates `/wp-admin`, `/wp-admin/*` and `/wp-login.php` for one hostname (`tenant_hostname`), and the site's own Worker checks too. Set `access_team` (the label before `.cloudflareaccess.com`) with it. `site.sh up` and `site update` then pass the application's audience and the team name to the user Worker as the plain vars `ACCESS_AUD` and `ACCESS_TEAM`, only for the site served at `tenant_hostname`, compared in lower case without a last dot (a value you export wins; one of the two alone, or a malformed one, stops the command before any change). `site update`, and `site.sh up` on a site that exists, refuse to remove the two vars from a live site unless `DROP_SETTINGS="ACCESS_AUD ACCESS_TEAM"` says that you mean it. `site.sh up` reads the live bindings on each run, and stops before any change when that read fails; only the answer that the Worker does not exist lets a new site go on. `tenant_hostname` must be one plain hostname: a wildcard or a path stops `site add`, `site update` and `site.sh up`. Both commands read the shared Terraform outputs once. They stop before any change when that read fails or the answer is not a JSON object, and when there is an audience but the team or the hostname is missing, or one of the three is malformed (exit 2). To repair that, set the Access values, run `deploy/wfp/up.sh` again to apply the shared stack, then repeat the command (a state applied before the team and hostname outputs existed holds the audience only). No audience means the gate is off. With those set the Worker (`runtime/access-gate.mjs`): (1) refuses with 400 any path that would run `wp-login.php` or a file under `wp-admin/` unless it is spelled the one way Access matches (no percent-encoding, doubled slash, dot segment, backslash, trailing dot or slash, upper case, or tail after a `.php` name); (2) verifies the Access token (the `Cf-Access-Jwt-Assertion` header, else the `CF_Authorization` cookie): signature against the team certs, the audience, the expiry. A miss is 403 before PHP, on any hostname that reaches the site. The two paths `admin_bypass_paths` leaves open (`wp-admin/admin-ajax.php`, `wp-admin/admin-post.php`) need no token; the variable accepts only those two, because the Worker mirrors them. REST (`/wp-json/*`, including application-password requests), cron, `/xmlrpc.php` (its own `XMLRPC` switch, now read with the same path reading) and Woo callbacks are outside the token check, as before. With `access_enabled` off no token is read. The path check (1) holds with the gate off too. **Limits:** a gate that is on but missing one var refuses every admin request; the certs are cached up to an hour (the `max-age` of the certs response, capped at a day); a token with a key id the cache lacks makes one refetch, at most once a minute. Gating `wp-login.php` also closes core flows that use it for the public: password-protected posts, privacy-request confirmation links, the core set-password link and core logout links. WooCommerce `/my-account/` flows are not affected.


## Limits: what edge security this installs (#1889)

The shared stack makes a zone-level WAF only when you name a SaaS home zone: `WFP_SAAS_ZONE_ID` (32 lower-case hex) and `WFP_SAAS_FALLBACK` (a lower-case DNS name inside that zone), both or neither. Set, it makes the `*/*` route to `wp-dispatch`, the fallback AAAA record, and three rulesets (managed, custom, rate limit) on that zone, and it takes the zone for nothing else: use a zone that serves no other site, because the route sends every hostname on it to the dispatcher, and never import a ruleset that holds your own rules, because the apply would replace them. Unset, empty and blank all mean off, and `up.sh` ends with `WAF: no SaaS zone set: this deploy installed NO WAF or rate-limit rules`. Set, its last line says how many of the 3 rulesets Terraform holds. A value that is not 32 lower-case hex, a zone without its fallback hostname, or a fallback hostname without its zone is exit 2 before any write.

**What this does not cover, whatever you set:**

- A site on `workers.dev` (phase A) cannot have a zone WAF: `workers.dev` is not your zone. Nothing here protects a phase A site.
- Phase B on your own zone (`WFP_ZONE_ID`) gets nothing from these rulesets: they go only on the SaaS zone.
- Without a SaaS zone: no managed WordPress rules, no `wp-login.php` challenge, no `xmlrpc.php` flood block, and no block of the probe paths (`wp-config.php`, `.env`, `/.git/`, PHP under `/wp-content/uploads/`). The dispatcher has none of these rules itself.
- With a SaaS zone the rate-limit ruleset holds two rules on Pro and up and ONE on Free (each plan's limit), and the rulesets cover only what `waf.tf` lists. A Free zone has no managed WordPress rules.

**`up.sh` checks the SaaS zone first (#1904).** When `WFP_SAAS_ZONE_ID` is set it reads `GET /zones/<id>` before the build and any write, and stops with exit 2, printing both values, unless the answer is HTTP 200, the zone's account is exactly `ACCOUNT_ID`, and `WFP_SAAS_FALLBACK` ends with `.` plus the zone name (the dot is part of the compare, so `evilzone.example` is not inside `zone.example`, and the zone apex itself is refused). A non-200, a body that cannot be read, or no answer is never a skip. The same read gives the zone's plan (`result.plan.legacy_id`, #1899): `free` is the Free tier, `pro`, `business` and `enterprise` are the Pro tier, and any other value (`lite` is one, not measured) or none is exit 2 before any write, never a guess and never a silent Pro. `down.sh` does not run it. The token needs Zone Read on that zone.

**`up.sh` never deletes on the shared stack.** It plans to a file, reads the plan as JSON, stops with exit 2 and the list of addresses if any resource change holds a delete (a replace does), and applies that same plan file. So running it on a state that holds the SaaS zone resources without `WFP_SAAS_ZONE_ID` and `WFP_SAAS_FALLBACK` is refused, not applied. `down.sh` runs `terraform destroy` on the whole shared stack, so it asks first (#1908). Before it removes any site it reads the shared STATE (`terraform show -json`), not your inputs. If the state holds anything besides the dispatch namespace and the site map (the SaaS route, record and rulesets, the Access resources, any other type), it prints every resource that would go, removes nothing, and exits 2. To remove them on purpose, run it again with `WFP_SAAS_DOWN=<the zone id in the state>` (several zones: all of them, comma separated; when no resource holds a zone id, the account id the state holds for them; resources that hold neither are refused with no way to confirm, remove them by hand). `WFP_SAAS_ZONE_ID` is not the confirm, and `deploy/wfp/reference.env` never sets it. A state that cannot be read stops it with exit 2 before any removal. There is no prompt, so a script or CI never hangs on one. The destroy and the refresh act on the zone recorded in the state, not on the zone named in this run.

## The WAF rules by zone plan (#1899)

`up.sh` reads the SaaS zone's plan before it writes anything (`GET /zones/<id>`, `plan.legacy_id`, the same read as the check above) and passes the tier to `terraform/shared` (`saas_zone_plan`, `free` or `pro`). It prints the tier and one line for every rule that tier skips, changes or adds. A Pro zone gets the rules it always had.

The live proof of these rules on a Pro zone, and of the moves between plans, is the runbook [docs/runbooks/wfp-pro-waf-proof.md](../../docs/runbooks/wfp-pro-waf-proof.md). It has not been run yet.

A Free zone answers HTTP **400**, not 403, to what it is not entitled to. Measured 2026-12-08 on a Free zone, on main `8282944`, the shared apply with all three rulesets:

- the managed ruleset: HTTP 400, `'efb7b8c949ac4650a09736fc376e9aee' is not allowed for id because not entitled to execute this managed ruleset`
- the rate-limit ruleset with 2 rules: HTTP 400, code 50001, `exceeded the maximum number of rules in the phase http_ratelimit: 2 out of 1`

The custom ruleset (2 rules) and the fallback DNS record were made, and the `*/*` route was not, because it waits for all the rulesets (`depends_on`, #1907). That is why the Free tier does not ask for those two.

| Rule | Free | Pro, Business, Enterprise (tier `pro`) |
| --- | --- | --- |
| Managed ruleset (Cloudflare Managed, WordPress rules on) | not made (HTTP 400, not entitled) | made |
| Custom: block probe paths (`wp-config.php`, `/.env`, `/.git/`, PHP in uploads) | made | made |
| Custom: challenge `/?author=N` on the root | made | made |
| Custom: block `/xmlrpc.php` | made (new on Free) | not made |
| Rate limit: `wp-login.php` | one rule: block over 5 requests per IP in 10 s, for 10 s; GET and POST both count | challenge over 5 POSTs per IP in 60 s |
| Rate limit: `xmlrpc.php` POST flood | not made (Free allows 1 rate-limit rule) | block over 30 POSTs per IP in 60 s, for 600 s |
| Rulesets Terraform holds | 2 (custom, rate limit) | 3 |

Why the Free rate limit is what it is. Cloudflare's limits for a Free zone (https://developers.cloudflare.com/waf/rate-limiting-rules/#availability, read 2026-12-08): 1 rule; the expression may use only the path and Verified Bot (not the method); counting by IP; a 10 s period and a 10 s mitigation timeout are the only values; no custom counting expression; Free, Pro and Business cannot set a duration on a challenge. So the Free rule counts every request to `/wp-login.php`, the page load as well as the POST, and it blocks for 10 s instead of challenging. **As a limit:** a client that stays at 5 requests or fewer in any 10 s, per IP and per Cloudflare colo, is never limited, which is a higher sustained login rate (30 a minute) than the Pro rule allows (5 POSTs a minute); above 5 the answer is a 10 s block, never a challenge, and a client may try again when it ends. It slows a login bot and does not stop a slow one. A person who loads the page and posts the form makes 2 requests. The counter keeps `ip.src` and `cf.colo.id`, as the Pro rule does. The values on a Free zone were not applied live when this was written; the Free-zone proof reads them back.

Why the Free `xmlrpc.php` rule is a block and not a limit. Free has one rate-limit rule and it goes to `wp-login.php`. The engine already answers 403 on `/xmlrpc.php` unless a site sets `XMLRPC=on` (`runtime/index.js`), so the edge block changes nothing for a default site. A tenant that turned `XMLRPC=on` for Jetpack or a mobile app loses it on a Free zone; use a Pro zone for that tenant's traffic.

The rules, on a Pro zone or higher:

- **Managed:** the Cloudflare Managed Ruleset, with its WordPress rules on.
- **Custom:** a block on paths that hold secrets, and a challenge on `/?author=` user lookups.
- **Rate limit:** a challenge on more than 5 `POST /wp-login.php` per IP in 60 s, and a block on more than 30 `POST /xmlrpc.php` per IP in 60 s. A Pro zone allows only 2 rate-limit rules.

**Moving a zone from Pro to Free.** After a downgrade `up.sh` reads the Free tier, and the Free tier does not make the managed ruleset the Pro tier made. Terraform would delete it, and `up.sh` never deletes, so it stops with exit 2, names the cause (the plan tier went down) and applies nothing. To go on, either put the zone back on Pro, or remove the managed ruleset on purpose: run `terraform destroy -target 'cloudflare_ruleset.waf_managed[0]'` in `deploy/wfp/terraform/shared` with the same `TF_VAR_` inputs `up.sh` uses (`TF_VAR_saas_zone_plan=free`), then run `up.sh` again. Not measured live. Moving from Free to Pro needs nothing: `up.sh` adds the managed ruleset, replaces the custom `block_xmlrpc` rule with the xmlrpc flood limit, and prints a line saying so.

The Worker route waits for every ruleset the tier makes (`depends_on`, #1907), so a refused ruleset still fails closed: no traffic is sent to the dispatcher with no WAF in front of it. The last line of `up.sh` says how many rulesets Terraform holds (3 of 3 on Pro and up, 2 of 2 on Free).

## The bucket keys (#273)

Two steps need a key that reaches only one site's media bucket: `site down` and `site remove` empty the bucket before it is deleted, and `site import` with `CONTENT` puts the uploads in it. They use an R2 **temporary credential**, minted from the deploy token itself by `deploy/wfp/r2_temp.py` (`POST /accounts/{id}/r2/temp-access-credentials`, permission `object-read-write`). The R2 docs say such a credential "is bound to exactly one bucket" and "cannot exceed the permissions of its parent token".

- **The deploy token needs no API Tokens permission.** Before #273 the keys were Cloudflare account tokens, and Cloudflare refuses API Tokens edit on a token that was minted through the API (error 1001). So a deploy token made through the API could not run these steps. Measured 2026-11-14 with a token that has R2 Storage Write and no API Tokens permission: the mint succeeded; the credential could PUT, list, GET and DELETE in its bucket; another bucket answered 403 to a list and a PUT.
- **Nothing is made in the account or in the Terraform state.** The credential is written to a mode-600 temp file for the one step, and the file is removed after it, also on a failure.
- **It expires on its own: 3600 s for an empty, 21600 s for an import** (`R2_TEMP_TTL` sets it). It cannot be revoked alone, only by revoking the deploy token, so the TTL is also how long it keeps working after the step. Each mint logs the expiry: `expires <time> UTC or later` (the time before the request plus the TTL; the API answers no expiry).
- **A refusal mints a fresh one.** When R2 answers 401 or 403 in the middle of a run, `r2-empty.sh` and `media.sh` mint a new credential once (one at a time, under a lock) and go on, inside their usual retry window. Any other answer stops the run. Both scripts are resumable, so run the command again. The code R2 gives for an EXPIRED temporary credential was not measured.
- The session token goes to curl in its config on a pipe, as the key does, never in the arguments.

## Adding and removing a site

```sh
./deploy/wfp/site add three       # one command; refuses if any part of "three" exists already
./deploy/wfp/site remove two      # one command; refuses an unknown site; checks every part gone
./deploy/wfp/site list            # the sites (the Terraform workspaces)
```

`site add` touches only its own site's names, and it refuses before any change when the site exists in part or in full: its workspace, dispatcher, user Worker, map entry or bucket. Then it runs `site.sh up` and checks every part present.

`site remove` runs `site.sh down`, then checks that every part is gone and that the workspace is deleted.

### Kind a: an approach A site in the namespace (#1319)

A kind a site runs approach A: PHP in the site's user Worker, and the data in the owner's own MySQL 8 database, reached through Hyperdrive. The other sites in the namespace are `b-dosql` (the default kind).

```sh
KIND=a PLACEMENT=aws:us-east-1 MYSQL_HOST=us-east.connect.psdb.cloud MYSQL_DATABASE=<db> MYSQL_USER=<user> MYSQL_PASSWORD=<password> \
  BUILD=1 WOO_ACTIVE=1 ./deploy/wfp/site add shop
./deploy/wfp/site remove shop
```

- **What it adds** to a `b-dosql` site's parts:
  - the Hyperdrive config `wp-wfp-<name>`, with query caching off. `site add` makes it through the API, so the database password goes to Hyperdrive only and is in no Terraform state (the password is taken out of the run's environment before the build, wrangler and Terraform start). OR, **adopted** (#1721): `ONBOARD_ENV=<the deploy/onboard --out file>` or `HYPERDRIVE_ID=<id>` names the config `deploy/onboard` made. `site add` then makes no config and needs no `MYSQL_USER` or `MYSQL_PASSWORD`: it reads the host, database and user back from the config (query caching must be off), records the id, and `site remove` deletes that config too, by the recorded id, and reads it back gone. The file is parsed (`deploy/wfp/adopt_env.py`), never sourced: known keys only, each value checked, owned by the caller, mode 600 or stricter. Limit: one adopted config belongs to one site. A second site that adopts the same id would lose its database when the first is removed;
  - the KV namespace `wp-wfp-<name>-oc` (the object cache), in the site workspace.
- **The user Worker** is rendered by the same `deploy/render-conf.sh` that `deploy.sh` uses for variant a (`RENDER_WFP=1`), so the two cannot drift. `deploy/tests/a-render-test.sh` diffs the two renders. The differences are the script name `site-<name>`, no workers.dev, no Cron Trigger, and deploy/wfp's own `[observability]` block.
- **`PLACEMENT` is required**: the database's region, so the Worker runs next to it (#1054).
  - Cloudflare documents only `placement.mode = "smart"` for user Worker uploads (the WfP upload metadata page, read 2026-11-22).
  - But `[placement] region` is accepted on a namespace upload, reads back as `{"mode": "targeted"}`, and runs in that region: measured on #1310, 2026-11-22, at 9 ms a query placed in SEA against a westus2 database, and 50 ms unplaced.
  - This rests on undocumented behaviour. Re-check it after a Cloudflare change.
- **The outbound Worker stays.** Hyperdrive passes it, and a raw `connect()` is refused under it (#1310). So a kind a site reaches MySQL only through its Hyperdrive binding.
- **No Cron Trigger.** A Cron Trigger on a namespace script never fires (#1310). The render has no `[triggers]`, and WordPress cron runs from the cron object's own Durable Object alarms, which fire there.
- **No scheduled snapshot.** `/_dbsnapshot` dumps a `b-dosql` site's own SQLite. A kind a site's data is the owner's MySQL, and the owner backs it up. The site's dispatcher has an empty cron list.
- **`site add` refuses before any step** when:
  - an input is missing or bad (`MYSQL_*`, `PLACEMENT`);
  - `WFP_CUSTOM_DOMAIN=1` is set without the operator override `ALLOW_KIND_A_CUSTOM_DOMAIN=1` (phase A only, for now; the override exists for the ggc.sh Type A cutover, #1471);
  - the account has no Hyperdrive config left (`HYPERDRIVE_CONFIG_LIMIT`, 25 on Workers Paid).
- **After a failure** past the Hyperdrive config, `./deploy/wfp/site remove <name>` takes every part. Every remove looks for the config `wp-wfp-<name>` and the namespace `wp-wfp-<name>-oc` by name, whatever the site's kind (a site whose workspace is known `b-dosql` skips the Hyperdrive read when the token has no Hyperdrive Read, #1590), so a config left by a failed add (even one that stopped before its workspace) is found and deleted, not left holding one of the account's 25.
- **`site update` works on a kind a site.** It rebuilds the approach A bundle and uploads the user Worker again. It does not read or write MySQL. The upload uses the recorded Hyperdrive id.
  - Placement is this run's `PLACEMENT` when you set it.
  - Else it is a region, or `smart`, that the live script settings return.
  - A live answer of `{}` or `{"mode":"targeted"}` has no region. Measured on #1310, 2026-11-22.
  - The update then uses the placement recorded in the site settings.
  - When none of these exist, the update refuses and names `PLACEMENT`. Nothing is changed.
  - A good update records the placement it used. The next update can reuse that record.
  - Verify reads `/_cron-build` on the user Worker. `/_build` stays the b-dosql object check.
  - `DEMO_LOCK` stays as recorded. A file `deploy/wfp/demo-sites/<name>` forces `DEMO_LOCK=on` when that file exists.
- **Provider settings are recorded (#1721).** `HYPERDRIVE_PROVIDER` (`planetscale`, `azure`, `aws`, `gcp`, `vultr`, `external`; from the onboard file, or set in the run) derives, from one table (`deploy/provision/provider-caps.mjs`), `HYPERDRIVE_SQL_MODE` and `OBJECT_CACHE_VERSIONS` (0 for `planetscale`: no triggers, so a versions table cannot exist, and with the flag on no page is edge-cached). `site add` records the provider, the mode and the versions flag in the site settings (`_build/settings.json`); a plain `site update` keeps them. A run that sets one replaces it. A run that sets another `HYPERDRIVE_PROVIDER` than the record does not keep a recorded `OBJECT_CACHE_VERSIONS=1`: the new provider derives it (so a move from Azure to PlanetScale needs no `OBJECT_CACHE_VERSIONS=0`; a recorded `0` is kept, #3143). `DROP_SETTINGS=HYPERDRIVE_SQL_MODE` drops the mode on purpose (an update that would drop it from a live site is refused otherwise), and a rollback puts the recorded value back or names it in `ROLLBACK LEFT`. `HYPERDRIVE_SQL_MODE` is a comma list of mode names from one allowlist: `NO_BACKSLASH_ESCAPES`, `ANSI_QUOTES` and `PIPES_AS_CONCAT` are never on it. A recorded value is checked before it is used (a bad one stops the update and names the key), and again at the line that renders it (`render-conf.sh`). No login is ever a setting.
- **A new kind a site gets a WordPress-safe mode (#4514).** When neither the run nor the provider gives a mode, `site add` records `ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION`, for every provider and for none: MySQL 8 with its default `sql_mode` refuses some WordPress core tables. A mode that the run sets wins, and an empty one sets none (`planetscale` still derives its mode). `site update` keeps what the site has: a site with no mode stays with none.
- **`site add --kind a` refuses a MySQL user whose grants reach past `MYSQL_DATABASE` (#1545).** Hyperdrive scopes the login, not the schema, so a user with a grant on another schema lets a plugin read `other_db.wp_users`. Use one MySQL user per site. The laptop cannot reach MySQL, so the check runs after the Worker is up: it reads `GET /_sqlimport?grants=1` (token-gated, read only) and `deploy/wfp/grants_check.py` accepts only `USAGE` on `*.*` plus grants on `MYSQL_DATABASE`. It runs before the install writes anything. A refusal (or an answer it cannot read: a timeout, 404, 409, non-JSON) runs the remove and reads every part back gone, exit 2. The site is live for about 1 to 2 minutes first; only token-gated paths answer then. Limit: an unescaped `_` in a database grant is a one-character wildcard in MySQL, and the guard cannot see a sibling schema that differs in that character; grant with `\\_`.
- **`site import` works on a kind a site, with a MySQL dump.** Set `A_LOAD_VIA=mysql` and the `MYSQL_HOST`, `MYSQL_USER`, `MYSQL_PASSWORD` and `MYSQL_DATABASE` login in the environment of the command. The `mysql` client loads the dump. Without `A_LOAD_VIA=mysql`, the load goes to `/_sqlimport`, which refuses a plain `mysqldump` with a 409, because the dump has a `DROP TABLE IF EXISTS` before every `CREATE`. On kind a, `/_sqlimport` refuses `replace=1` and any body with a `DROP` (409). It still answers the read-only info, counts and grants checks. The steps and the login are in [deploy/import/README.md](../import/README.md#approach-a-on-wfp). `SQLITE` is refused.
- **`site restore` and `site schedule` refuse a kind a site.** They restore a `b-dosql` site's SQLite, or they arm its snapshot cron.
- **deploy/wfp never makes, changes or drops the database.** That is the owner's, as in one-click (#1049).
- **Limits and cost:** 25 Hyperdrive configs per Workers Paid account ([Plan limits](../../docs/guide/cost.md#plan-limits)); Workers for Platforms $25 a month plus the $5 Workers Paid plan it needs; then the owner's MySQL.

`down.sh` removes every site that `site list` shows. When the shared state holds the SaaS route it removes that route first (a targeted destroy), then deletes `wp-dispatch` and reads it back gone (API 404), then the rest; the Worker is never deleted while the route still points at it. The destroy retries ONE refusal, with a bound (#1983): right after the zone's fallback origin is destroyed Cloudflare refuses to delete the fallback DNS record for a while (HTTP 400, code 1039, "configured as a fallback origin"; measured live 2026-12-08, it cleared within a minute), so a failed destroy is run again when ONE terraform error holds both the exact token `"code":1039` and the words "fallback origin" (the destroy runs with `-no-color`; terraform wraps its text at about 78 columns, so `shared_plan.py fallback-1039` strips the border and joins the error's lines first; an id that merely holds 1039, or the two halves in two separate errors, are not retried; the real wrapped output is `tests/fixtures/terraform-1039-wrapped.txt`), every `SHARED_DESTROY_POLL_S` (10) seconds up to `SHARED_DESTROY_WAIT_S` (180, 1 to 600). Any other failure stops at once; a 1039 that outlasts the bound stops `down.sh` with exit 1 and the terraform output, never a success. A rerun after a partial destroy also finishes: a script of a namespace that reads 404 is gone, not unknown, so the shared destroy and the purge budget are reached, but only when that namespace is THIS deployment's: before any removal `down.sh` refuses (exit 2, nothing removed) when the state's recorded namespace is not `$NAMESPACE`, and the namespace-404 reading says "gone" only when the state holds no namespace or one named `$NAMESPACE`. The bound is about `SHARED_DESTROY_WAIT_S`: it is checked before each sleep, so the run overruns it by at most one terraform destroy. The poll is a whole number of seconds (1 or more); `wait_gone`'s `GONE_POLL_S` is unchanged (its tests use fractions). Before the first site goes, `down.sh` settles a pre-#1889 state with `terraform state mv` of the five un-indexed SaaS addresses to `[0]` (the move the moved blocks make; no API call), and a state it cannot read stops it with exit 2, nothing removed. On a rerun after a partial down (no route in the state, the Worker still deployed) it deletes `wp-dispatch` only when it is this deployment's: the state still holds SaaS zone resources, or the Worker's active bindings name this namespace or this site map (the name is one per account, so another deployment's live dispatcher is left, named). A non-200 answer or unreadable bindings also leave it, with the reason printed; what it deletes it reads back gone. It removes the purge budget only when nothing still binds it (below).

#### Remove an Azure kind a site

`site remove <name>` removes the site's Hyperdrive config and its object cache KV namespace (`wp-wfp-<name>-oc`, if present). `down.sh` removes those resources for each site it tears down. The [RC2 WfP kind a run](https://github.com/skyphusion-labs/pagefeather/issues/2449) read both resources back as gone.

The shared Azure CA certificate stays in the Cloudflare account. Cloudflare refuses to delete a certificate that a Hyperdrive config has used, even after the config is gone. See [TLS to Hyperdrive](../azure-mysql/README.md#tls-to-hyperdrive-measured-pagefeather2371) for the measured limit.

#### AWS and Cloud SQL origins

Follow the [AWS and Cloud SQL setup](../README.md#aws-and-google-cloud-mysql-origins) for direct creation. To use a config made with `onboard aws` or `onboard gcp`, pass `ONBOARD_ENV` and `PLACEMENT` to `site add`. The add reads back the required TLS mode and checks that the config has a CA. Cloud SQL needs the explicit provider because a public IP does not identify the service. An existing external config can keep `HYPERDRIVE_PROVIDER=external`.

#### `site remove` and the PlanetScale database (#1749)

`site remove` of a kind a site can DELETE the PlanetScale database that `deploy/onboard` made for it. A database that is kept keeps billing, so the remove says so and prints the exact `pscale database delete <database> --org <org>` command. The rules, each one a refusal to delete:

- The site must have a record, written at `site add` from the `onboard --out` file (`PS_ORG`, `PS_DATABASE`, `MADE_BY=onboard`) into its bucket (`_build/planetscale.json`). A site with no record (made before this change, or on a database you brought with `HYPERDRIVE_ID`) never has its database deleted.
- The live Hyperdrive config is read BEFORE it is deleted: a MySQL config on a host ending `.connect.psdb.cloud`, on the recorded database, whose login is in that database's password list in the recorded organization. No other Hyperdrive config of the account may use the same host and database (one database can serve several sites). A config or list that cannot be read stops the remove, before anything else is removed; a rerun asks again.
- You confirm by name: type the database name on the terminal (read from `/dev/tty`, never from stdin), or set `DELETE_DATABASE=<the exact database name>`. With no terminal and no variable, or a wrong name, the database is kept.
- The delete runs only in `site remove`, after the user Worker is gone and before the Hyperdrive config and the workspace. `site.sh down`, `down.sh`, `isolation.sh` and the refused-add clean up (exit 42) never delete a database.
- Read-back: `pscale api organizations/<org>/databases/<database>` must answer 200 before the delete and 404 after. Anything else is "could not check": non-zero exit and the billing warning.
- `PLANETSCALE_SERVICE_TOKEN` and `PLANETSCALE_SERVICE_TOKEN_ID` are taken out of the environment at the start of `site` and reach only the `pscale` calls. A service token with `delete_databases` covers every database of the organization: use `pscale auth login`, or a separate token for the remove.

### The account's purge budget: pf-purge-budget (#699)

Workers Cache purges have Free limits per ACCOUNT: 5 a minute and a bucket of 25. Past that, Cloudflare refuses a purge (code 1134). Every site on the account shares that one bucket, across every namespace and every `deploy.sh` site. A Worker can purge only its own cache, so purges cannot be merged. They can only be scheduled.

`pf-purge-budget` schedules them. It is ONE Worker per account, with one Durable Object.
- **What a site does:** before its object sends a purge, it asks the budget for a token. The budget hands out 4 a minute, with a burst of 20, which stays under the bucket. With no token, the purge stays pending, and the site comes back when the budget says.
- **Fair order:** sites wait first in, first out. A site gets a token once there are tokens for every site ahead of it.
- **A refusal anyway:** another user of the account spent the bucket. The budget empties, and no site sends until it has refilled.
- **Fail-open:** sometimes the budget cannot answer: it is absent, it errs, or it is silent for 2 s. Then the site purges by its own rules. Those keep a refused purge and retry it (#699 part A). A site never waits on the budget for more than 60 s at a time.
- **The binding:** `PURGE_BUDGET`, class `PurgeBudget`, `script_name = "pf-purge-budget"`. `bindings.py` allows exactly that, and no other class of that script.

Each deploy says which way a site went, for example:

    site one: purge budget: bound to pf-purge-budget (the account's, #699)
    site one: purge budget: none on this account; the site keeps part A's own rules (#699)
    site one: purge budget: its presence could NOT be read; deploying WITHOUT it, part A's rules (fail-open, #699)

The binding is read on every `site add`, `site update` and `deploy.sh` run. It is not a recorded setting. `PURGE_BUDGET_BIND=0` deploys a site without it.

- **`up.sh`** deploys `pf-purge-budget` when it is absent, then reads it back. A present one is left as it is: its state is the account's.
- **`down.sh`** removes it only when nothing binds it. `deploy/purge-budget/binders.py` reads every script's bindings, in every namespace and among the account's scripts, to check. A site that binds it, or a script that cannot be read, keeps it, and the output says why.
- **A `deploy.sh` site** (b-dosql) binds it when it is present, the same way.

The code is in `deploy/purge-budget/`. Its tests run in CI:
- the rules: `budget-state.test.mjs`;
- the presence and the binding: `budget-sh-test.sh`;
- who still binds it: `binders-test.py`;
- the site's side: `runtime/tests/purge-budget-client.test.mjs`.
 The live proof is #699's two-site load test (`tests/load/purge_pressure.py`).

**Isolation proof (live):** `isolation.sh`, after `up.sh` with the sites `one` and `two`:
1. it seeds a known object in both buckets, then snapshots both sites (`snapshot.py`);
2. it runs `site add three` and snapshots `one` and `two` again;
3. it runs `site remove two` and snapshots `one` and `three` before and after.

Each untouched site must be unchanged: its dispatcher's etag and `modified_on`, its user Worker's hash and `modified_on`, its map entry, its bucket's keys and ETags, and its page title. A part that cannot be read fails the proof; it never counts as unchanged. The script etags are the same across sites (one dispatcher script; one `b-dosql` bundle), so `modified_on` is what tells one site's upload from another's. A re-upload of identical code keeps the etag and changes only `modified_on`, and both are compared. The snapshots read the buckets with S3 credentials derived from the API token, so they create nothing.

## Importing an existing site

To move an archive between WfP, standalone Workers, and Bunny, use
`OUT=site.tar.gz deploy/wfp/site export my-site` and
`BUNDLE=site.tar.gz deploy/wfp/site import my-site`. The commands read the
site's workspace and use its media bucket. Approach A also needs its direct
MySQL login, with a host, port, and database that match its Hyperdrive
origin. The [transfer matrix](../import/README.md#transfer-between-deployment-paths)
shows the settings for the other paths.


```sh
SQLITE=store.sqlite CONTENT=wp-content.tar.gz ./deploy/wfp/site import <name>   # a source that is already driver-made SQLite (see the limit below)
DUMP=site.sql CONTENT=wp-content.tar.gz ./deploy/wfp/site import <name>         # a MySQL dump (--hex-blob)
```

`site import` runs `deploy/import.sh` against one site that `site add` made. **It replaces the site's whole database.** Everything the import needs comes from the site's own workspace: its origin (`site_host`), its `SPIKE_TOKEN` and its media bucket. Nothing is read from `deploy/terraform`. With `CONTENT`, the uploads go into `wp-wfp-<name>-media` with a temporary R2 credential that can read and write objects in that bucket only (see "The bucket keys" below). `DRY_RUN=1` and `SKIP_MEDIA=1` make no credential.

The theme and the active plugins must be in the build (the import checks the local `runtime/build`). Do it in this order:

1. Run the dry run. `DRY_RUN=1 DUMP=site.sql CONTENT=wp-content.tar.gz ./deploy/wfp/site import <name>`. It prints the `IMPORT_*` line for `deploy.sh`, for example:

   ```sh
   IMPORT_CONTENT=/path/to/unpacked-content IMPORT_THEMES=store-theme IMPORT_PLUGINS=woocommerce ./deploy/deploy.sh
   ```

   Copy the `IMPORT_*` values into the `site update` command in step 3. With no explicit `WORK`, the dry run keeps the private directory and prints a command to remove it.
2. **On a first run the dry run exits 1. That is expected.** It prints `NOT IN THE BUILD (the site will not look or work the same): ...` because the theme and plugins are not built in yet (measured, run wfp1).
3. Build them in with `site update`. Copy the names from the printed line:

   ```sh
   env IMPORT_CONTENT=<path> IMPORT_THEMES='<theme names>' IMPORT_PLUGINS='<plugin names>' REPLACE_INPUTS=1 ./deploy/wfp/site update <name>
   ```

   Copy all three values from the printed line. `IMPORT_CONTENT` is the path of the unpacked content that the dry run made. Do this before `site import`. `REPLACE_INPUTS=1` is necessary when you made the site without `IMPORT_*`: the site then has empty recorded build inputs, and without it `site update` refuses the new ones and changes nothing (see "Reused" below; measured on RC3, rc1212-b17). You can also give the same `IMPORT_*` values to `site add` when you make the site. Run the dry run’s printed cleanup command after the build succeeds. **Known defect on kind a ([#2511](https://github.com/skyphusion-labs/pagefeather/issues/2511), open):** the new build goes live, but `site update` ends with exit 1 and says the build inputs were NOT recorded. Running it again does not help. Until the fix, a later plain `site update` of that site is refused. Measured on RC3 (rc1212-b18); step 4 was not run after it.
4. Run the import (the second command above, with no `DRY_RUN`).

The import's rules, refusals and steps are in [`deploy/import/README.md`](../import/README.md).

**Known limit: no step here makes a SQLite source.** `SQLITE` takes a file that the `sqlite-database-integration` driver already made, for example a c1 container store or its Litestream replica. A stock WordPress site on MySQL has no such file, and this repository has no command that makes one from it. For a stock site, use `DUMP` (a MySQL dump). The SQLite import path was not run in the pi1211 stranger row for this reason.

The live proof of this path is the runbook [docs/runbooks/import-proof.md](../../docs/runbooks/import-proof.md). It has not been run in full. One run is measured: a MySQL-dump `site import` on a `b-dosql` site on Workers for Platforms, Workers Paid, at main `fcefa1f60302`, with source WordPress 7.1.5. It passed ([row](https://github.com/skyphusion-labs/pagefeather/issues/1861#issuecomment-7618732103)): the posts, pages, media, users, theme and plugins matched, and the source passwords worked. It was not run for a `SQLITE` source, for a kind a site, or with a SaaS zone or a custom domain. A source newer than the build's WordPress (7.2 at that time) sends the admin to `upgrade.php` (see `deploy/import/README.md`).

Tests (offline): `site-cmd-test.sh` refuses `site import` with no source, for a site that does not exist and for a bad name, with no write to the account. `tf-test.sh` checks the key's graph. [`deploy/import/tests/media-mint-test.sh`](../import/tests/media-mint-test.sh) runs the media step of `import.sh` with caller-provided `MEDIA_BUCKET`, `R2_ENDPOINT`, `R2_KEY_ID` and `R2_SECRET`. It checks that the uploader sends one object to a local S3 fixture, finds the same object on its check pass and makes no Terraform calls.

## Updating a site

```sh
./deploy/wfp/site update <name>     # one site, with a way back
./deploy/wfp/site update --all      # every site, one at a time, stopping at the first failure
./deploy/wfp/site restore <name>    # after a failed data restore (exit 3): restore the snapshot, clear the hold (#515)
./deploy/wfp/site schedule <name>   # the daily snapshot cron of an existing site (#533, "The scheduled snapshot")
```

After a lean engine pin changes, a plain update refuses if the new engine differs from the recorded one. To upgrade the engine and reuse the recorded content and settings, run `ENGINE_UPGRADE=1 ./deploy/wfp/site update <name>` without new content or settings. The command records the new engine after the update passes. The recorded-content check still applies. See [#1957](https://github.com/skyphusion-labs/pagefeather/issues/1957).

A kind a site uses the same `site update` command. It rebuilds approach A and uploads the user Worker. It does not snapshot MySQL. `site restore` and `site schedule` still refuse a kind a site.

Workers for Platforms has no gradual deployments for user Workers, and `b-dosql` keeps its data in the Durable Object and its code in the Worker bundle. So an update re-uploads the SAME script (`site-<name>`): the object and its data persist, the code swaps. `site update`:

1. reads the recorded build id and the config hash from the site map entry (the build id is the rollback target). After a stopped update the live build can be newer than the recorded one. If the next update then fails, it goes back to the recorded build, not to the build that was live, on the data of the snapshot that this run took;
2. reads the site's recorded build inputs (#379, below) and refuses a build the live site cannot run (#377, below);
3. unless `NO_SNAPSHOT=1`, snapshots the object's SQLite to R2 under `_snapshots/` and reads it back to confirm it stored (a prefix the Worker never serves); it aborts if the export is not whole or the snapshot cannot be verified, so a rollback always has a way back;
4. rebuilds from the current tree. It uploads the script when the build id differs, when the config hash differs, when the entry has no config hash, or when `FORCE_UPLOAD=1`. Before the upload, it records the old build id with an empty config hash. A run with content inputs records a mark in place of it: a config hash of 64 zeros (#5089). The mark stands until the entry gets a verified record, or the rollback records the hash that the run read at its start. While it stands, a plain update is refused, also when the live site still answers with the old build; run the update again with the same content inputs, or with `ALLOW_PLAIN_BUILD=1`. A content upload that fails also leaves the mark. It then verifies the new build, and only then records the new build id and the config hash in the entry. When the update stops or fails after the first record, the next update uploads again, from the old tree or the new tree. The exception is a rollback that completed and was recorded: the entry then holds the old build and its config hash again, and an update from the old tree says `nothing to do`. When the build id and the config hash are both the same, it says `nothing to do` and it does not upload;
5. waits until `/_build` shows the new build (measured 2026-11-06: a re-upload flips it in about 1 s, with the object idle), then checks the site answers 200.

If the verify fails, it rolls back: it restores the data from the snapshot and re-deploys the code that was live. **A rollback drops any write made between the snapshot and the rollback**, and the command and this doc both say so.

A locally cached DNS failure can cause the same rollback when the update reattaches a custom domain (#1568). Before updating a site whose domain was detached, check that the machine running the update can resolve the site's host. If the update reports that the build never went live and the last build was `none`, check DNS from that machine before retrying. That output means polling did not see a build ID. Check the rollback result too, because it uses the same host.

**A dump must be whole (#4861).** The site can fail part way through an export and still answer 200. So `snapshot.py` reads each dump before it uses it. Each line must be a JSON object with SQL. There must be no error line. The last line must be the end line, and its row count must be the number of `INSERT` lines. The site checks the same count over all the parts of an import, and it keeps the import open when the count is not the same (#4984). A dump does not hold the request-frame tables (`_wp_frame`, `_wp_frame_r2`, `_wp_frame_mark`, `_wp_plugin_hold`), and no row count here compares them. The site skips the lines for them that an older dump holds.

- `dbsnapshot` checks the export. If the export is not whole, it prints `"stage": "check"`, stores nothing and exits non-zero. A scheduled snapshot keeps the older objects.
- `dbrestore` checks the stored object before it sends a part. If the object is not whole, it prints `"stage": "check"` and does not change the database. Run the same key again first: a download can be cut. If it is refused again, restore an older `_snapshots/auto/` key, or use Cloudflare point-in-time recovery. This also applies to an object that an older `snapshot.py` stored.
- A refusal names a line number and counts. It does not print a line of the dump, because the lines hold password hashes and addresses.
- `dbrestore` compares the row counts with the dump. The site reads them in the transaction of the last part and sends them in its answer, so a write after the restore does not change them (#4984). A site with an older build sends none, and `dbrestore` then reads `/_dbcounts`. The answer has `"counts": "same"`, `"differ"` or `"not-checked"`. This is a warning only, because a live site writes again as soon as the last part is in.

**When the data restore fails (#515).** The restore sends the snapshot to `/_dbimport` in parts: `replace=1` for part 0, which drops every table, and `append=1` for the rest. If a part fails, the database holds only the parts before it. From the first part until the last one, the site answers each visit with 503 and `Retry-After`, runs no PHP and runs no cron (#4984), so no visitor and no job works on a part of a database. Nothing ends this by time. To end it, run a restore that completes: `deploy/wfp/site restore <name> [snapshot key]`. Measured on pf394a, 2026-11-14: a 502 on part 6 of 17 left a site with no admin user, posts or pages. So `snapshot.py dbrestore` now:

- tries a part again on a transient answer (429, 502, 503, 504, or no answer), after 2, 5 and 10 s (`DBIMPORT_RETRY_DELAYS`). Before it sends a part again (not part 0), it reads `/_dbcounts`. Each part is one transaction, so the part's tables hold either the counts expected before it or after it. After it means the failed try was applied, and the part is NOT sent again (a table with no primary key would get its rows twice). Before it means it is sent again; a table whose first rows are in that part counts 0 before it (the live pf512 run, 2026-11-14, found this case, see `docs/results.md`). A part with no row that `/_dbcounts` shows also ends the pass: it cannot tell, and a part sent twice would be counted twice. Anything else, or no `/_dbcounts`, ends the pass, and the log names each of the part's tables with its live, before and after counts;
- starts the WHOLE restore again from part 0 when a pass fails on a transient answer, up to 3 passes (`DBRESTORE_ATTEMPTS`), 10 s apart (`DBRESTORE_RESTART_S`). A part the site refuses (a 400) stops at once: a new pass would get the same answer. A part whose run the site ended before it loaded anything (#5196) answers 503 with `Retry-After`, not 400, so it is sent again like any transient answer.

If the restore still fails, `site update`:
- exits **3**, not 1, so it cannot be read as an ordinary failed update (exit codes: 0 updated or nothing to do, 1 failed and rolled back, 2 refused, 3 the data restore failed);
- marks the site map entry, `data_hold = <snapshot key>`, and reads the mark back;
- prints the recovery: `deploy/wfp/site restore <name> <snapshot key>`, and the same restore by hand (`snapshot.py dbrestore` with the token read from the workspace, so no secret is printed). Each command names its key. When there are two possible keys, it prints the commands for each, and you choose by what each snapshot holds.

**A restore that sends nothing (#4861).** A failed read from R2, a damaged object or a dump that is not whole stops `dbrestore` before part 0, with exit **4**, or **5** when there is no object under the key or it is empty (running it again cannot help). The database is not changed. In a rollback, `site update` then rolls the code back, says `DATA NOT RESTORED`, names the `site restore <name> <key>` command and exits **3**. It sets no mark: the database is whole, with the data that the new build left. `site restore` says that nothing was changed and keeps a mark that was there before.

**A `site restore` that fails (#5144).** When the restore fails after it sent something (an exit other than 4 and 5) and the site had no mark, `site restore` writes the mark `data_hold = <the key that it restored>`, reads it back and exits **1**. When it cannot confirm the mark, it says so. It does not replace a mark that was there before, or one that another command set during the restore. Limit: the mark is written after the failure. A restore that is killed leaves no new mark (#5223), so run the restore again before any `site update`. The open import keeps the site at 503 and refuses the export, so a normal update stops at its snapshot (#4984). `NO_SNAPSHOT=1` skips that stop.

While the mark is set, `site update` REFUSES (exit 2) before it changes anything, so a partial database is never snapshotted as the new truth. `site_vars` passes the recorded mark to every apply, so no other command clears it by leaving it out. The mark is in two places: the site map entry and the `data_hold` output of the site's Terraform state. A failed site map write can leave it only in the state, so `site update` reads both and refuses when one of them is set (#5158). `site restore <name> [snapshot key]` reads both, runs the restore from the site's workspace, prints the row count, then clears the mark and reads both back as clear. With no key it takes the mark. When the two places hold two different keys, you must pass the key. `update --all` returns the failed site's own exit code.

`site.sh up <name>`, and so `up.sh`, also REFUSES a held site with exit 2 and prints the same recovery (#5088). It reads the site map entry and the `data_hold` output of the site's Terraform state before it makes a workspace, applies or uploads, and it refuses when it cannot read one of them. Only an HTTP 404 for the entry means that the map has no hold. `up.sh` stops at that site; the sites after it are not deployed. Limits: the check reads once, at the start, so a hold that another run sets after it is not seen. The state holds what the last apply wrote. Test: `tests/up-hold-test.sh`.

One clone has one selected-workspace file, so each data command of the `site` root also names its workspace (#5089): `TF_WORKSPACE` for that one Terraform run. It is never exported, and it is never set for the shared root, `init` or `workspace` commands, with one exception: `workspace delete` of the `site` root sets `TF_WORKSPACE=default` for that one run, because Terraform refuses to delete the selected workspace (#5159). A data command of the `site` root with no workspace named is refused and Terraform does not run. `up`, `down`, `add`, `remove`, `update`, `restore`, `schedule`, `import` and `export` take a lock for the account and site (`~/.pagefeather/wfp-site-locks/`). A second one for the same site exits 2 at once and changes nothing; `lsof <lock path>` shows the process that holds the lock. The lock ends when the command and every process that it started have ended, after `kill -9` too. Two different sites run at the same time, except as follows. All sites of one clone build into `runtime/build`, so `site add`, `site update` (with `BUILD=0` too, it uploads that folder) and `up.sh` (when it has sites) also take one lock for the clone, `runtime/.build.lock`, from before the build until they end (#5157). `deploy/deploy.sh`, `deploy/release/build-bundle.sh` and `measure-activation.sh` take the same lock. A second one from the same clone exits 2 at once and changes nothing, so use one clone for each command that runs at the same time. `update --all` and `up.sh` keep the clone lock over all their sites. The clone lock does not cover `build.sh` or `site.sh up` that you run yourself. The site lock needs `HOME`, because its lock file is there. The local server that a build starts does not keep the lock. Limit: the site lock is a file on one host, in one operator home. It does not cover two hosts or two users (#5083). Limits of the clone lock: if you delete `runtime/.build.lock` while a command runs (`git clean -fdX` does), that command has no protection. `site import` reads `runtime/build` without the clone lock, so do not run it beside a build in the same clone. `site update`, for both site kinds, reads the recovery hold again before the upload and before each apply, the rollback and the record of a failed data restore included, and does not go on when the hold changed or cannot be read. Another host can still set a hold between that read and the apply. When an update stops after its upload, the new build can be live while the entry names the old build with no config hash: its message names the next command, `FORCE_UPLOAD=1 deploy/wfp/site update <name>` with the same inputs. Tests: `tests/site-pin-lock-test.sh`, `tests/build-lock-test.sh`, `tests/update-hold-reread-test.sh`.

The rollback code comes from the site's own rollback artifact (#466). After a good `site update` or `site add`, the command stores what it deployed in the site's media bucket as `_build/artifact/<build id>.tar.gz`: from `build/`, only `build-id.js`, the files the Worker sources import (`site.zip`, `opcache.zip`, `opcache-boot-index.js`) and the static assets `build/public/`; also `vendor/` and the Worker sources at the app root (#507). The rest of `build/` (the unpacked WordPress tree, `build/cache`, the logs) is never uploaded, so it is not kept: on one plain build (OPcache not primed, so `opcache.zip` empty) the artifact is 39111424 bytes, against 115805080 bytes for all of `build/` (2026-11-14). It keeps the artifact of the new build and of the build before it, and deletes the others. Before the rebuild, an update fetches the artifact of the live build. If there is none, it uses `build/`, but only when `build/` holds this site's live build (#464: `build/` is the build this clone made last, which can be another site's). The command refuses an artifact that does not hold the build it is named for, and it checks again that the build is this site's live build right before the re-deploy. It never stores or uses an artifact of a `-dirty` build id. The re-deploy runs from the saved tree, placed in a private copy of the repo layout (`runtime`, `deploy/wr` and `deploy/tools`), with the new config and a copy of this tree's `node_modules` (pinned by the lock file). wrangler writes module paths relative to the directory it runs in, so from that layout the bundle and its modules are byte-equal to the original deploy's (`tests/rollback-slim-test.sh`). The config and `node_modules` are the current ones, not the old ones.

If there is no artifact and `build/` is not the live build (for example a site from before #466 whose clone last built another site), the data is still restored and the command says to deploy the old build by hand. A failed artifact write does not fail the update; the command prints a warning, and the next update has no code rollback.

If the build probe or the home page check cannot resolve or connect to the site, the command exits 4. The upload stays in place and verification is incomplete (#1568). Restore access to the site, then repeat the update with the same inputs and settings and `FORCE_UPLOAD=1` to finish verification and record the settings.

**The rollback re-deploys the recorded settings, not this run's (#1385).** Before it, the rollback uploaded the old code with this run's config, so a setting that broke the update stayed live while the record went back, and the next `DROP_SETTINGS` update saw "nothing to do" (cf759a, 2026-11-23). Now each setting this run changed, and each measurement flag it set, goes back to its recorded value in the rollback config's `[vars]`, or its line is removed when the record has none; the log names each one (`rollback: <NAME> restored to the recorded value`). The remote-pack and opcache-split settings follow the saved build instead, because the old build was built with them. A setting that has no `[vars]` line of its own cannot be put back there: the log says `ROLLBACK LEFT A SETTING LIVE: <NAMES>`, and you set it back by hand, or run `site update` with the recorded values and `FORCE_UPLOAD=1`. The same line names this run's settings when the site has no recorded settings at all.

The normal interruption is the cold boot of the next request after the new code loads (about 1 s); the hostname always resolves. Each `/_evict` adds one more: a drain with retryable 503 answers (at most 10 s) and then a cold boot. With the default times each wait calls it at most 8 times; an update that fails and rolls back waits twice. `/_evict` (an object reset via `ctx.abort()`) restarts an object that still runs the old build. The object can come back on the old build while the new version still spreads (measured 2026-12-22), so the update calls it again every `BUILD_EVICT_AFTER` seconds (default 20) while the old build answers, for up to `BUILD_WAIT` seconds (default 180, #4105). Since #3294, `/_evict` keeps the PHP runtime (the reset is of the object, not the isolate), answers 200 at once and drains: new page requests answer a retryable 503 until the abort, which runs when no PHP run is queued or running, or at a 10 s bound. It answers 200, not 500. It does not reset the object under a live run, except a run that is still running at the 10 s bound. No cron leg starts during the drain; an operator `/_*` run is waited for, up to the bound.

### When an update uploads (#421)

`site update` records a config hash in the site map entry, next to the build id. The hash is the sha256 of the rendered user config (`render_user`, which calls `wranglerToml` for b-dosql) and of the sorted key names in the secrets JSON. A secret value is not part of the hash. The command does not print a secret value.

The command uploads for any of these reasons, and it prints the reason:

- the build id differs (`build changed`);
- the config hash differs (`config changed`);
- the entry has no config hash (`no recorded config hash`). A site recorded before this change has no hash. The next update uploads once and records the hash;
- `FORCE_UPLOAD=1` (`forced`). This is the explicit override.

When the build id and the config hash are the same, and `FORCE_UPLOAD` is not `1`, the command prints `nothing to do` and it does not upload.

A change only to the rendered config uploads on its own. Do not pass `FORCE_UPLOAD=1` for that change. This includes `PHP_INI`, `PHP_RECYCLE`, `HEADROOM_PROBE`, `OPCACHE_SPLIT`, `OPCACHE_REMOTE` (#563, never with `OPCACHE_SPLIT=1`; see `docs/research/opcache-remote-563.md`), `SITE_REMOTE` (#569, needs `OPCACHE_REMOTE=1`; see `docs/research/site-remote-569.md`; both ON by default since #394, `0` opts out, see "The remote packs" below), `REQUEST_FRAMES` (#352, on or off; see `docs/research/request-frames-352.md`), `TURNSTILE_*`, `OBSERVABILITY` and the mail variables. These values are still read from the environment of the run only. They are not recorded build inputs. An update that does not pass one of them renders the site without it, so the hash changes and the update uploads. Pass the value on every update of that site.

A change to a secret value, with the same key names, does not change the hash, so it does not upload. A new secret key does. To push a rotated secret value, run the update with `FORCE_UPLOAD=1`. `site.sh up` records the hash after it uploads the user Worker, so a site added after this change has a hash. Test: `tests/config-hash-test.sh`.

### The settings of a site (#558)

The per-site settings are read from the run's environment only: `PHP_INI`, `LAZY_CACHE_MB`, `LAZY_ARENA`, `LAZY_ARENA_MB`, `PHP_RECYCLE`, `PHP_MEMORY_REUSE`, `BOOT_GATE`, `CRON_INTERVAL_MS`, the Turnstile site key and switches, `MAIL_FROM`, `MAIL_FROM_NAME`, `MAIL_ALLOWED_TO` (#1056, the send_email destination allowlist), `PHP_LOCATION`, `WP_VECTORIZE_SEARCH`, `OPCACHE_SPLIT`, `WOO_EXTRAS` and `PDF_INVOICE`. An update that did not export one dropped it. On 2026-11-14 ggc-test lost its `PHP_INI` opcache pin that way, and the update said only "config changed". Now:
- **Recorded.** A good `site add` and `site update` write the run's settings to the site's own bucket, `_build/settings.json` (private, like `_build/inputs.json`). A secret's value is never recorded, only that the site has `TURNSTILE_SECRET`.
- **Kept.** An update uses the recorded value of a setting the run does not set. A run that sets one replaces it, and the log says so.
- **`HTTP_ALLOW_HOSTS` (#564)** is recorded with presence, because it has three states. Unset means the default list (`.wordpress.org,.woocommerce.com,.gravatar.com`). Set, including an empty value, means that exact list. An empty list denies every host. An update exports the recorded list only when it was set. `DROP_SETTINGS=HTTP_ALLOW_HOSTS` returns the site to the default list. It does not set an empty list. A site that already had a custom list before this record must pass that list on one update. The live-binding check cannot see this drop: the variable is always in the rendered config.
- **Dropped only on purpose.** `DROP_SETTINGS=<names>` (spaces or commas) drops them. An unknown name is refused. An update without a recorded secret is refused, unless `DROP_SETTINGS` names it.
- **An unknown key stops the update (#1285).** A name in `_build/settings.json` that this build does not know stops the deploy and names the key. The record is not written again without that key. `REPLACE_INPUTS=1` drops those keys on purpose and names each one. A known key is kept as before. The same rule is in `deploy.sh` (`deploy/lib/unknown_setting.py`).
- **Checked against the live site.** Before any upload, the user Worker's LIVE bindings are read. An upload that would drop a setting or a secret the live script has is refused (exit 2, nothing uploaded), unless `DROP_SETTINGS` names it. This guards a site recorded before #558, and any miss of the record. A read that fails is a refusal too.
- **The engine (#771):** the default is the pinned **lean** engine, the lazy-body build since #1556 (a split OPcache: hot bodies in the boot pack, cold bodies fetched in ranges, every pack checked against the sha256 in the pack index; a plain build runs the hot-set profile pass and its id carries `-hot`) (`runtime/engine.lock`, fetched once by the sha256 of its two files and refused on any mismatch; `engine.sh`). `PHP_ENGINE=npm` builds the `@php-wasm/web-8-3` package engine instead, and `PF_ENGINE_JS` with `PF_ENGINE_WASM` builds other engine files. The recycle line is the engine's own unless `RECYCLE_WASM_MIB` is set: 140 on lean, 100 on npm.
- **The engine tag (#827):** one tag names the engine everywhere: `e<8 hex>`, the sha256 of the wasm then the js (or `npm`), computed once by `engine.sh`'s `engine_tag`. The build id carries it (`-e<8 hex>`), `prepare.sh` records it in `vendor/engine.mjs` (`ENGINE_TAG`), and `build.sh` refuses unless that equals the engine this run builds, then writes it to `build/engine-tag`. Every deploy (`deploy.sh`, `site add` and `up.sh`, with or without a build) refuses unless `build/engine-tag` equals `vendor/engine.mjs`'s tag. The error names both tags and the fix: run `./prepare.sh` with the engine you want, then `./build.sh`. Before #827, `build.sh` compared engine NAMES, so two custom engines, or two lean pins, passed, and the build id named an engine `vendor/` did not hold.
- **The engine record (#642):** a site built with `PF_ENGINE_JS` and `PF_ENGINE_WASM` (or, since #771, the default lean engine, which resolves to that pair) records the sha256 of the two files in `_build/inputs.json`, never a path, and its build id carries `-e<8 hex>` (`build-id.sh`). An update that would build another engine, or none (npm), is refused, also with no other input, unless `REPLACE_INPUTS=1`: pass the same pair to keep it. A record from before #642 reads as npm.
- **`OBSERVABILITY` (#1050):** `0` and `1` are recorded, so an update keeps a site's logs as they were. `1` is events only: our own structured lines and uncaught exceptions, with no request metadata. `full` (the invocation logs: every request's URL, client IP and user agent; a throwaway only, #639) is never recorded: it stays on only when a run asks again.
- **`OBSERVABILITY` values:** `0` (or unset) an explicit off; `1` events only; `full` the invocation logs too (each request's URL, client IP and user agent). **`full` needs `THROWAWAY=1` on the same run, or the render fails** (#639): an explicit statement that the site is a throwaway, so an unmarked site fails closed. A site listed in `deploy/live-sites/` (a live b-dosql site) or `deploy/wfp/live-sites/` (a live Workers for Platforms site: `ggc`, `ggc-test`, `wispress`) is refused even with `THROWAWAY=1`, before any upload or build: use `1` (events only). With `1` or `full`, the query strings are redacted right after the upload and read back; if that does not read back, the logs are turned off and the update fails (`lib.sh` `obs_redact_site`, `obs_settings.py redact-or-off`).
- **Measurement flags are never recorded, by design:** `HEADROOM_PROBE` (`/_headroom` KILLS the isolate), `HEAP_PROBE` (the heap instrument, hb1202 #1591: `HEAP_PROBE=on THROWAWAY=1`, refused for a live site by `deploy/heap-probe.sh`; the Worker also needs the spike token on the request), `MEM_LEDGER` (it logs the memory ledger on every request), `WFP_PHP_ENV` (a measurement build's allocator). Each is ON only for the run that exports it. The next update without it turns it OFF and logs one line ("... was on and is now OFF: measurement flags are never kept"). It is never refused: for these, going off by itself is the safe direction.
- **`PAGE_CACHE_PRODUCT_TTL` (#628), a recorded setting.** It sets how many seconds a WooCommerce product, shop or category page stays fresh at the edge. Its stale window is cut to the same value. Other pages keep 120 s and 600 s. A store gets 30 by default: a site whose build primes WooCommerce (`WOO_ACTIVE=1`, or `woocommerce` in `IMPORT_PLUGINS` or `PLUGINS`). A site that is not a store gets nothing, so its pages keep 120 s. Set it to override the default, with an integer from 5 to 600. Any other value is refused before any step. An update keeps a set value. `DROP_SETTINGS=PAGE_CACHE_PRODUCT_TTL` drops it, and the store default applies again.
- **The store-move hold** `CRON_INTERVAL_MS` (#479) is kept like the rest. Clear it with `DROP_SETTINGS=CRON_INTERVAL_MS`.
- **`WOO_EXTRAS=off` (#667)** forces four WooCommerce options off through the must-use plugin `php/woo-extras.php` (`pre_option_*`, so a stored yes cannot turn them back on): order attribution (`woocommerce_feature_order_attribution_enabled`), usage tracking (`woocommerce_allow_tracking`), marketplace suggestions (`woocommerce_show_marketplace_suggestions`) and remote logging (`woocommerce_feature_remote_logging_enabled`). Those names are the ones WooCommerce 11.4.2 reads. Unset renders no var and changes nothing. WooCommerce Analytics (`woocommerce_analytics_enabled`) stays on. `DROP_SETTINGS=WOO_EXTRAS` clears it. `deploy.sh` writes the same var.
- **`PDF_INVOICE=on` (#765)** turns on PDF order invoices (`php/pdf-invoice.php`), the same switch as `deploy.sh` and one-click's `WP_PDF_INVOICE`. It binds Browser Rendering (`[browser]`, `BROWSER`) and sets the site's own download-signing secret `INVOICE_TOKEN` from the site workspace (`invoice_token`): without it the PDF is stored but no link is made. Off or unset binds nothing. Browser Rendering is metered, so it is opt-in. A recorded setting. Turning it off later: `DROP_SETTINGS=PDF_INVOICE`.

### The remote packs are the default (#394)

Every `site add`, `site update` and `up.sh` builds and renders with `OPCACHE_REMOTE=1` and `SITE_REMOTE=1` unless the run (or the site's record, #558) says otherwise: the compiled PHP and the site's files are static-asset packs that PHP fetches when it first opens them, not modules held in the isolate (`docs/research/opcache-remote-563.md`, `docs/research/site-remote-569.md`). On the pf394a store this took the 7-screen admin round from 95 to 5 failed requests of 210 ([#394 issuecomment-6886246890](https://github.com/skyphusion-labs/pagefeather/issues/394#issuecomment-6886246890)).
- **The defaults** (`lib.sh` `remote_pack_defaults`): an unset or empty `OPCACHE_REMOTE` is 1, except with `OPCACHE_SPLIT=1` (no remote then); an unset or empty `SITE_REMOTE` follows `OPCACHE_REMOTE`. The update applies them after the recorded settings and before the build, so the build and the config agree (`remote_assets_check` refuses a disagreement).
- **An existing site** switches at its next `site update` (the update always rebuilds).
- **Opt out:** `OPCACHE_REMOTE=0` (both off) or `SITE_REMOTE=0` (only `site.zip` back in the bundle) on the add or update. The `0` is recorded and kept. The live-bindings check takes this run's `0` as the opt-out, not a drop. `DROP_SETTINGS` does not opt out: a dropped setting is empty, and empty is the default.
- **The cost:** the build traces the primed pages (`file-trace.sh`) and writes the packs, so a build takes longer. Each pack fetch is a subrequest; the caps (`REMOTE_FETCH_CAP` 64, `SITE_FETCH_CAP` 96) fit the Paid limit that every Workers for Platforms site has.
- **Tested** offline by `tests/remote-default-test.sh`: the defaults, the render, the order of the calls in add, update and up.sh, and the opt-out in the live-bindings check (with a control that the check still refuses a silent drop).

### The build inputs of a site (#377, #379)

**WooCommerce is bundled only when the site runs it (#451).** `build_dosql` passes `WOO` with the same derived value as `WOO_ACTIVE`: 1 when `WOO_ACTIVE=1` or `woocommerce` is in `PLUGINS` or `IMPORT_PLUGINS`, else 0. A plain site's `site.zip` then has no `wp-content/plugins/woocommerce/` (measured 2026-11-13: 6.42 MiB, against 19.32 MiB with it). Both values come from the recorded inputs, so `-wooprimed` in the build id says whether WooCommerce is bundled. An outside `WOO` is ignored. A kind `a` site and approach `a` of `deploy/deploy.sh` build with `runtime/opcache-a.sh`, which follows `WOO_ACTIVE` when `WOO` is unset: a plain site is built without WooCommerce. Test: `tests/woo-active-test.sh`.

A site's code is built from inputs: `PLUGINS`, `THEMES`, `IMPORT_CONTENT` with `IMPORT_THEMES`, `IMPORT_PLUGINS` and `IMPORT_MU_PLUGINS`, `WOO_ACTIVE`, and the pin lists `SUITE` and `THEME_SUITE`. On 2026-11-12, an update that did not pass them shipped the live store ggc.sh without its plugins and mu-plugins for about 11 minutes. So:

- **Recorded.** After a good `site update` (and a `site add` with `BUILD=1`), the run's inputs are written to the site's own media bucket, `_build/inputs.json`. The content subset the build copies (the named themes, plugins and mu-plugins) is written as `_build/<content id>.tar.gz`. Both live outside `uploads/`, the only prefix the Worker serves, so they are private like `_snapshots/`. `site remove` empties the bucket, so they go with the site. The record holds values only, never a path on the operator's machine and never a secret.
- **Reused.** A `site update` that passes no input builds with the recorded ones and the stored tree. A run that passes different inputs is refused, and the differences are printed; `REPLACE_INPUTS=1` replaces them on purpose.
- **Refused.** Before any change, `site update` also refuses: a live site whose Store API answers 200 with a build that would not prime WooCommerce; a content build (`-c<8 hex>` in the recorded id, or in the id that the live site reports) with a run that has no content input (`ALLOW_PLAIN_BUILD=1` overrides); a run with no content input while the entry holds the mark of a content upload that did not finish, or when the live id cannot be read and the entry has no config hash (`ALLOW_PLAIN_BUILD=1` overrides); and a dirty tree (`ALLOW_DIRTY=1` overrides), because a `-dirty` build cannot be rebuilt or read back.
- **Why it matters beyond code:** when WordPress loads an admin page while active plugins are missing from disk, it deactivates them in the database. A build without the site's plugins becomes a data change on the first admin page view, and restoring the code does not undo it.

**wordpress.org plugins and themes by slug (#457).** `PLUGINS="slug ..."` and `THEMES="slug ..."` put pinned wordpress.org plugins and themes in the build. Each slug must be in its pin list (`slug version sha256`): `tests/plugins/suite.txt` for plugins (`SUITE=<list>` for another), `tests/plugins/themes.txt` for themes (`THEME_SUITE=<list>`). `tests/plugins/fetch.sh` checks the SHA-256 of each zip and stops the build on a slug that is not pinned, a mismatch, a symbolic link, or a child theme whose parent is not in the build. The build does not activate a theme; activate it in Appearance > Themes. The bundle gate measures the result. Test: `tests/plugins/fetch-test.sh`.

The build id carries what was built: the sha, `-dirty`, `-c<8 hex>` (the content id) and `-wooprimed` (`WOO_ACTIVE=1`), so a different build of one sha is never skipped as "already at build" (`runtime/build-id.sh`). The content id (`runtime/content-id.py`) covers the content inputs and every file under the built `wp-content` plugins, themes and mu-plugins. That includes the engine mu-plugins `build.sh` copies in (`MU_PLUGINS`) before the id is computed, so a change to one of those engine files changes the content id. `SUITE` and `THEME_SUITE` are hashed as the pin file's bytes, not as its path, so the same pins at another path are the same id. Tests: `tests/build-inputs-test.sh`, `tests/update-inputs-test.sh`, `runtime/tests/build-id-test.sh`, `runtime/tests/content-id-test.py`, `runtime/tests/content-id-pins-test.py`.

When an update reuses the stored tree, the build still uses runtime files from the current checkout. The content id can change even when the imported files and their input settings are the same (#1956). If it changes, the update stores the imported tree under the new id. After an update, check the `build inputs recorded` line for the content id and archive key. The content id should match the `-c<8 hex>` suffix in the deployed build id. The archive key identifies the imported files to replay on the next update.

`update --all` runs the sites in `site list` order, one at a time, and stops at the first failure: the failed site is rolled back and the sites after it are left on their old version, so a bad version never rolls across the estate.

**The options versions table (#2377).** A kind a site with `OBJECT_CACHE_VERSIONS` on (the default; PlanetScale derives 0) gets its versions table from the add (`site.sh up`) and from every update. A new build installs it after the build is live, recorded and its rollback artifact written. An update that finds nothing to upload ("already at build; nothing to do") still makes one status read, and installs the table only when it is not complete: a complete table is never re-installed (an install drops and re-makes the triggers, and an options write in that gap would bump no version). A failed install FAILS the update (exit 1) and does NOT roll back: the code is good and the rollback of a kind a site is only the code. Run the update again; it reads the status first, so a table that finished meanwhile gets no second install. The post check is red when versions are on and the table is missing, also when the provider cannot make triggers (the install then says it is inert): set `OBJECT_CACHE_VERSIONS=0` and update again. `POST_CHECK=0` skips the check, never the install. Because a failed install is a failed update, `update --all` stops there like at any failure: the line `update --all: updated: ...; failed: <site>; not reached: <sites>` names the failed site and every site it did not reach; fix the cause and run `update --all` again (the sites already updated are no-ops that read one status). The gap while a partly versioned table is re-made: on a live site with a table that is present but not complete, an options write between the drop and the re-make of a trigger bumps no version, and a failed re-install removes the table. Do that update when the site has little traffic. Tests: `tests/ocv-install-test.sh`, `deploy/tests/a-settings-test.sh` (section 1b), `deploy/doctor-lib/tests/site-check-test.sh`.

### PHP settings for one site: PHP_INI (#394)

`PHP_INI` sets php.ini values for one site. It is a JSON object of name to value:

```sh
PHP_INI='{"opcache.memory_consumption":"48"}' deploy/wfp/site update <name>
```

- `render_user` (`lib.sh`) writes it to the site's `[vars]` as compact JSON with sorted keys. At each boot, `index.js` passes it to PHP after its own defaults, so it wins.
- It is read from the environment of the run ONLY, like `TURNSTILE_*`. It is NOT a recorded build input. An update that does not pass it renders the site without it, and the config hash changes, so the update uploads. Pass it on every update of that site. Do not pass `FORCE_UPLOAD=1` for a `PHP_INI` change on its own.
- The render fails on a value it cannot write safely. That is: not a JSON object, empty, more than 32 entries, a name outside `[A-Za-z0-9_.]` (1 to 64 characters), a value that is not a string or an integer, or a string with a quote, a backslash or a control character, or over 256 characters.
- The other config emitters (`deploy/provision`, the Worker path) do not read it. The golden case `php-ini` shows that.
- Tests: `deploy/wfp/tests/render-test.sh` (with it, without it, the refused shapes) and `deploy/tests/render-golden` (case `php-ini`).

### Plugins and themes come from the build: the code lock (#458)

Every site is code-locked: the generated `wp-config.php` sets `DISALLOW_FILE_MODS` and `DISALLOW_FILE_EDIT` (`runtime/site-lock.mjs`). wp-admin keeps the standard CMS work; installing, updating or removing core, a plugin or a theme is a code deploy (#422). Plugins > Add New, updates and the plugin and theme editors are not offered. Activating and deactivating a plugin, and switching themes, still work. The Plugins and Themes screens say, in one sentence, to add it to the site's build and deploy it (`php/code-lock-notice.php`).

- **Add a plugin or theme:** put it in the build (`PLUGINS`, or `IMPORT_CONTENT` with `IMPORT_PLUGINS` / `IMPORT_THEMES`) and run `deploy/wfp/site update <name>`.
- **No off switch for a deployed site:** `CODE_LOCK=off` exists only for a local or throwaway test instance (`wrangler dev --var CODE_LOCK:off`). No deploy tool renders it.
- **Approach `a`** generates its `wp-config.php` in the same `index.js`, so it is locked the same way.
- **Tests:** `runtime/tests/site-lock.test.mjs`, `runtime/tests/code-lock-e2e.sh` (local, with a `CODE_LOCK=off` control).

### Reusing a recycled runtime's memory: PHP_MEMORY_REUSE and BOOT_GATE (#598)

`PHP_MEMORY_REUSE=on deploy/wfp/site update <name>` makes a recycled PHP runtime hand its WebAssembly memory to the next boot, so the isolate never holds two. Without it, the retired memory stays allocated until V8 collects it, and the next boot grows a second one beside it (#598).

`BOOT_GATE=on` adds a guard for the rare boot that has no memory to reuse. If the retired memory plus an admin request's high-water would pass the budget, the request gets a fast 503 (`x-runtime-wait: retired-resident`, `retry-after: 5`) instead of an out-of-memory reset.

- Each is `on` or unset. Unset is today's behaviour.
- `BOOT_GATE=on` without `PHP_MEMORY_REUSE=on` fails the render. Alone, the gate refuses every reboot until GC, and locally that did not come within 660 s.
- So the valid sets are: neither, `PHP_MEMORY_REUSE` alone, or both.
- Both are per-site settings, recorded and kept like `RECYCLE_WASM_MIB` (below). `DROP_SETTINGS=PHP_MEMORY_REUSE,BOOT_GATE` turns both off. Dropping `PHP_MEMORY_REUSE` alone leaves a kept `BOOT_GATE` without it, and that render is refused, so it fails loudly instead of running the storm.

### Keeping the PHP runtime past 100 MiB: PHP_RECYCLE (#394)

`PHP_RECYCLE=off deploy/wfp/site update <name>` keeps the PHP runtime after a request whose WebAssembly memory passed 100 MiB. Without it, the next request boots a new runtime (`index.js`, `RECYCLE_WASM_BYTES`). A crashed runtime is still dropped.
- **What bounds memory then:** nothing in our code. The module's maximum is 2048 MiB, and with `USE_ZEND_ALLOC=0` PHP's `memory_limit` is not enforced by Zend's allocator. The hard stop is the isolate reset, about 188 MiB for WebAssembly alone and 144 MiB with the bundle (#411).
- **Use:** it is for measuring (experiment E1 on #394), and for a site whose admin pages keep recycling.
- **Not a recorded input:** read from the run's environment only, like `PHP_INI`. A same-build update uploads when the rendered value changes. `FORCE_UPLOAD=1` is the explicit override, not a requirement for this change. See "When an update uploads".
- **Tests:** `deploy/wfp/tests/render-test.sh`, golden case `php-recycle-off`.

### The headroom probe: HEADROOM_PROBE (#394). It KILLS the isolate.

`HEADROOM_PROBE=on deploy/wfp/site update <name>` turns on `GET /_headroom` (spike-gated, like every `/_` path). In the PHP object's isolate, after a real request, it allocates 1 MiB `ArrayBuffer`s and holds them until the isolate dies, streaming the count (`runtime/headroom.mjs`). Its first line is the memory ledger at that moment. 255 MiB (a bare isolate, the #394 floor probes) minus the reach, minus the ledger's `wasmMiB`, is what the runtime holds outside the WebAssembly heap.
- **It ends the isolate, by design.** Every request in that object at that moment dies with it, and the next one boots a cold PHP runtime.
- **A measurement-build flag only, like `MEM_LEDGER`:** set it only on a throwaway site, NEVER on a store anyone uses.
- **The provisioning paths never set it:** neither the reference path (`deploy/provision`) nor the one-click path (`deploy/oneclick`). `deploy/provision/tests/measurement-flags-test.mjs` checks both.
- **Off or unset:** `/_headroom` answers 404.
- **Not a recorded input:** read from the run's environment only, like `PHP_RECYCLE`.
- **Tests:** `runtime/tests/headroom.test.mjs`; the render checks in `deploy/wfp/tests/render-test.sh`.

## The scheduled snapshot (#533)

Every site takes a daily snapshot of its database into its own media bucket: in phase A through its own dispatcher copy, in phase B through a cron-only copy (below).

```sh
./deploy/wfp/site add <name>            # a new site gets the cron and its key at once
./deploy/wfp/site update <name>         # an EXISTING site, step 1: makes its key, uploads it to the user Worker
./deploy/wfp/site schedule <name>       # an existing site, step 2: the cron on its dispatcher copy, read back
SNAPSHOT_CRON=off ./deploy/wfp/site schedule <name>   # remove the cron
./deploy/wfp/site restore <name> auto/<stamp>.ndjson.gz   # restore one (it is gzipped; dbrestore unpacks it)
```

How it works:
- **The cron.** The site's dispatcher copy `wp-<name>` has a daily cron, `SNAPSHOT_CRON` (default `17 7 * * *`, UTC). Its `scheduled()` handler sends `POST /_dbsnapshot` to the site's user Worker through the plain namespace binding. A cron cannot be set on a user Worker in a dispatch namespace: the API has no route for it, and wrangler skips `[triggers]` there (measured on #533). A cron on the ordinary dispatcher Worker reaches the user Worker: measured live on #533, 2026-11-14.
- **The key.** `SNAPSHOT_TOKEN`, a `random_password` in the site's workspace. It is a secret on the user Worker and on that site's own dispatcher copy, and nowhere else. It is not `SPIKE_TOKEN`, and it opens only `/_dbsnapshot`. A visitor's `/_dbsnapshot` gets 404 from the dispatcher on every host, and the site checks the key again in the Worker and in the object.
- **The snapshot.** The object dumps its SQLite (the same dump as `/_dbexport`), gzips it, and writes `_snapshots/auto/<UTC yyyymmddThhmmssZ>.ndjson.gz` to its own bucket. Then it reads the size back. The site's data never passes through the dispatcher. During an import (`/_dbimport` hold) the call answers 409 and stores nothing. A raw dump over 128 MiB answers 413 and stores nothing.
- **A failed run** throws in `scheduled()`, so it shows as a failure in Cron Events. Every run logs one line, `@event snapshot {json}`, with no key in it. The freshness check reads the bucket, not this log. The wait is `SNAPSHOT_TIMEOUT_MS` (default 60000).
- **Order for an existing site.** `site update` first: it applies the workspace once to make the key (the same recorded build and hash), and the upload carries the key. `site schedule` refuses until the user Worker holds `SNAPSHOT_TOKEN`, because without it every cron run would be a 403.
- **A held site (`data_hold`, #515) still takes its snapshot.** The object does not know the hold, so a site whose last rollback restore failed snapshots its PARTIAL database every day. That snapshot is not a good restore point: restore from the key the hold names (`site restore <name>`). The freshness check's size rule will usually flag such a snapshot, because it is under half of the one before it.
- **Phase B (a Custom Domain on the shared `wp-dispatch`).** The site has no per-site dispatcher, so it gets a CRON-ONLY copy `wp-<name>`: the same script and bindings, with `workers_dev = false`, no preview URLs and no route, so no request ever reaches it. `site add` makes it, `site schedule` re-deploys it, and `site remove` deletes it and reads it back gone. After each deploy, `cron_copy_check` reads back that `workers.dev` and previews are off and that no Custom Domain names it. A phase B site made before this has no copy: run `site update`, then `site schedule`.
- **The account cron limit.** Every per-site copy, in either phase, is one Cron Trigger of the account. Workers Paid allows 250 per account (Workers limits page, read 2026-11-14), so this design reaches about 250 sites. Past that, one cron on the shared dispatcher that walks the site map is the next step (it needs a per-site key derived from one master, to keep one key per site).
- **The first run.** A new or changed cron can take up to 15 minutes to arm (Cloudflare documents up to 15; 517 s measured on #533). Do not judge a change by the next minute.
- **Retention (#540).** `terraform/site` expires `_snapshots/auto/` after 35 days (`snapshots-auto-35d`, beside the default multipart abort rule). fleet-chezmoi declares that shape for every `wp-wfp-*-media` bucket (fc#2654). A site gets the rule at its next workspace apply. The site name `auto` is refused, so no site's rollback snapshots (`_snapshots/<site>/`) can fall under the expiring prefix.

The freshness check of these snapshots: see "The freshness check of the scheduled snapshots (#533)" below.

## Phase B: a custom domain per site (#138)

Phase A gives each site its own origin by deploying the one dispatcher script once per site as `wp-<name>` on `workers.dev`. Phase B instead deploys the dispatcher once as `wp-dispatch` and gives each site a Workers Custom Domain `<name>.<WFP_SUBDOMAIN>`. The dispatcher code does not change: it already routes by the request's own hostname through the site map, so the site map key becomes the custom hostname.

It is off by default. `WFP_CUSTOM_DOMAIN=1` selects it; without the flag, `workers.dev` stays the only live target. `WFP_SUBDOMAIN` is the DNS name the sites go under (a lower-case name such as `sites.example.com`, no scheme, slash or space), and `WFP_ZONE_ID` is the id of the zone that holds it (32 lower-case hex). Neither has a default. `up.sh`, `site add` and `site.sh up` check both before the build and before any write, and stop with exit 2 naming the missing or bad one (#1889); `site remove` and `down.sh` do not need them, because a site's recorded hostname and zone win. `check.py` has no default either, and in phase B it refuses an empty or invalid `WFP_SUBDOMAIN` before its first request, because it sends each site's admin password and spike token to `https://<site>.<WFP_SUBDOMAIN>`. The Skyphusion reference deploy sources `deploy/wfp/reference.env`; a self-hosted deploy sets its own.

- `up.sh` deploys `wp-dispatch` once, before any site, because a Custom Domain attaches to a service that must already exist.
- A new Custom Domain has no certificate until Cloudflare's Advanced Certificate pack is active, which can exceed 15 min, so the first phase B deploy waits longer: `site_wait_cap` is 1800 s in phase B (300 s in phase A), and `SITE_WAIT` overrides it. If the first deploy still times out while the certificate issues, re-run `up.sh` once it is active: the data plane persists and the install completes on the re-run.
- `site add` (through `site.sh up`) attaches the Custom Domain with Terraform (`cloudflare_workers_custom_domain`, in `terraform/site`), which creates the DNS record and the certificate. `var.hostname` is both this domain and the site map key, so the routed hostname and the key cannot drift.
- `site remove` detaches the Custom Domain before it deletes the map entry (the CR #138 remove order), then removes the rest.

**The live attach routes a zone, so it is governed by CR #138** (the CR #113 pattern: a zone-record snapshot before the first attach, one exact hostname per site, the reversal compared against the snapshot, never a wildcard). The attach is run by the lead as the CR #138 apply step, serialized against the other live work on the zone. This directory ships the code and the offline tests; nothing here routes a zone, and the matrix does not claim custom domains as measured until phase B is proven live.
## Bundle size gate

The Worker size limit is 64 MiB uncompressed. Nearly all of a b-dosql upload is four files: `build/site.zip`, `build/opcache.zip` and the PHP wasm with its loader. `lib.sh bundle_size_check` stops above `BUNDLE_MAX_MIB` (default 62 MiB) and names each file's size. `build_dosql` runs it after the OPcache build, and `site.sh up` and `site update` run it right before the upload, so an upload never starts without headroom. A missing file is an error. Measured sizes for a heavy store are in `docs/guide/limits.md`. Test: `tests/bundle-size-test.sh`.

**The OPcache follows the build inputs, never the builder's machine (#313).** `opcache.sh` primes from a fresh, empty local state on every run (`run.sh PERSIST_TO`), so a leftover `.wrangler/state` no longer decides what ships. WooCommerce pages are primed when `WOO_ACTIVE=1`, which `build_dosql` derives: an explicit `WOO_ACTIVE` (0 or 1) wins, else 1 when `woocommerce` is in `IMPORT_PLUGINS` or `PLUGINS`. A store whose site has WooCommerce active needs it: without the Woo scripts in the cache, the store compiles them inside the 128 MiB isolate and exceeds memory on every request (measured on ggc-test, 2026-11-12). `opcache-check.py` refuses a dump under 400 files, or under 500 WooCommerce files when `WOO_ACTIVE=1` (a primed store holds about 1500); `OPCACHE_MIN_FILES` and `OPCACHE_WOO_MIN` set the floors. A failed `opcache.sh` stops `build_dosql`, also under `site update --all`. Local priming needs `CLOUDFLARE_API_TOKEN` in the environment (the `browser` binding starts a remote proxy). Tests: `tests/woo-active-test.sh`, `runtime/tests/opcache-check-test.sh`.

## Bindings read back

After every upload, `bindings.py` reads each script's bindings back from the API (`up.sh` for every site, `site add` for its own site). It fails unless each one binds only its own resources:
- **A user Worker `site-<name>`** may bind its own bucket, its own Durable Object class, Images, its assets (an `ASSETS` binding only on an `OPCACHE_SPLIT=1` build; without it the asset router serves `build/public` before the Worker runs, #412), plain vars, and the secrets `WP_SALT`, `SPIKE_TOKEN`, `TURNSTILE_SECRET` (#340) and `SNAPSHOT_TOKEN` (#533).
- **A dispatcher `wp-<name>`** may bind the site map and the namespace, with its outbound going to `wp-wfp-outbound` only. A site's copy also binds its scheduled snapshot (#533), and only that: `SNAPSHOT_SCRIPT` naming its OWN `site-<name>`, `SNAPSHOT_TIMEOUT_MS` (a number), and the secret `SNAPSHOT_TOKEN`.
- `tests/bindings-render-test.py` runs the REAL rendered configs (`render_user`, `render_site_dispatcher`) and the secret names the deploy uploads through this audit, so a binding lib.sh renders and the audit does not know fails in CI, not on the first live `site add` (as on pf533, #533, 2026-11-14). Note that `site update` and `site schedule` do not run the audit; `up.sh` and `site add` do.

A kind a site binds exactly one Hyperdrive config, named `HYPERDRIVE`, matched by id (#1786): the id its workspace records (`up.sh`) or the id `site add` made or adopted from `deploy/onboard` (`bindings.py <site>=<id>`). With no id given, the config named `wp-wfp-<name>` is the one. One id belongs to one site: `bindings.py` fails two sites given the same id in one run, and `site add` refuses to adopt a config id another workspace already records (or when it cannot list or read the other workspaces). Any other binding fails, and so does a script whose bindings cannot be read. The output names the bindings and their types, never a value.

## Isolation, proven from site A's side (live)

`cross.sh`, after `up.sh` with sites `one` and `two`, proves that our own site A cannot reach site B's resources, using only what a customer's user Worker holds (its bindings, its secrets, `fetch()`). It uploads two attacker probes (`cross-probe/worker.js`): `site-crossa` with site one's bindings and secrets, `site-crossb` with site two's, each behind a dispatcher with a small `cpuMs` and `subRequests`. Then A (`crossa`) attempts to reach B (`two`/`crossb`), and `cross.py` decides the verdict:
- **R2:** A's `MEDIA` list has only A's keys; a `fetch()` to B's bucket returns no bytes.
- **Durable Object:** A's object is its own, not B's.
- **Secrets:** A's `WP_SALT` is its own, not B's; A sees no foreign secret name.
- **Limits:** `subRequests` was exact where measured, without an outbound Worker (not measured with one); `cpuMs` is enforced, inexact below about 2 s (`docs/research/wfp.md` item 4).

`CROSS_OUTBOUND=0` runs the probes with the outbound flag off (default on). A PASS is a public result. A result where A reaches B against the docs, or any platform isolation gap, goes to the lead only, is written to no artifact, and stops that line (`cross.py` marks it `platform`; `cross.sh` exits 3). A reach through a binding we gave A by mistake is our defect, fixed in the open. The binding readback (above) proves the static half: A's bindings name only A's resources. The method is on issue #35.

## The freshness check of the scheduled snapshots (#533)

`.github/workflows/snapshot-freshness.yml` runs daily at 10:17 UTC, 3 hours after the scheduled snapshot (07:17 UTC). It runs `python3 -I deploy/wfp/snapshot.py fresh` for the sites in `deploy/wfp/snapshot-sites`, and reads each site's `_snapshots/auto/` in its BUCKET. It never reads the dispatcher's log, so it does not share fate with the cron. A site is RED when:
- its `_snapshots/auto/` listing cannot be read;
- it has no `.ndjson.gz` snapshot;
- its newest snapshot is over 26 hours old (`FRESH_MAX_AGE_H`);
- it has a previous snapshot and the newest is under half of its size (`FRESH_MIN_RATIO`, 0.5). A site's FIRST snapshot has nothing to compare against, so this rule does not apply to it.
- #841: its newest snapshot's alarm record says the cron alarm was missing (`none`) or long past (`stale`) when the snapshot ran, or that no alarm was left after it. The record is the snapshot's R2 custom metadata, `alarmState` and `alarmAt`, read with a HEAD. A snapshot from before #841 has no record; the check says so and is not red.

**The snapshot re-arms the cron alarm (#841).** Before it dumps, the object's `/_dbsnapshot` calls `snapshotRearm` (`alarm-arm.mjs`): the same `rearm` a request runs. It sets an alarm when there is none or a stale one, and it runs no cron inline. The daily snapshot reaches every site's object, so even a fully edge-cached site, where no request reaches the object, gets a deleted alarm back within a day. Cloudflare support (case 02430361) says an alarm past its retry budget is deleted. The state found before the re-arm goes into the snapshot's metadata, so the freshness check above sees that cron had stopped.

List a site in `snapshot-sites` only after its cron is live, so a red is a real miss. With no site listed, the check says so and exits 0. The workflow needs `PF_SNAPSHOT_FRESH_TOKEN`, an account token with R2 read only. snapshot.py derives its S3 key from that token. Without it, a run with sites to check is UNMEASURED and fails (exit 2), never green. A manual dispatch can name other sites (the `sites` input): that is how the check is seen going red once on a throwaway.


## The state bucket (#1522, threat T18)

**What is in it.** Terraform keeps each site's state in the R2 bucket `wp-on-cf-tfstate` (`WFP_STATE=r2`, key `wfp-ref/<root>.tfstate`, one workspace prefix `env:/<site>/` per site). That state holds, in plain text, the site's `spike_token`, `snapshot_token`, `admin_password`, `wp_salt`, `invoice_token`, and the R2 access keys of the site's own bucket (`media_import_secret_access_key`, `teardown_secret_access_key`, `litestream_secret_access_key`). Whoever can read the state can drive and read every site in it (T1). Terraform marks them `sensitive`, which only hides them from the screen, not from the file.

**Measured 2026-11-28** (account `fabcb25d`; `deploy/wfp/state-bucket.sh check` for the bucket's settings, `python3 deploy/wfp/state-audit.py` for what the state objects hold, names only):
- 28 state objects in the bucket. 21 of them hold secret-bearing resources (`random_password.*`) or sensitive outputs. Reading each state through the S3 API with the bucket's own key gave the field names above (names only were read; no value was printed).
- The bucket is not public: the r2.dev address is OFF, no custom domain names it, there is no CORS rule, and an anonymous request to the S3 endpoint is refused (HTTP 400).
- Its only lifecycle rule is "Default Multipart Abort Rule" (7 days). The bucket API shows no versioning setting and the bucket holds no version history that was found, so an overwritten or deleted state is gone, and so is the old secret.
- Who can read it: the holders of an R2 token that has read on this bucket. `tests/a/terraform/bootstrap.sh` makes the bucket and one key scoped to this bucket alone (`$TFSTATE_ENV`, `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`); each crew seat or CI job that runs a `WFP_STATE=r2` command holds a copy of such a key, and the account token that created it can read it too. The account's token list is not readable with a deploy token, so this list of readers is the design, not a measured census: the operator reads the real list in the Cloudflare dashboard under R2, API Tokens.

**The rule.**
1. *Access.* One R2 key per operator seat, each scoped to this bucket only (Object Read and Write), never an account-wide token. The key lives in a mode-600 file outside any repo, or in a CI secret. It is rotated when a seat is retired. No public address: the r2.dev address stays OFF, no custom domain, no CORS rule.
2. *Encryption.* R2 encrypts every object at rest, and the S3 endpoint is HTTPS only. There is no separate customer key: the protection that matters here is access (1), because anyone with the bucket key reads plain text.
3. *Retention.* State is kept as long as the site exists and is never expired by age (a state file that expires is a site that can no longer be removed). `site remove` deletes the workspace and its state object, then reads that back. A state object for a site that no longer exists is a leftover secret: remove it. The one lifecycle rule aborts unfinished multipart uploads after 7 days.
4. *What may never be stored there.* An account-scoped API token, a user's password, customer data or PII, a private key, or the content of a site (database rows, media). A Terraform root that would put one there is refused in review. Per-site tokens that Terraform generates are the one accepted exception, and they are the reason for (1).
5. *Check.* `deploy/wfp/state-bucket.sh check` reads the six lines above (bucket, r2.dev, custom domains, CORS, lifecycle, anonymous read) and exits 1 on any red line, 2 when a line could not be read. `.github/workflows/state-bucket-check.yml` runs it every Monday and goes red. `state-bucket.sh harden` (an operator, R2 write) turns the r2.dev address off, removes a CORS rule and sets the lifecycle rule, then checks. Its test is `deploy/wfp/tests/state-bucket-test.sh` (one passing and six failing stand-ins).

**Not closed by this rule.** The tokens are still in the state. The real fix is for a site's tokens to live only in the Worker's secrets and the operator's secret store, not in Terraform state; that is a larger change and is tracked as T18 residual. Until then, (1) is the control.

## The alarm record (#291, #390)

Cloudflare support (case 02430361, 2026-11-16) said: after its retry budget (exponential from 2 s, up to 6 retries) an alarm is deleted; some platform exceptions cannot be caught by Worker code and retry indefinitely; and the namespace's `cpuMs` and `subRequests` limits apply to alarm invocations. If an alarm fault recurs, they want four items: the object id, the `getAlarm()` value, the UTC time the alarm was set, and the matching analytics rows.

`deploy/wfp/alarm-record.py <site> <base url> [hours]` prints all four, read-only, as `@event` lines. It needs `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` and the site's `SPIKE_TOKEN`, plus `WFP_KV_ID` and `HOSTNAME` for the site map's limits.
- **The set time:** every alarm the object sets goes through `setAlarmRecorded` (`alarm-arm.mjs`), which stores `{at, setAt, by}` under `alarm-set`. `/_purgestate` reports it as `alarmSet`. `by` is one of `tick`, `request`, `request-stale`, `purge-request` or `purge-retry`.
- **The limits:** the script also prints the CPU of minutes whose only invocations were alarms, and whether the map's `cpuMs` is below the worst of them.
- **No guesses:** a section it cannot read prints `could_not_measure`. A 403 from `/_purgestate` says which layer refused: the site (the token) or the edge (error code 1010, the client signature; the script sends its own User-Agent).
- **Output:** the invocations are summarized by type and status; `--rows` also prints every alarm and non-success row.
- **Durable Object analytics are read by namespace id, not script name.** A kind a site's object rows carry `scriptName` `__unknown__` (alarm and http alike; measured 2026-11-22 on pfcw1: 0 rows by `scriptName`, 37 by `namespaceId`). So any GraphQL `durableObjects*` query for a site filters by the id that `GET /workers/durable_objects/namespaces` lists for `site-<name>` (class `PhpRuntime`). `durableObjectsPeriodicGroups` has no `scriptName` filter at all.
## Tests (offline)

```sh
node deploy/wfp/tests/dispatcher-test.mjs   # the dispatcher with a stand-in site map and namespace
deploy/wfp/tests/render-test.sh             # the rendered configs and the site names
deploy/wfp/tests/remote-default-test.sh     # the remote packs by default (#394): defaults, render, call order, opt-out
deploy/wfp/tests/ns-state-test.sh           # "is this namespace script gone" (the empty-record case)
deploy/wfp/tests/kv-ready-test.sh           # the wait for a new site map to accept writes
deploy/wfp/tests/wait-site-test.sh          # the wait for a new site to answer from its own user Worker
deploy/wfp/tests/wait-site-edge-test.sh     # a Cloudflare edge 403 or 401 (error code: N) is not the site (#783)
deploy/wfp/tests/snapshot-test.sh           # the isolation snapshots and diff, and site_footprint
deploy/wfp/tests/site-cmd-test.sh           # site add and remove refuse, with no write, when they must
python3 deploy/wfp/tests/bindings-test.py   # the bindings read back: each script binds only its own resources
python3 -I deploy/wfp/tests/bindings-render-test.py   # the REAL rendered configs and secret names through the binding audit (#533, after the pf533 add)
python3 deploy/wfp/tests/cross-test.py      # the isolation verdict: a breach is never read as a pass
deploy/wfp/tests/probe-entry-test.sh        # the probe map entry and the CROSS_OUTBOUND option
deploy/wfp/tests/tf-test.sh                 # terraform validate, fmt, and no account token in the site graph (local: needs terraform)
python3 -I deploy/wfp/tests/fresh-test.py   # the freshness check (#533): red on a miss, not on a site's first snapshot
python3 -I deploy/wfp/tests/tempdir-clean-test.py   # #567: fresh-test, bindings-render-test and lock-race leave no temp directory
deploy/wfp/tests/r2-temp-test.sh            # the temporary R2 credential: the mint, one bucket only, a refresh on expiry (#273)
deploy/wfp/tests/custom-domain-test.sh      # phase B (#138): custom_host, site_host, the shared dispatcher, the Terraform wiring
deploy/wfp/tests/snapshot-wiring-test.sh    # the scheduled snapshot (#533): the site dispatcher render, both scripts' secrets, the deploy paths
deploy/wfp/tests/phase-b-cron-test.sh       # the phase B cron-only copy (#533): no route, no workers.dev, read back; add, remove and schedule wiring
deploy/wfp/tests/shopdemo-ai-search-test.sh   # the shopdemo AI Search script (deploy/ai-search): refuses a ggc-sh JSON, a wrong account, a non-200 answer, chat on outside window-open-chat
deploy/wfp/tests/shopdemo-ai-gateway-test.sh  # the shopdemo AI Gateway and its one policy script: the same refusals, a read-back that differs, a teardown that did not take
deploy/wfp/tests/shopdemo-ai-search-mutations.sh  # one mutant per guard of both scripts, each must turn its test red (CI only)
python3 -I deploy/wfp/tests/no-skyphusion-defaults-test.py   # #1889: no Skyphusion zone, account or subdomain on the up.sh path; red for each default put back
python3 -I deploy/wfp/tests/saas-cf-test.py   # #1975: the Cloudflare for SaaS preflight (on, off, auth refused, malformed) and the zone fallback origin plan
python3 -I deploy/wfp/tests/saas-zone-test.py   # #1889: the SaaS zone gate, five moved blocks, the no-delete plan guard, phase B checks (needs terraform; the provider downloads)
```

### Search index ownership (#2833)

Before an upload, setup reads the index description. A missing, null or
empty description can use the legacy check. The live Worker must already
bind that exact index. A marker for another site fails even with a binding.

If the read fails or the description has the wrong type, setup exits 1
before replacing or binding the index. Check the API response and read
permission before you retry.

`deploy/wfp/tests/search-index-test.sh` checks the return code and API
writes with a local server. It checks the order of the ownership check
and the Wrangler upload in both callers. It does not run a full upload.
