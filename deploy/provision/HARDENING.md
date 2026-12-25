# Provisioning Worker hardening (#182)

The design for the provisioning Worker, built so it CAN be safely routed. The
lead owns the threat model, the security review and the deploy gate; this is the
build and the two decisions that need the lead's sign off (the bundle source and
the two token policies). Nothing here deploys, routes, or mints a token.

## The threat this closes

The old `worker.mjs` POSTed a whole caller-supplied cfg to `provisionSite` with
NO auth, holding `PROVISION_TOKEN`, a token that can mint account tokens. An
unauthenticated POST could upload arbitrary Worker code, bind another tenant's
resources, write DNS in any zone the token reached, and mint fresh tokens: full
account takeover. That is why #182 said do not route it and the CLI was the only
safe path.

## The fix is the opinionation: invert who builds the cfg

The authenticated caller sends ONLY `{ kind, name, domain }`. The Worker builds
everything else from its own trusted config. A caller cannot supply code,
bindings, a namespace, a kv id, a zone, or secrets, because the request parser
(`validateRequest`, server-config.mjs) reads only those three fields and drops
the rest. `worker-test.mjs` proves an injected `modules` / `resourceBindings` /
`namespace` / `kvId` / `saasZoneId` / `secrets` never reaches the account.

`domain` is not free text: it must be a key of the server-owned `WFP_BASES`
allowlist, which maps an owned base domain to its SaaS zone id and workers.dev
subdomain. The caller picks a base by name; it never supplies a zone id. An
unowned domain is a 400.

### Checklist status (all implemented + tested offline)

1. Caller auth, before any op: `Authorization: Bearer <PROVISION_AUTH>`,
   constant-time compare over SHA-256 digests (no byte or length leak), fail
   closed when the secret is unset. Isolated in `authorize()` so a self-serve
   identity layer replaces just that function later.
2. Server-built cfg: `buildServerCfg()` constructs modules, bindings, namespace,
   kvId, hostname, saasZoneId, secrets from env + the base + the bundle.
3. Server-side name validation: `assertValidName` (the shared `SITE_NAME_RE`,
   one source now in `shared.mjs`) runs inside `provisionSite`, not only the CLI.
4. Least-privilege token split: see "Token policies" below.
5. Idempotency: a hostname already in the registry returns the existing site,
   no second create, no overwrite (guarded in `provisionSite` AND pre-checked in
   the Worker to skip the bundle read on a duplicate).
6. Rate limit per caller: the native `RATE_LIMITER` binding, keyed on the
   caller IP for the operator baseline (becomes the identity under self-serve).

## Decision 1: the bundle source (needs the lead's pick)

The Worker needs the pre-built b-dosql / c1 Worker bundle (the `modules`). The
CLI reads it from a disk dir; a Worker cannot. Two options:

- **A. Bundle it into the provisioning Worker itself** (as its own extra modules
  or static assets). Self-contained, one artifact, no external read at provision
  time. BUT the b-dosql bundle carries a PHP `.wasm` plus `.zip` data blobs, so
  it inflates the security-critical Worker, and every WordPress code update forces
  a redeploy of the provisioning Worker (the one artifact we least want to churn)
  just to ship a WP change.

- **B. Read it from a trusted R2 bucket the Worker controls** (a read-only
  `BUNDLES` binding; the operator / bake lane writes vetted bundles under a
  version prefix). Decouples a WP bundle update (push to R2, flip the prefix)
  from redeploying the provisioning Worker, keeps that Worker small and stable,
  and R2 is built for the binary `.wasm` / `.zip` blobs (KV is not). The trust
  property holds because the source is the Worker's own binding, never the
  request; a tenant can neither name nor write it.

**Recommendation: B.** It keeps the security-critical artifact small and stable
and makes bundle rotation a data operation, not a redeploy of the front door.
Implemented as `loadBundle(env, kind)` reading `env.BUNDLES` under
`WP_BUNDLE_PREFIX` (default `bundles/b-dosql/current/`) and `C1_BUNDLE_PREFIX`
(default `bundles/c1/current/`), binary for `.wasm` / `.zip`, text for JS. Wired in
`deploy/provision/wrangler.toml` (the `BUNDLES` R2 binding, bucket `wp-provision-bundles`,
and `WP_BUNDLE_PREFIX`); the bake-lane upload step is the lead's to stand up.

Copy `manifest.json` into the same prefix. When it names `assetsIndexSha256`,
the prefix must also hold `remote-packs-index.json` and the packs at
`assets/_pf/<build-id>/`. `loadPackAssets` refuses the site when that hash is
named and the index is missing (#1036). The built Worker imports the pack
indexes and leaves `opcache.zip` and `site.zip` empty, so a site with no
ASSETS binding answers 503 on every request. `OPCACHE_REMOTE=0` and
`SITE_REMOTE=0` on the add request are refused for that bundle. The packs are
fixed when the bundle is built. A bundle whose manifest does not name
`assetsIndexSha256` is unchanged. The bytes are read after the existing-site
return, so a re-add does not hash them.

## Decision 2: ONE token policy (the lead mints; never minted here)

The c1 'shop' container store path was retired (#214): a store is not a
separate provisioning kind (a store uses 'a'; WooCommerce on b-dosql is experimental and unsupported, #4557). So the provisioning
Worker mints b-dosql ('wp') and approach A ('a', #1455) on a SINGLE restricted
token. The
elevated `SHOP_PROVISION_TOKEN`, which could mint account tokens and edit
Containers, is GONE. Values are env secrets; nothing is in code. Map each group
to its id with `GET /accounts/{acct}/tokens/permission_groups` at mint time.

### `WP_PROVISION_TOKEN` (the ONLY token, restricted)

Account-scoped to THIS account only. Permission groups:
- Workers R2 Storage: Edit  (create the one media bucket; and, for the demo
  reaper, empty + delete that bucket)
- Workers Scripts: Edit  (deploy AND delete the dispatch-namespace script;
  the deploy carries the secret_text bindings atomically, so no separate
  put-secret call; read access, implied by Edit, serves the anti-clobber
  `scriptExists` check and the reaper). There is no separate "Workers for
  Platforms" permission group: dispatch namespaces come under Workers Scripts
  (measured by the lead 2026-11-13; see "The one-click site manager key").
  An earlier version of this list named a "Workers for Platforms: Edit" group.
- Workers KV Storage: Edit  (read for idempotency + the concurrency count, write
  the site-map entry, delete it in the reaper; scope to `WFP_KV_ID` if the API
  supports per-namespace scoping, else account KV edit)
- Zone > DNS: Edit, scoped to the ONE SaaS zone only (place the proxied routing
  record via `ensureProxiedHostname`; delete it in the reaper)

Explicitly NOT in this token: API Tokens (account-token minting), Containers.
**So the Worker holds NO token-minting or Containers capability (c1 retired, #214):
even a full compromise of the provisioning Worker cannot mint an account token,
because its one token lacks that scope.** A plain `/workers/scripts` write is
NOT excluded by the token: the Workers Scripts group that uploads a namespace
script also allows a plain script write, and there is no narrower group
(measured 2026-11-13). So "no plain script write" is enforced by the code only,
not by the token scope. (Correction written 2026-11-13; it supersedes the
earlier claim here that the token lacked the plain-script scope.) The rest of
the #182 containment is enforced by the token scope AND the code
(`provision.mjs` no longer imports `mintScopedR2Token`; `selectToken` maps `wp`
and `a` to the same restricted token; `validateRequest` rejects a 'shop'/'store'
kind). `worker-test.mjs` proves the wp and a paths make no `/tokens` POST and no
plain `/workers/scripts/<name>` write, and run with no shop token in the env. The
former c1 mint/container ops remain in `ops.mjs` as dormant, unreferenced library
code (no provisioning path calls them).

## What is NOT done here (the lead's lane)

Deploy, routing, the `wrangler.toml` bindings (`BUNDLES` R2, `RATE_LIMITER`,
`WFP_BASES` var, `WFP_KV_ID`, the `WP_PROVISION_TOKEN` secret,
`PROVISION_AUTH`), minting the one token, the bake-lane bundle upload, and the
operator-vs-self-serve auth decision (#182 open item; the token-gated baseline is
built to accept that layer in front of `authorize()`). Live validation against a
real account is the lead's gate.

## Config completeness (the functional gap, #182 review)

The security rewrite initially deployed `resourceBindings: []` and no vars, so a
minted b-dosql site would have been missing MEDIA, IMAGES, PHP_RUNTIME, EMAIL and
every runtime var, and would not have run. Closed here.

`wp-site-config.mjs` is now the ONE source for what a b-dosql site must bind. The
Worker (`buildServerCfg`) and the CLI (`buildCfg`) both consume it, so the two
provisioning callers cannot drift from each other. The authoritative generator is
`deploy/wfp/lib.sh` `render_user` (it deploys the same namespace site), and
`tests/wp-site-config-test.mjs` reads `render_user` and `deploy/wfp/bindings.py`
and asserts the shared module matches them, so a change to the generator that is
not mirrored here fails CI without a deploy.

The set, matching `render_user`:
- vars (plain_text): `PHP_ENV` (`USE_ZEND_ALLOC` off), `SITE_ORIGIN` (the site own
  origin, issue #33), `PHP_IN_DO=on`, `PHP_LOCATION`, `PHP_DO_POOL=1`, `DB_IN_DO=on`
- `images` IMAGES, `r2_bucket` MEDIA (the site own `wp-wfp-<name>-media`),
  `durable_object_namespace` PHP_RUNTIME (PhpRuntime), `send_email` EMAIL
- the PhpRuntime v1 migration (declared by `provisionSite` sqliteClasses)
- secrets WP_SALT, SPIKE_TOKEN (added by `provisionSite` as secret_text)

The `SKYPHUSION_*` feature gates (object cache, route cache, theme.json cache,
async email, bootstrap trim, media-write trim) are NOT vars: `index.js` enables
each by default unless its var is `"off"`, gated on `PHP_IN_DO=on` + `DB_IN_DO=on`
+ the MEDIA binding being present. So setting those three preconditions turns the
gates on with no gate var set; the drift test records this.

`deployNamespaceScript` already carries these: vars ride as `plain_text` entries
in the same `bindings` array the op passes to the script-upload metadata, and
`worker-test.mjs` now asserts the deployed metadata contains the vars and the four
resource bindings end to end.

### Two deltas for the lead (not silently closed)

1. **`render_user` and `send_email`: CLOSED.** This note said the WFP generator emits no
   EMAIL binding. That is out of date: `lib.sh` `render_user` renders it through
   `mail-from.mjs --binding` (lib.sh, `mail_binding`), and the live WFP sites carry it
   (bindings API, 2026-11-20: site-ggc, site-ggc-test, site-cf759a; #1056). Since #1056
   it also takes `MAIL_ALLOWED_TO`, the destination allowlist.

2. **`[assets]` and the page cache are not bindings.** `render_user` also sets
   `[assets] directory = build/public` (static files, uploaded via the assets
   API) and `[cache]` / `[exports.Pages.cache]` (the page-cache feature). These
   are not script-metadata bindings, so neither this change nor the old worker
   ships them. `provisionSite` now uploads the remote packs (`uploadDispatchAssets`)
   and sets `pageCache: true` (#1778), but not `build/public`. For a minted site
   to fully match a `deploy.sh`/`lib.sh` site (static assets served, the ~99 MiB
   warmed figure), the bake lane must publish `build/public` into the bundle store
   and `provisionSite` must upload it. Flagged for the box-gate; out of scope for
   the security + binding fix here.

## Adversarial pass residuals (#182, grok)

grok confirmed the core holds (no parser bypass, no SSRF, CF-Connecting-IP is
edge-set and not spoofable, wp never gets the shop token, absent/empty
PROVISION_AUTH cannot pass). Five residuals were folded in:

1. **authorize() requires a STRING** (High). A `PROVISION_AUTH` bound as a Secrets
   Store / KV / R2 object cannot pass: `typeof expected !== "string"` fails closed.
   The mint-time half (confirm `SHOP_PROVISION_TOKEN` is NOT account-wide Workers
   Scripts Edit) is the lead deploy-gate step.
2. **Reserved-name denylist + anti-clobber** (the most important residual).
   `shared.mjs` RESERVED_NAMES / RESERVED_PREFIXES reject www, mail, api, admin,
   and the project's own structural prefixes (site-, c1-, wp-wfp-, wp-woo-), in
   `validateRequest` (400) and `assertValidName` (core backstop). And
   `provisionSite` now calls `scriptExists` before any deploy: a script already
   named `site-<name>` (namespace) or `c1-<name>` (standalone) that is NOT in the
   registry is a foreign/orphaned site, so the provision refuses rather than
   overwrite it. Idempotency only protected a hostname already in the KV map; this
   closes the name-collision clobber a stolen-auth caller could have used.
3. **selectToken is an explicit map** that THROWS on an unknown kind, so a kind
   sneaked past validation can never fall through to the elevated (minting) token.
4. **mint is idempotent by name** (`mintScopedR2Token`): it lists account tokens,
   and if one with the site's litestream name exists it ROLLS that token (same id,
   recovering a usable value) instead of creating a second. This removes the
   retry-after-mint zombie. A true concurrent double-submit of the same NEW name is
   still bounded only by the rate limit + the reserved/collision checks (a stateless
   Worker cannot serialize without a Durable Object lock); noted as the residual.
5. **Minor**: `resolveBase` and `selectToken` use `Object.hasOwn`, so prototype
   keys (`__proto__`, `constructor`) are never treated as a base or a token kind.
   NOT done, by design/scope: a PRE-auth IP rate limit (the 401 path does a SHA-256
   only, no network or Containers cost, so unauthenticated stuffing is cheap; a
   stolen valid secret from many IPs defeats the per-IP limiter and wants a global
   or identity-keyed limit, which ties to the self-serve decision), and genericizing
   the 405 body (an API fingerprint, low value). Both recorded for the lead.

### Token-policy delta from these residuals

- The **anti-clobber** `scriptExists` GET means both tokens need script READ:
  `WP_PROVISION_TOKEN` read on the dispatch namespace script (implied by
  Workers-for-Platforms Edit), `SHOP_PROVISION_TOKEN` read on `/workers/scripts`
  (implied by Workers Scripts Edit).
- The **mint reuse-or-roll** token LIST + ROLL requirement is MOOT after #214: the
  shop/c1 path and its minting token are retired, so the provisioning Worker never
  mints. The `mintScopedR2Token` op stays in `ops.mjs` as dormant library code.

## Two provisioning paths (#182, Conrad 2026-11-08)

The Worker exposes the SAME inverted-cfg core behind TWO front doors, routed by
path. The core (`authorize`, `validateRequest`, `buildServerCfg`, `resolveBase`,
`selectToken`, reserved-name denylist, `scriptExists` anti-clobber, idempotency,
the single restricted token) is shared and unchanged. (The c1 'shop' path and its
elevated token were retired, #214, so there is one token, not two.)

### Path A: private operator provisioning (`POST /`)
A long-lived operator bearer (`PROVISION_AUTH`) and the restricted
`WP_PROVISION_TOKEN` (no minting, no Containers; #214). Kinds: `wp` (b-dosql)
and `a` (approach A / Hyperdrive, #1455). The caller may choose the name
(validated against `SITE_NAME_RE` + the reserved denylist). For `kind: a` the
operator also sends `database` (Hyperdrive config id) and `placement` after
auth; the Worker builds everything else and checks the config (MySQL, caching
off). `plan: "free"` with `kind: "a"` is refused (measured Fail,
`docs/results.md` A Free 2026-11-05). Modest rate limit. The token needs
Hyperdrive Read for kind `a` (#431 ruling 1).

### Path B: public demo provisioning (`POST /demo`)
The public demo front door, anyone can spin a throwaway demo. Every control is
server-side and DEPLOY-BLOCKING, because this is a larger attack and spend surface
than Path A. Implemented in `demo.mjs` + `server-config.mjs`, all offline-tested.

1. **Turnstile, fail closed** (`verifyTurnstile`): the public form solves a
   Turnstile challenge; the Worker verifies the token via siteverify before any
   provisioning. A missing secret, a missing token, a non-200, a network error, or
   `success!==true` all deny (403). No long-lived operator token on this path.
2. **No elevated scope**: Path B uses ONLY `WP_PROVISION_TOKEN` and never
   `SHOP_PROVISION_TOKEN`, so it can never mint an account token. `PATH_B_ENV`
   does not even list the shop token or the operator auth.
3. **Worker-assigned name** (`assignDemoName`): the caller does NOT choose the
   name; the Worker assigns `demo-<16 hex>` in a dedicated lane, and the base is a
   fixed `DEMO_BASE`. A public caller configures nothing (name, domain, modules,
   bindings in the body are all ignored), killing name-squatting and impersonation.
4. **Kind cap** (`validatePublicRequest`): the demo tier mints a b-dosql blog
   (`kind: wp`) only. `kind: shop` (the elevated c1/VPS store) is a 400.
5. **Rate limit, per-IP AND global** (`checkDemoRate`): hour-bucketed KV counters
   in `DEMO_KV`. Over either cap is a 429. FAIL CLOSED on a KV error. Counters are
   bumped only after a demo is accepted (post-Turnstile, post-caps).
6. **Concurrency cap** (`demoConcurrency`): the count of live demo sites in the
   registry (prefix `demo-`). At `DEMO_MAX_CONCURRENT` the next request is a 503
   "demo capacity full". This is the primary SPEND bound.
   Steps 5 and 6 read KV, and a KV read can be stale, so parallel requests could
   each pass them. They are a fast first refusal, not the decision.
6b. **The gate** (`demo-gate.mjs`, the `DEMO_GATE` Durable Object): one object holds
   the per-IP and global hourly counts and the live-demo slots, and decides all
   three caps as one step (calls run one after another). Over a rate cap is a 429,
   no free slot is a 503, and an unreachable gate is a 503 (FAIL CLOSED). A slot is
   held until the demo expires, and is released if the provision fails. With 10
   parallel requests from one IP, at most 3 are accepted (`tests/demo-test.mjs`).
7. **TTL + reaper** (`reapExpiredDemos`, the Worker `scheduled` handler): every
   demo entry is stamped `demo:true` + `expiresAt` + the teardown fields (script,
   bucket, zone). A cron/alarm fires the reaper, which for each EXPIRED demo
   deletes every part through `removeNamespaceSite`, in order: the DNS record,
   the namespace script, the per-site KV namespace, the email queues, the search
   index, the R2 bucket (emptied first), and the KV entry LAST (so a partial
   failure is retried next run). One exception (#1484): the token has no
   Vectorize scope, so a search index it cannot delete (Cloudflare 10000) is
   reported as left behind, the entry is still deleted, and no later run retries it. One site's teardown failure never stops the others
   (a registry read that fails stops the run). A demo cannot persist.

The caps (`DEMO_TTL_MS` 3h, `DEMO_MAX_PER_IP_PER_HOUR` 3, `DEMO_MAX_GLOBAL_PER_HOUR`
60, `DEMO_MAX_CONCURRENT` 20) are tunable consts in `shared.mjs`; the lead sets
finals at deploy.

### Deploy note (the lead's gate)
The strongest deploy shape is a SEPARATE demo Worker bound with only
`WP_PROVISION_TOKEN` (never the shop token), so "the public path never holds the
elevated scope" is enforced by the binding set, not only by the code path. Path B
also needs `TURNSTILE_SECRET`, a `DEMO_KV` namespace, the `DEMO_GATE` Durable Object
(class `DemoGate`, with its migration; both in `wrangler.demo.toml`), `DEMO_BASE` (an
owned base in `WFP_BASES`), and a cron trigger for the reaper. Path A can go live first; Path B
goes live only after the caps + reaper are proven on a real account to actually
tear sites down and actually refuse over the cap.

## Auto-install (#215)

A provisioned site serves but lands at `/wp-admin/install.php` until WordPress is
installed, so a "good as gold" provision (tenant brings name + domain, gets a
READY site) must seed the install. `provisionSite` now, AFTER the script is live and
routable, triggers the install and surfaces the first-login credential.

- **No new token scope.** The install is a request to the site itself, authorized
  by the site's own `SPIKE_TOKEN` secret (the `x-spike-token` header the site
  checks), NOT a Cloudflare API call. The restricted WP token is unchanged; the
  single-token containment holds.
- **Via the dispatch-namespace binding, not public DNS.** The Worker installs
  through `env.DISPATCHER.get("site-<name>").fetch(...)`, which routes DIRECTLY to
  the namespace script the instant it is deployed. This avoids the
  KV->dispatcher propagation window, during which a public
  `https://<host>/_install` 530s for ~30-60s (the #215 deploy-gate bug). The node
  CLI, which has no binding, falls back to public HTTP with retries.
- **Best-effort.** A failed install does NOT fail the provision: it returns
  `installed:false` + an `installNote` (and no password, since none was set), so a
  deployed-but-uninstalled site beats a hard failure. With the dispatch binding it
  should just install on the first try.
- **Order.** The site-map (KV) entry is written before the install (so the site is
  routable either way), then the install runs via the binding, then the entry is
  updated with `installed` + the admin URL/user.
- **Idempotent.** The `/_install` handler is idempotent server-side
  (`is_blog_installed()` returns `{installed:'already'}`), and a re-provision of a
  registered site returns the existing site with NO second install.
- **Credential handling.** A fresh strong admin password (`genSecret(16)`, 32 hex)
  is generated per provision, used for the install, and returned ONCE in the
  provision response (`admin: { url, user: 'admin', password }`) for the operator /
  signup flow to hand to the tenant. The registry stores the admin URL + user but
  NEVER the password; a re-provision surfaces url + user only.
- **Path B demos** install the same way; the throwaway admin login is returned in
  the demo response for the demo session (the reaper tears the whole site down at
  TTL regardless).

## The one-click site manager key: a named widening (#414, lead ruling on #401, 2026-11-13)

The one-click site manager (`deploy/oneclick/`) is a third caller of this core. It runs in the OWNER's own Cloudflare account, for the owner's own sites, behind Cloudflare Access. Its key (the `PAGEFEATHER_KEY` secret, an account API token the owner makes once) uses the **same Workers Scripts group as the operator token of Decision 2** (no narrower group exists, measured 2026-11-13). What is new, and deliberate, is that the site manager's CODE writes plain Workers: each site's front door.

**Why it is needed.** On `workers.dev` each Worker has one hostname, so one dispatcher cannot answer for many sites. Each site gets its own small front-door Worker, `wp-<name>`, which runs `deploy/wfp/dispatcher/worker.js` (phase A of `deploy/wfp`). Making that Worker is a plain `PUT /accounts/{a}/workers/scripts/wp-<name>` plus turning on its `workers.dev` route. No binding can upload a script: the dispatch namespace binding only runs scripts (`get()`). Cloudflare's own Workers for Platforms starter asks for a token with Workers edit for the same reason (`docs/engineering/prior-art.md`).

**What the key can do:** Workers Scripts edit, Workers KV Storage edit, Workers R2 Storage edit, Account Settings read. No zone or DNS permission, no API Tokens permission (it cannot make a token), no Access permission, no Containers permission.

**There is no Workers for Platforms permission group; dispatch namespaces come under Workers Scripts.** Measured by the lead on 2026-11-13: the account's `GET /accounts/{id}/tokens/permission_groups` list has no group named platform, dispatch or namespace, and two new tokens whose only Workers group is Workers Scripts Write each answered 200 on `GET /workers/dispatch/namespaces/wp-wfp`. Our live `PAGEFEATHER_KEY` (`.github/workflows/deploy-oneclick.yml`, #419) is minted with exactly the four permissions above. So the owner's template link in `deploy/oneclick/package.json` is complete as it is. This replaces the earlier text in this section (2026-11-13), which listed a "Workers for Platforms edit" permission and left the link question open.

**What the code does with it, and only this:**

- the core's existing operations (`provisionSite`: the media bucket, the per-site KV, the namespace script, the site map entry, the install);
- `PUT` and `GET` of `workers/scripts/wp-<name>` and `POST .../wp-<name>/subdomain`, for a name that passed `validateRequest` (the name rule plus the caller-reserved names), so the script name is always `wp-` plus a vetted label;
- `GET /accounts`, `GET workers/subdomain`, `GET workers/dispatch/namespaces/<ns>`, and the site map KV, to read state.

**What it refuses (tests in `deploy/oneclick/tests/admin-test.mjs`):**

- Any request with no Cloudflare Access identity (`ctx.access`, which only Cloudflare sets), or with a forged Access header and no identity, or from a signed-in person who is not `ADMIN_EMAIL`. No API call runs before this check.
- A write that does not come from its own page (the `x-pagefeather` header, a same-origin `Origin`, a JSON body).
- A `wp-<name>` Worker that already exists and is not in its site map. The check runs BEFORE anything is made, so the key never overwrites an owner's own Worker.
- Any site without the code lock. The lock is on for every site by default (#461, `site-lock.mjs`). A standard site's render still carries `CODE_LOCK=on` (`wp-site-config.mjs`). A Hyperdrive store's render carries NO `CODE_LOCK`, and its wp-config gets the lock constants from the same `index.js` boot (`index-a-lean.js` reuses that worker). Tests: `admin-test.mjs` (the a-store render has no `CODE_LOCK`, and `lockDefines` gives it the full lock) and `runtime/tests/site-lock.test.mjs`.

**What stays the same.** The operator Worker (`wp-provision`) and the demo Worker keep the restricted token of Decision 2. This widening is only for the site manager's own key, in the owner's own account. The request still chooses only a name and the store checkbox; the Worker builds every binding, the code and the hostname itself (`buildServerCfg`), as for the operator path.

## The Hyperdrive store: one more read, and an undo (#431)

The Hyperdrive store (approach A, PHP in the Worker with the owner's own MySQL through Hyperdrive) widens the site manager's key by ONE read permission: **Hyperdrive Read** (lead ruling 1 on #431: one key, widened). The owner adds it only to use a Hyperdrive store; Site Health shows it as an optional row. The lead read `GET /accounts/{a}/tokens/permission_groups` on 2026-11-13: Hyperdrive Read is id `4d62ccf834df44808bc9283d65c4e4e9` (category `developer_platform`). That API gives only id, name and description, never the `key` the dashboard template link uses, so a link key for Hyperdrive is UNVERIFIED. The link in `package.json` and the README is unchanged, and the README tells the owner to add Hyperdrive Read by hand.

**What the code does with it, and only this:** `GET /accounts/{a}/hyperdrive/configs/{id}` to check a configuration the owner names (MySQL origin, caching off), and `GET .../hyperdrive/configs?per_page=1` for Site Health. It never creates, changes or deletes a Hyperdrive configuration, and it never asks for, sees or stores a database password: Cloudflare takes the password when the owner makes the configuration in the dashboard, and a read never returns it. The manager keeps only `id`, `name`, `host`, `database`, `provider` and the connect time, in the site map under `_db/<id>` (no hostname starts with `_`).

**The request cannot choose the database.** `POST /api/sites` names a connected database by its ID; the manager reads its own `_db/` record, reads the configuration again, and only then passes the ID to `buildServerCfg`. A `hyperdriveId` in the body is ignored (test). The table prefix is made from the vetted site name (`wp_<name>_`). A prefix that already holds WordPress is REFUSED (lead ruling on #483): adopting it would bind the new store to another site's data and admin. The manager has no database access of its own, so the check is the site's install answer (`installed: already`), read before the front door exists; the store is then undone, and those tables are not touched by the manager. A separate database per store is the recommended setup; prefixes stay for one-database hosts.

**The undo.** If a NEW Hyperdrive store fails part way (including a failed install, which for a store almost always means WordPress could not reach the database), the manager deletes what that request made, newest first, each step on its own: the front door `wp-<name>`, the site map entry, the namespace script `site-<name>`, the object cache namespace `wp-wfp-<name>-oc`, the media bucket. These are names derived from the vetted site name, after the anti-clobber check proved the front door was not the owner's own Worker. The undo never touches the database or the Hyperdrive configuration. A standard site keeps its old behaviour (a failed install keeps the site).

**Disconnect** removes only the manager's `_db/` record, and is refused while any site uses that database.

## Every site is code-locked (#458)

`CODE_PERSIST` (#407, #433), which kept wp-admin installs in the site's bucket, is REMOVED: Conrad ruled on 2026-11-13 that core, plugin and theme installs and updates are code deploys, and that dashboard updates are a security risk. Every site now gets `DISALLOW_FILE_MODS` and `DISALLOW_FILE_EDIT` by default (`site-lock.mjs`), not only one-click sites. So a stolen or misused admin login cannot add or change PHP code through wp-admin; code reaches a site only through its build and a deploy. `CODE_LOCK=off` exists for a local or throwaway test instance only, and no deploy tool (deploy/wfp, deploy/deploy.sh, deploy/provision) renders it.

## The provider on the callable doors (#1722)

Path A (`kind: "a"`) takes a `provider` and `cli.mjs add --kind a` takes `--provider` (or `HYPERDRIVE_PROVIDER`). Both derive the sql_mode and `OBJECT_CACHE_VERSIONS` from the one table (`provider-caps.mjs`). The rules:

- **Fixed set, looked up in a `Map`.** `__proto__`, `constructor`, a different case, a non-string, an array or a 10 KB string is a 400 with one fixed text (`provider must be one of: ...`). No value is echoed.
- **From the origin host, exact suffix.** The provider is also read from the Hyperdrive config's origin host: the host is normalised first in one place (trim white space, lower case, strip one trailing dot) and must then be non-empty labels of `a-z 0-9 -` joined by single dots (#1753), so `US-EAST.connect.psdb.cloud`, `us-east.connect.psdb.cloud.` and a host with white space around it are PlanetScale. It must end in `.connect.psdb.cloud` with a host label before it. A plain name with no known suffix (`evil-psdb.cloud`, `x.connect.psdb.cloud.example.com` and `connect.psdb.cloud` itself are such names), or an IPv4 address, is not refused by itself: with no provider stated none is derived, `external` is accepted, and `planetscale` and `azure` are refused. Only a non-empty host that is not in plain form (`a-z 0-9 -` labels, single dots, no empty label) after the trim, lower case and one trailing dot is REFUSED for every provider value: a `/`, an inner space or line break, two trailing dots, a leading dot, an empty label, a full-width letter or full stop, a zero-width space, a port, a URL, userinfo, brackets, percent-encoding, NUL, a `_`, more than 255 characters. The refusal is a fixed text that holds no host (#1753), and such a host is never read as "not PlanetScale". An empty host is "not known". A provider in the body that disagrees with the host (either way) is refused, with no host in the reply. Nothing is written before the check. The check knows PlanetScale by the host name only: behind a CNAME of your own or an IP address it is not recognised, so `planetscale` is refused there, and no provider stated or `external` is accepted without the PlanetScale rules (#1761). Give Hyperdrive the PlanetScale host name itself.
- **No free-text mode on the Worker.** `hyperdriveSqlMode` stays an optional override, checked against the mode names in `provider-caps.mjs` (`NO_BACKSLASH_ESCAPES`, `ANSI_QUOTES`, `PIPES_AS_CONCAT` are never on it). Unset, the mode is the provider's.
- **Order and surface unchanged.** Auth, then rate limit, then body. The provider is read only after both. `validateRequest` still drops every field it does not name; `provider` reaches no module name, binding name, namespace, KV id, zone or secret, only the two vars. Bindings stay JSON through the API. A site that exists is returned as is, before the provider is read.
- Tests: `tests/worker-test.mjs`, `tests/cli-test.mjs`, `tests/provider-caps-test.mjs`, each guard with a mutation (loose suffix, no lower-case rule, no disagreement check, type-only lookup, host ignored).
- **Limit.** The CLI wiring in `main()` is not under a test; `resolveCliProvider` is. The first live run is the proof (#1722).
