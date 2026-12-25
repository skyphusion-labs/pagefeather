# deploy/provision: the Worker-provisionable core (#154, hardened #182)

One provisioning core, two callers. The core is a set of idempotent Cloudflare
API operations written as pure `fetch` + Web Crypto, so the IDENTICAL module runs
inside a provisioning Worker and from a node CLI. No Docker and no wrangler build
at provision time: a vetted worker bundle is built once and reused for every site.

TWO kinds of namespace WordPress site, driven through ONE idempotent code path:

- `wp` (b-dosql): WordPress with PHP and SQLite in one Durable Object.
  WooCommerce on a `wp` site is [experimental and unsupported](../../docs/guide/limits.md#woocommerce-on-the-built-in-database-is-experimental-and-unsupported-4557). A store uses `a`.
- `a` (approach A, #218/#241): PHP-WASM in the Cloudflare WORKER (not a Durable
  Object), with the database on EXTERNAL managed MySQL reached through a
  `HYPERDRIVE` binding. Proven to run full WooCommerce under the measured write
  ceiling (117 to 119 MiB of wasm; see [memory limits](../../docs/guide/limits.md#memory-limits-the-three-figures)), with no container. The entry is `index-a-lean.js` (the lean MySQL client);
  the bundle is built with `ENGINE=a WOO=1 ./build.sh` plus a precompiled OPcache.

`provisionSite` runs the SAME sequence for both (bucket, optional KV namespaces,
namespace script, registry entry, routing record, WordPress install). The only
differences are DATA, not a separate code path: the binding/var set the caller
builds (`bDosqlBindings` vs `aBindings`), whether a SQLite migration is declared
(`sqliteClasses`: `['PhpRuntime']` for `wp`, `[]` for `a`), and whether a KV
namespace is created (`kvNamespaces`: the OC_KV object-cache L2 store for `a`).

The c1 container store (`kind: shop`) was retired in #214 and is gone from every
provisioning path: `provisionSite`, `selectToken`, `validateRequest` and the CLI
all reject it. Design: issue #154. Worker hardening: issue #182 and `HARDENING.md`.

## Files

- `cf.mjs`: the Cloudflare API layer. `cfFetch` (one call, injectable `fetchImpl`
  for tests), `sha256Hex` (used only by the dormant c1 token op), the R2
  permission-group ids and the bucket resource format.
- `setup.mjs`: `setup` and `teardown`, the SaaS-zone shared pieces through the API (#2005; see below).
- `ops.mjs`: the idempotent ops. Used by provisioning: `createR2Bucket`,
  `ensureKVNamespace` (idempotent by title), `freshKVNamespace` (the per-site OC_KV
  namespace on a fresh provision: a namespace already under the site's title is
  deleted and created again empty, so a reused site name never binds an old
  site's cache), `putSecret`, `writeKVMapEntry`, `deployNamespaceScript` (namespace
  script, no build), `ensureProxiedHostname`, `installWordPress`,
  `addCustomHostname`, and the teardown ops. **Dormant, not a live path:**
  `mintScopedR2Token`, `deployContainerWorkerFromDigest` and
  `enableWorkersDevSubdomain` are left over from the retired c1 store. Nothing in
  provisioning calls them, and the Worker's token cannot run them. They stay as
  unreferenced library code only.
- `registry.mjs`: the site list as the KV map itself (each site a hostname entry
  carrying `kind` and its resources). The light #154 option; a separate store is
  the alternative.
- `shared.mjs` (#182): ONE source for the site-name allowlist (`SITE_NAME_RE`,
  `assertValidName`) and the per-site secret generator (`genSecret`), shared by
  the CLI, the orchestration and the Worker so the name rule cannot drift.
- `server-config.mjs` (#182): the Worker's security boundary. Caller auth
  (constant-time bearer), the minimal-request parser (reads only kind/name/domain),
  the owned-base allowlist, the least-privilege token split, the trusted bundle
  loader, and the server-side cfg builder.
- `wp-site-config.mjs` (#182, #241): the ONE source for what a site must bind, so
  the Worker and the CLI cannot drift. `bDosqlVars` / `bDosqlBindings` for a
  b-dosql `wp` site (MEDIA/IMAGES/PHP_RUNTIME/EMAIL + the runtime vars), matched
  against deploy/wfp lib.sh render_user. `aVars` / `aBindings` for an approach-A
  `a` site (MEDIA/IMAGES/HYPERDRIVE/OC_KV/EMAIL + the object-cache, lazy-node and
  PHP_ENV-with-table-prefix vars, and a conditional HYPERDRIVE_SQL_MODE), matched
  against the b2-wordpress spike `[env.a-paid-lean]`. Drift tests check each set
  against its authoritative generator. `siteNames` (#328 PR 1) is the one table of
  derived resource names.
- `wrangler-toml.mjs` (#328 PR 2): `wranglerToml` emits the b-dosql user Worker
  TOML. `deploy/wfp/lib.sh` `render_user` is a thin call into it. Bash helpers
  still supply mail, allow-list, Turnstile, and observability fragments through
  `render_user_parts`. Every golden stays byte-identical.
- `demo-gate.mjs`: the `DEMO_GATE` Durable Object. It decides the demo rate and
  concurrency caps as one step, so parallel requests cannot all pass a stale count.
- `demo.mjs` (#182 Path B): the public demo front door controls, per-IP + global
  rate limit (KV counter, a fast first refusal), the live-demo concurrency cap, and the reaper that
  fully tears down every expired demo (script, bucket, the per-site OC_KV
  namespace, the email queue and its dead-letter queue, DNS record, KV entry).
  `deleteKVNamespaceByTitle` and `deleteQueueByName` treat "not there" as done
  and throw when the list is refused, so the entry stays for the next run.
  A demo site is built locked: it has no `send_email` binding and carries
  `DEMO_LOCK=on`, so it sends no mail and WordPress cannot install, update or edit
  plugin or theme code (`runtime/site-lock.mjs`).
- `tests/`: offline, stub `fetchImpl` (or the global fetch + stub bindings for the
  Worker). Ops, orchestration, CLI parsing, custom hostnames, the hardened Worker
  entry, the two config drift guards (`wp-site-config-test`, `a-site-config-test`),
  and the security unit tests, including the #182 injection / auth / idempotency
  guards. The CLI test checks that `--kind shop` is rejected and that `--kind a`
  requires `--hyperdrive`.

## Callers (one shared orchestration)

- `provision.mjs`: `provisionSite(ctx, cfg)` sequences the idempotent ops for a
  namespace site (`wp` or `a`): media bucket, optional KV namespace(s) (the id is
  injected into the matching binding after create), namespace script with secrets
  as atomic secret_text bindings, registry entry, and the proxied routing record.
  It validates the site name and is idempotent (an existing hostname is returned,
  never re-created). The CLI and the Worker both call it. After the site is
  routable it runs the WordPress install (#215), so a provisioned site is READY
  (not stuck at install.php), and returns the admin credential once. WooCommerce
  is NOT installed here; the site owner enables it inside the site.
- `cli.mjs`: `add --kind wp <name>` or
  `add --kind a <name> --hyperdrive <HYPERDRIVE_ID> --placement <aws|gcp|azure>:<region>|none [--hyperdrive-sql-mode <mode>] [--token-file <new file>]`
  (#1779: stdout is JSON with the install state and the admin URL, user and password, the password once; `--token-file` saves the site token, mode 600, to a NEW file, and the token is never printed; a failed install exits 1 and names the way to finish)
  (#1063: the core refuses an approach A upload with no placement field; `none` is an explicit null)
  (node), `remove <name> --delete-data --confirm <name> [--keep-database] [--no-entry]` (the exit code is 0 done, 1 failed, 2 refused before any write, 3 partly done; `--keep-data` is refused with exit 2 because the site code holds the database, so a wfp site cannot be removed and keep its data), and `update <name> [--placement <region>]` (#782).
  Implements `add`, `list`, `hostname`, `remove` and `update`, for a SaaS-zone site only: with no
  `WFP_SAAS_ZONE_ID` it refuses before any API call and names `deploy/wfp/site`,
  the one operator surface of the reference deployment (#294; #328 makes the two
  paths one site definition). Parses args, loads the PRE-BUILT bundle dir
  (`BDOSQL_BUNDLE_DIR` for `wp`, `A_BUNDLE_DIR` for `a`), generates per-site
  secrets, calls `provisionSite`. The Hyperdrive config id (and whether a strict
  backend needs `HYPERDRIVE_SQL_MODE`) comes from the Phase-1 onboarding step.
  `remove` deletes nothing unless `--delete-data`. Without the flag it prints every part, names the data it
  kept (the site code, which holds the database, and the media bucket), and exits non-zero. With the flag the
  order is traffic first (the custom hostname, then the DNS record), then the code and its resources, and the
  registry entry last, so a failed run can be retried. After a real removal it reads back the entry and the
  code. `--no-entry` removes a half-made site by its derived names. A name with no registry entry is refused
  before any delete. The Analytics Engine dataset has no delete, so it stays.
  `--delete-data` also deletes a kind a site's Hyperdrive config and PlanetScale database that onboarding made (#2053,
  `data-teardown.mjs`): proved first (config bound by the site code, named like the site, on a PlanetScale host and a
  database named like the site, not shared, its login a live password named `hyperdrive`), confirmed by name
  (`DELETE_DATABASE`), deleted in the order site code, Hyperdrive config, database, each read back 404. It uses
  `PLANETSCALE_SERVICE_TOKEN_ID`, `PLANETSCALE_SERVICE_TOKEN` and `PSCALE_ORG` over the PlanetScale API. With no token
  the database is kept, reported with the hand command, and the exit is 3. `--keep-database` leaves both.
  `update` re-uploads the user Worker from the bundle directory. It reads the live script's bindings and sends
  those non-secret bindings again, so it does not drop one and it does not change a plain text value. Secrets
  are not sent again: the upload sets `keep_bindings` to `secret_text`, which keeps every secret of that type
  by name. It sends no migrations block, so the Durable Object and its data stay. It refuses when the live
  script is missing, or when the bindings cannot be read. It does not snapshot and it does not roll back (that
  is `deploy/wfp/site update`). An approach A site needs `--placement <aws|gcp|azure>:<region>` (or a
  `placementRegion` already on the registry entry) so the upload does not leave placement off.
  `--placement none` is refused on update.
  `compatibility_date` and `compatibility_flags` come from the live script details
  (`GET /accounts/{account_id}/workers/dispatch/namespaces/{ns}/scripts/{script}`),
  the fields `result.script.compatibility_date` and `result.script.compatibility_flags`.
  The registry entry recorded at add does not store them. They are not taken from
  `WFP_COMPAT` or from a file in the bundle directory. `--compat-date <YYYY-MM-DD>`
  and `--compat-flags <a,b>` change them on purpose and the command prints the old
  and new values. One flag is added to the live ones (#4408): `enable_request_signal`, when the
  script lacks it and its compatibility date is before 2026-11-17, the date from which it is the
  default. A `--compat-flags` list and a `disable_request_signal` flag are sent as given, and the
  command warns that the site never learns that a client left. A settings read (`GET .../settings`) is not used for this: it can
  answer an older version (#1063). Measured on a live throwaway 2026-11-24 (docs/results.md row "#782 update round-trip").
- `provision.mjs`: `removeNamespaceSite(ctx, opts)` is the ONE removal (#782). The CLI's `remove`, the demo
  reaper (`demo.mjs` `teardownDemoSite`) and the one-click undo (`deploy/oneclick/sites.mjs` `undoStore`, with
  `keepGoing`) all call it, so they cannot drift on what a site is made of.
- `worker.mjs` (hardened, #182): the provisioning Worker, TWO front doors over one
  core. `POST /` is Path A (private operator bearer, b-dosql only, caller names it);
  `POST /demo` is Path B (public Turnstile, demo-tier b-dosql only, ephemeral); the
  `scheduled` handler runs the demo reaper. An authenticated caller
  POSTs ONLY `{ kind, name, domain }`; the Worker builds the whole cfg from its
  own trusted config (bundle, namespace, kv id, zone, bindings, secrets), so a
  caller can neither upload code nor target another tenant's resources. Auth,
  rate limit, server-side name validation, the owned-base allowlist, the token
  split and idempotency all live here + in `server-config.mjs`. See `HARDENING.md`.
  The Worker uses ONE restricted token (KV, Workers for Platforms, R2, and DNS for
  the one SaaS zone). It has no token-minting and no Containers scope.
  **Approach A (`kind: a`) on Path A (#1455):** the authenticated operator may
  send `kind: "a"` with `database` (Hyperdrive config id) and `placement`, the
  same inputs as `cli.mjs add --kind a`. The Worker still builds modules,
  bindings, namespace, kv, zone and secrets. It reads the Hyperdrive config
  (MySQL, caching off) before mint. `plan: "free"` with `kind: "a"` is
  **BLOCKED** (measured Fail: `docs/results.md` A Free 2026-11-05).
  **Provider (#1722):** the body may add `provider` (one of `planetscale`,
  `aws`, `gcp`, `azure`, `vultr`, `external`, the fixed set in `provider-caps.mjs`); the same
  as `cli.mjs add --kind a --provider`. The Worker also reads the provider from
  the Hyperdrive origin host (an exact `.connect.psdb.cloud` suffix on the
  lower-case host is `planetscale`). A body provider that disagrees with the
  host is a 400. The provider gives the sql_mode and the versions default, so a
  PlanetScale Hyperdrive needs no `hyperdriveSqlMode` and no flag from the
  caller; `cli.mjs add --kind a` does the same by reading the Hyperdrive config
  (it now needs Hyperdrive Read, as the Worker does). Free
  single-site is `deploy/deploy.sh`, not this Worker. Path B (`/demo`) stays
  `wp` only. A live HTTP Path A measure row is not yet in `docs/results.md`
  (unmeasured until that deploy).

## Custom hostnames (end users bring their own domain)

`addCustomHostname` (ops.mjs) attaches an end-user vanity domain to the SaaS zone's dispatcher via Cloudflare for SaaS, in TWO ownership modes that differ ONLY in who places the DNS records:

- **managed**: the customer's zone is on an account we control; the op places the CNAME + DCV record via the API (hands-off). The agency-holds-the-domain case.
- **delegated**: the CUSTOMER holds the domain; the op touches none of their DNS and RETURNS the exact records for them to add (the CNAME target + the DCV name/value), then polls to active. With `dcvDelegation`, it also emits the one-time `_acme-challenge` delegation CNAME so certificate RENEWALS auto-validate without the customer re-doing DNS each cycle.

**Anti-hostage, and it is the selling point, not a caveat:** in delegated mode the customer keeps their domain and registrar, CNAMEs to us, and can repoint away at any time; we never hold their domain. The test asserts delegated mode writes nothing to the customer's DNS. The registry records per site: `domainOwner` (agency or customer), `customHostname`, `customHostnameId`, `customHostnameState` (via `updateSite`).

## Shared pieces: setup and teardown (#2005)

`setup.mjs` makes the shared pieces of a SaaS zone through the Cloudflare API, in node, with no clone, Terraform, Python or
Wrangler. `main(argv, env)` takes `setup` or `teardown`; the `pagefeather` bin (#2003) dispatches to it.

```
WFP_SAAS_ZONE_ID=<zone id> WFP_SAAS_FALLBACK=<fallback.zone.name> CLOUDFLARE_API_TOKEN=<setup token> \
  pagefeather wfp setup --zone-name <zone.name>
pagefeather wfp teardown --zone-name <zone.name>      # a dry run: it prints the plan and changes nothing
pagefeather wfp teardown --zone-name <zone.name> --yes # deletes
```

Read the token from a mode 600 file or `read -rs`; never type it on the command line. `--zone-name` is required and must equal
the name that `WFP_SAAS_ZONE_ID` resolves to (an id alone is not accepted). Exit codes: 0 done (or a dry run), 2 refused, 3 `teardown --yes` finished what it may but left the namespace or site map behind (not complete), 1 failed. Every line the bin prints, a refusal included, goes through the secret scrub.

**Read-back budget (`PF_READBACK_S`).** Cloudflare lists lag for seconds after an accepted write or delete. `setup` polls the read-back of every piece it creates (the Worker marks, the workers.dev switch, the namespace, the site map, the floor rules, the record, the fallback origin, the route), and `teardown --yes` polls every read-back after a delete, instead of reading once. A 404 or an answer that is not yet equal counts as "not yet". A 401, a 403 or any other error is not lag: it fails at once, with no retry. The budget is **180 s by default**, with growing pauses (1, 2, 4, 8, then 15 s each). Set `PF_READBACK_S` to a whole number of seconds from **10 to 900** to change it, for `setup` and for `teardown`; any other value (empty, a sign, a decimal, text, out of range) is refused by name before any API call, exit 2. `PF_TEARDOWN_READBACK_S`, the name in 0.4.2, is still read when `PF_READBACK_S` is not set. Past the budget the error is the plain "did not read back" (setup) or "was deleted but does not read back gone" (teardown); run it again, it works on a partial set. If setup cannot READ the mark of a Worker it uploaded, it says "the mark could not be read back" and that setup can run again (a marked Worker is resumed). It says "delete by hand" only when the tags read answered and the mark was absent. Measured lag, **upper bounds only** because nothing was read in between (np1209 exit proof run 1, pagefeather 0.4.1): the zone fallback origin up to ~80 s, the http_ratelimit rules up to ~25 s, the custom rules up to ~25 s. The tag read of the outbound Worker answered 10007 right after the upload on a fresh box (np1209, 0.4.2; pagefeather#2093). A refusal 1039 on the fallback origin has taken over a minute to clear before (#1983); that delete has its own retry (five tries), separate from this budget.

**What setup makes, in this order** (the names are those of `deploy/wfp/terraform/shared` and the dispatcher template):

1. the Worker `wp-wfp-outbound` (`deploy/wfp/outbound/worker.js`);
2. the dispatch namespace `wp-wfp`;
3. the KV site map `wp-wfp-sites`;
4. the Worker `wp-dispatch` (`deploy/wfp/dispatcher/worker.js`), with the bindings of its template and the flag `enable_request_signal`;
5. the floor WAF, two rulesets: custom (`block_wp_probe_paths`, `challenge_author_enumeration`, `block_xmlrpc`) and rate limit
   (`block_wp_login_burst`): the Free table of `waf.tf`, on every plan;
6. the proxied AAAA `100::` fallback record, then the zone fallback origin;
7. the `*/*` route to `wp-dispatch`, LAST. A ruleset that is refused stops the run before the route.

The two Workers get no workers.dev address and no preview URL (set off and read back).

**Before any write** it reads everything and refuses (exit 2, nothing written) when:

- Cloudflare for SaaS is off for the zone, or this cannot be confirmed;
- the zone is not in the resolved account, or `--zone-name` is not its name, or the fallback is not inside it;
- the zone is IN USE: any Worker route, any proxied DNS record or any custom hostname. The `*/*` route sends every proxied host
  of the zone to the dispatcher, so use a zone made for this. No flag accepts an existing route or record;
- ANY piece already exists without the setup mark: it never adopts or overwrites (never a PUT over a ruleset that holds rules);
- any read fails or is not the documented shape (never read as "none");
- the token lacks a permission the reads need: ALL gaps are listed in one message.

**The mark.** Setup tags the two Workers (`pagefeather-setup`), puts the same words in the fallback record's comment and begins the
description of each ruleset with them. A ruleset counts as done only when its rules equal the floor table (expression, action, enabled, rate limit); otherwise setup makes it again (it never holds a rule of yours). Every run reads `/subdomain` of each marked Worker and turns workers.dev and previews off when either is on. A Worker or ruleset is "absent" only when the account Worker list or the zone ruleset list does not hold it, and a 404 counts only on the code that piece answers; any other 404 is a refusal. Right before the route, the routes, proxied records and custom hostnames are read again. A run that stops part way leaves marked pieces: run `setup` again and it continues over
them, or run `teardown`, which works on a partial set.

**Teardown** is a dry run unless `--yes`. It refuses (exit 2) while the namespace script list OR the site map lists any site (both
reads must be empty, and each is read again just before its delete), and it refuses a piece without the mark, naming it. It deletes
by exact name or id, in reverse order (route, fallback origin, record, rules one by one by `ref`, `wp-dispatch`, site map,
namespace, `wp-wfp-outbound`), and reads each back gone (the map read covers every page). A site map is deleted only by the id the dispatcher's own binding names.
A rule of yours in a ruleset setup made stays; that ruleset keeps the setup mark in its description, so setup refuses the zone and teardown names it until you clear the description or delete the ruleset by hand.

**Not in Terraform state. Never mix this with `deploy/wfp/up.sh` on one account.** Setup refuses a deployment that up.sh made (its
pieces have no mark) and teardown will not delete it. The other way is not guarded: up.sh may adopt or fight pieces made here.

**The token** (setup and teardown only; make it, use it, delete it; give it an end date). Zone permissions on "Specific zone: the
SaaS zone", account permissions on the one account:

| Scope | Permission |
| --- | --- |
| Zone | Zone Read |
| Zone | Workers Routes Edit |
| Zone | DNS Edit |
| Zone | Zone WAF Edit |
| Zone | SSL and Certificates Edit |
| Account | Workers Scripts Edit |
| Account | Workers KV Storage Edit |

A read cannot prove a write permission, so a token that passes the reads can still fail at a write. A site token (`site add`) needs
no WAF and no route permission.

**Limits.** The namespace and the site map cannot carry a mark. Teardown deletes them only when a marked `wp-dispatch` binds them (and both are empty); with only a marked `wp-wfp-outbound` it leaves them, keeps the outbound Worker as the anchor that finds them again, says "NOT complete" and prints no done line (run setup again to finish, then teardown). Every list setup reads must answer a list, and a Worker or ruleset is "absent" only when the list omits it AND the confirming read is the 404 of that piece. A Worker that was uploaded but could not be marked is refused by setup and teardown both: setup names it, and you delete it by hand. A finished deployment that has sites in the zone is reported as "already complete"; the zone-in-use refusal applies to a setup that is not complete. A failed ruleset whose rules read back unequal is never counted as done, so a changed expression makes every rerun PUT again. The WAF is the floor only: no Cloudflare Managed Ruleset and no xmlrpc flood limit on Pro and up (`up.sh` installs
them). `block_xmlrpc` turns off a site that set `XMLRPC=on`. Rate limits count per IP and per colo. The outbound Worker passes every
request on (no allowlist), as on `up.sh`. The Worker tags, the per-Worker subdomain and the fallback origin endpoints are written
from the Cloudflare docs; the live proof is the sprint's exit run.

Tests: `node deploy/provision/tests/setup-test.mjs` (a fake Cloudflare API: order, every refusal, teardown refusals, a dry run
with no write) and `bash deploy/provision/tests/setup-mutations.sh` (each guard broken in a copy; the suite must go red).

## Not built here

The core never builds a bundle. A vetted worker bundle (b-dosql, or approach A
built with `ENGINE=a`) is built once and published to the Worker's trusted R2
bucket (see `HARDENING.md`, bundle source).

## The `pagefeather` command (npm package shell)

To list the commands without a clone, run `npx pagefeather@0.7.2 --help`. From a checkout, run `node bin/pagefeather.mjs --help`.

- The standalone browser sign-in pilot uses the installed Wrangler CLI. Run `pagefeather auth cloudflare login --profile work` in a terminal,
  then `pagefeather auth cloudflare status --profile work` to check the selected account. If the session can see several accounts,
  set `CLOUDFLARE_ACCOUNT_ID` to the one you want. The status command only reads account information.
- Run `pagefeather site list --profile work` or `pagefeather site add <name> --profile work` to use that session.
  Use a Wrangler version with named profiles, the `auth token` command and OS credential storage, such as 4.107.0.
  Pagefeather requires that storage for interactive login and disables Wrangler telemetry and disk logs for these commands.
  The profile lives in Wrangler on your machine. Pagefeather reads the access token into memory for each run.
  Use your existing API token for unattended runs and Workers for Platforms.

- `pagefeather wfp site add|remove|update|hostname|list ...` is `deploy/provision/cli.mjs`.
  `wfp site list` prints a sorted JSON array of hostnames from the SaaS deployment's KV site map.
  It requires `WFP_SAAS_ZONE_ID` and a Cloudflare API token with Workers KV Storage Read.
  Set `WFP_KV_ID` to select the map, or the CLI looks up `wp-wfp-sites` by title.
  For a Terraform-managed reference deployment, run `./deploy/wfp/site list` in the clone using the deployment's state backend.
- `pagefeather db create azure|planetscale ...` or `pagefeather db attach external|aws|gcp ...` is `deploy/onboard/onboard.mjs`. `azure` needs an explicit host and placement. `vultr` is refused through the package: it runs Terraform from a folder the package does not ship. Use a clone for it.
- `pagefeather --version` and `--help`.

Rules:

- The package ships an exact list of files (`tests/package/golden-files.txt`). It has no dependency and no install script. The version in `package.json` must equal `VERSION`; a test fails when they differ.
- Every secret comes from the environment or from a mode 600 file. Read a token with `read -rs CLOUDFLARE_API_TOKEN; export CLOUDFLARE_API_TOKEN`. The command refuses an argument that looks like a key or equals a secret in the environment.
- One error door prints every error with the token values removed.
- Before the first write, `site add|remove|update|hostname add` and `onboard` print the effective settings to stderr: the account, the zone, the hostname, the namespace, the site map id, and the names (never the values) of the overrides that are set. Read it before you go on.
- The command writes nothing inside the package folder (the npx cache). It writes only to paths you name.
- `pagefeather wfp site add --kind a` with no `A_BUNDLE_DIR` fetches the approach A release bundle for this package version and checks it against the pin in the package (#2004). A kind wp (b-dosql) site needs `BDOSQL_BUNDLE_DIR`, a bundle folder you built from a clone: the package ships none.

Worker status reports public-homepage health as healthy, unhealthy, unreachable, or unknown. Unknown means the CLI could not determine the homepage URL. The health reason distinguishes a missing workers.dev subdomain, denied access, a network error and other lookup failures. A 404 confirms absence only with error code 10007. Status uses fixed reasons for ownership, active version, backup and subdomain read failures. Add and doctor also omit provider details from subdomain failures. Unreachable means the CLI knew the URL but the homepage did not answer. Unknown and unreachable return exit 3 (incomplete).
