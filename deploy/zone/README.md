# deploy/zone: the zone cache lever in front of the WordPress Worker

This package puts the Cloudflare ZONE cache in front of a WordPress Worker, as
code. It is the answer to CR #18 and the "edge / zone cache + purge-on-publish"
item of the #201 Phase 1 productization. It is for people who run WordPress and
know a LAMP stack, not Cloudflare internals. The tool applies the Cloudflare
settings; the site operator never opens a Cloudflare setting by hand.

This is the ZONE edge cache (Cloudflare Cache Rules), one layer ABOVE the
Worker's own in-worker page cache. On a zone-edge hit the Worker is not invoked
at all.

## Why a Worker needs this

A Worker on a route runs BEFORE the zone cache. So a plain Worker route does not
get the zone edge cache at all. To put the zone cache in front, the Worker must
be the ORIGIN behind a proxied hostname. A Workers Custom Domain does exactly
this. In the dedicated mode, `apply.sh` attaches the hostname to the Worker as a
Custom Domain, then writes the cache rules.

## Which zone this applies to (placement decision)

Cache Rules require a real proxied zone; a `*.workers.dev` host has no zone and
no zone cache. There are two placements, and this package supports both:

- **Dedicated zone, one site (MODE=dedicated, the default).** A bring-your-own
  -domain site (#157) on its own zone. `apply.sh` attaches the one hostname to
  the Worker and writes a per-hostname cache ruleset. This is the path proven on
  `posterntesting.com` for CR #18.
- **SaaS home zone, many tenants (MODE=multitenant).** One zone (e.g.
  `skyphusionwp.dev`, zone id `a18f75d980042a17bec427edc6b04592`, Pro plan)
  terminates many tenant hostnames via Cloudflare for SaaS custom hostnames.
  Here the cache rule is NOT keyed to one hostname; it matches a tenant-host
  expression and the zone is managed as ONE ruleset applied ONCE. See
  "Multi-tenant" below.

Cache Rules (free, as code, reversible) are the right placement for both. APO is
a paid, manual overlap; see "APO" below.

## Multi-tenant cache-key safety (the correctness/security question)

On the SaaS home zone, many tenants share one zone. The question is whether
tenant A's cached HTML could ever be served to tenant B. The answer is NO,
because of the cache key:

- **Cloudflare's DEFAULT cache key already includes the Host.** Verified in the
  Cache Keys docs: a default cache key is the "Full URL: scheme, host, URI with
  query string". A Cloudflare Trace of a request shows the host inside the key
  object and the key string (`...::::https://example.com/...`). So the same path
  on two different tenant hosts is two different cache entries.
- **This ruleset sets NO custom cache key.** It relies on the default, which is
  exactly what multi-tenancy needs. We deliberately do not add a custom Host
  cache-key component, for two reasons: it is redundant (Host is already in the
  default key), and the custom **Host** cache-key component is **Enterprise
  only** (Free/Pro/Business cannot set it; `skyphusionwp.dev` is Pro). Trying to
  "add host to the key" would fail on plan and buy nothing.

Do not add a custom cache key to these rules on a non-Enterprise zone. If a
future rule ever does set a custom cache key, it must keep Host in the key, or
one tenant's page can be served to another.

## WooCommerce / logged-in safety (the ordering fix and the bypass set)

Caching a cart, a checkout, or a logged-in page is the failure mode. Two things
make this safe, and the first is a correctness fix over the first cut of this
package:

### 1. Rule ORDER: last match wins

Cloudflare Cache Rules are stackable and use **last-match-wins** for the
non-terminating `set_cache_settings` action (Cloudflare docs: "for
non-terminating actions the last change made by rules in the same phase will
win"). A cart or logged-in request matches BOTH the cache rule (by host) and the
bypass rule (by cookie/path). Therefore the **bypass rule must be LAST**, so its
`cache:false` overrides the cache rule's `cache:true`.

The ruleset is ordered `[cache, bypass]` for this reason. The first cut ordered
them `[bypass, cache]`, which (under last-match-wins, not the first-match-wins of
the old Page Rules) would have let the cache rule win and **cached the cart**.
This is the classic Page-Rules-to-Cache-Rules migration trap; it is fixed here.

### 2. The bypass conditions (enumerated)

The bypass rule (`cache:false`) fires on any of:

- **Path**: `/wp-admin`, `/wp-login`, `/wp-json`, `/wp-cron`, `/cart`,
  `/checkout`, `/my-account`, `/wp-comments-post`, `/skyphusion-invoice`, and
  every operator path under `/_` (`/_build`, `/_dbexport`, `/_dbcounts` and the
  rest). The deploy tools call the operator paths with GET over the public
  origin, and the cache key is the URL, not the token header, so an operator
  response must never be stored at the edge.
- **Query** (`http.request.uri.query contains ...`): `rest_route=` (the REST
  API alias that does not use `/wp-json`) and `wc-ajax=` (WooCommerce AJAX).
- **Header**: any request that carries an `Authorization` header (Application
  Passwords, Basic auth). Those responses are per user.
- **Cookie** (`http.cookie contains ...`):
  - `wordpress_logged_in` (covers `wordpress_logged_in_<hash>`): any logged-in
    user.
  - `wp-postpass`: password-protected post reader.
  - `wp-settings` (covers `wp-settings-<id>` and `wp-settings-time-<id>`): a user
    with saved admin/profile preferences.
  - `comment_author` (covers `comment_author_<hash>` etc.): a commenter who sees
    their own pending comment.
  - `woocommerce_` : the whole WooCommerce family. This one substring also
    matches `wp_woocommerce_session_<hash>` (the WooCommerce session cookie),
    `woocommerce_items_in_cart` and `woocommerce_cart_hash` (a non-empty cart),
    and `woocommerce_recently_viewed`. So any shopper with a session or a cart
    bypasses the edge cache.
- **Method**: any non-GET request (`http.request.method ne "GET"`).

`deploy/zone/tests/cache-ruleset.test.mjs` checks both ruleset files: the bypass
rule is last, it names every condition above, and, parsed and evaluated against
sample requests, it bypasses each per-user and operator request and no plain
anonymous page.

Tradeoff noted: `woocommerce_recently_viewed` is set when an anonymous visitor
views a product, so a browsing shopper bypasses the edge cache on subsequent
product views. That lowers the hit rate for active shoppers but is the safe
(correct-over-fast) choice the issue calls for; anonymous visitors who have not
interacted with the store still get edge-cached pages.

## The measured finding (CR #18, 2026-11-08)

Measured live on `posterntesting.com` (dedicated mode):

- Without the rule: the Worker's own Cache API serves the HTML (a `cf-cache
  HIT`, about 0.15 s), but the Durable Object still runs on every request.
- With the rule: the ZONE edge serves the HTML. The `Age` header grows across
  repeat requests (0, 3, 6, 9, 13). On an edge hit the Worker is NOT invoked:
  zero Workers requests, zero Durable Object CPU, and no isolate memory pressure
  for an anonymous cached page view.
- Warm latency is about the same (around 0.15 s, both served from the colo).

The win is cost, capacity, and less exposure to the measured write ceiling
(117 to 119 MiB of wasm; see [memory limits](../../docs/guide/limits.md#memory-limits-the-three-figures)), not latency. `browser_ttl` is 0, so the browser does not cache the HTML; only the
edge does. (The reorder above does not change this result: an anonymous page
still matches only the cache rule.)

## What apply.sh changes

### MODE=dedicated (default)

1. A Workers Custom Domain: `HOSTNAME` points at the Worker `WORKER_SERVICE`, so
   the Worker is the origin behind the proxied hostname.
2. Two rules in the zone `http_request_cache_settings` phase (from
   `cache-ruleset.json`), in this order:
   - Rule 1 makes the host eligible for the edge cache, with `edge_ttl` mode
     `bypass_by_default`: the zone stores an answer only when the answer's own
     cache headers allow it. `browser_ttl` is 0. See "What the zone stores".
   - Rule 2 (LAST) bypasses the cache for the paths, cookies and methods listed
     above, overriding rule 1 for any dynamic/session request.

### MODE=multitenant

1. No Custom Domain attach (the provisioning core attaches tenant hostnames).
2. One zone-wide ruleset (from `cache-ruleset.multitenant.json`): the same two
   rules, but the cache rule matches `CACHE_EXPR` (the tenant-host expression)
   instead of one hostname. Tenants stay isolated by the default Host-inclusive
   cache key.

Neither mode creates DNS, enables APO, or changes anything else on the zone.

### The owner check, before any change (issue #282)

Writing a phase entrypoint REPLACES every rule in the phase. So `apply.sh` and `destroy.sh` first read
the zone's `http_request_cache_settings` entrypoint (`owner-guard.sh`). They go on only when the phase is
empty, or every rule in it is one this package writes, matched by the rule descriptions of the two
templates. Otherwise they stop with exit 3, name the rules they found, and change nothing: no Custom
Domain, no ruleset. A phase that cannot be read is also a stop (exit 1), never "no owner". Set `FORCE=1`
only once this package is meant to own the zone's cache phase. This came from ggc.sh, whose own
Terraform owns that phase (its storefront HTML is never cached): a run here on 2026-11-09 replaced
those rules. Test: `tests/owner-guard-test.sh`.

## What the zone stores

The Worker decides (#5069). The cache rule does not override its cache headers: an answer with
`no-store` or `private`, an answer that sets a cookie, and an answer with no cache header are not
stored (Cloudflare cache docs, "Cache Rules settings" and "Default cache behavior"). The bypass rule
is a second layer.

**Set `PAGE_CACHE_ZONE_TTL` on the Worker. Without it this zone rule gives no useful hit.** The
Workers Cache in front of the Worker still works. The Worker's edge directive
(`cloudflare-cdn-cache-control`) is used by that cache and does not go further, so the zone sees only
`cache-control: no-cache` on a page.

- The value is whole seconds, 1 to 31536000. Any other value is off, with one log line.
- The Worker sends `cdn-cache-control: max-age=N` only on an answer that it stores itself. This
  includes a stored 301 or 404. It removes a `cdn-cache-control` that WordPress or a plugin set.
- When `PAGE_CACHE_PRODUCT_TTL` is set, a product, shop or category page gets the smaller of the two.
- With `PAGE_CACHE_TTL=0` the Worker stores no page, so the zone stores no page.
- **A Worker purge does not reach the zone copy.** A page can be old for up to N seconds. To remove
  it sooner, use "Purge on publish" below, or purge the host on the zone (dashboard Caching, or
  `POST /zones/{zone_id}/purge_cache`).

`deploy/deploy.sh` and `deploy/wfp` render the variable from the environment:
`PAGE_CACHE_ZONE_TTL=3600 ./deploy/deploy.sh` (variant `b-dosql`).

**Files that are not pages** follow their own headers in the same way. Built files under
`/wp-includes/` and `/wp-content/` send one year (`runtime/assets/_headers`). Uploads that the Worker
reads from R2 send `private`, so the zone does not store them.
Uploads that are built into the Worker's files send `max-age=0, must-revalidate`.

**Change from earlier versions.** Rule 1 used to set `edge_ttl` to `EDGE_TTL` with
`override_origin`, which ignored the Worker's headers. `EDGE_TTL` now has no effect and `apply.sh`
warns when it is set. For each site that had the old rule, in this order:

1. Deploy the Worker. Set `PAGE_CACHE_ZONE_TTL` if the zone must keep pages. The old rule ignores
   the new header.
2. Run `apply.sh`.
3. Copies stored under the old rule stay until their old life ends. Purge the host once after this
   change.

**Limits of a long zone life.**

- A stored 404 or 301 stays after the page is published or the redirect changes.
- A page that the owner deletes or unpublishes stays, unless purge on publish is on.
- A page that holds a guest nonce stops working after about 12 to 24 hours.

For a shop, use a life under 12 hours (43200 seconds).

**Not measured.** The measurement above (CR #18) was made with the old rule and before the Workers
Cache. No zone hit has been measured with the new rule. A live zone must show: that the zone still
stores in front of the Custom Domain, that `cdn-cache-control` arrives there, and what the zone does
with a `no-cache` answer.

If `cloudflare-cdn-cache-control` does reach the zone, it ranks above `cdn-cache-control`. The zone
life is then the Worker's, and with `PAGE_CACHE_ZONE_TTL` off the zone still stores pages for
`PAGE_CACHE_TTL`. It is the same set of pages. The live run must measure this.

## Use

Dedicated (one site, its own zone):

```
CLOUDFLARE_API_TOKEN=... ACCOUNT_ID=... ZONE_ID=... \
  HOSTNAME=wp.example.com WORKER_SERVICE=my-worker \
  ./deploy/zone/apply.sh
```

Multi-tenant (SaaS home zone, applied ONCE for the whole zone):

```
CLOUDFLARE_API_TOKEN=... ACCOUNT_ID=... ZONE_ID=a18f75d980042a17bec427edc6b04592 \
  MODE=multitenant \
  CACHE_EXPR='(ends_with(http.host, ".skyphusionwp.dev")) and (http.host ne "skyphusionwp.dev")' \
  ./deploy/zone/apply.sh
```

`CACHE_EXPR` above is an EXAMPLE. The exact tenant-host expression for
`skyphusionwp.dev` must be confirmed against the live zone before applying: it
must match every tenant hostname (subdomain tenants and any BYO custom hostnames
on the SaaS zone) and must EXCLUDE the control-plane / apex host, or the control
plane's anonymous GETs get edge-cached with `browser_ttl` 0. The PUT replaces the
whole entrypoint, so run multitenant mode ONCE for the zone, never per tenant (a
per-tenant apply would wipe the other tenants' rules).

Both modes are idempotent. Reverse:

```
# dedicated
CLOUDFLARE_API_TOKEN=... ACCOUNT_ID=... ZONE_ID=... HOSTNAME=wp.example.com \
  ./deploy/zone/destroy.sh
# multitenant (clears the zone-wide ruleset; tenant hostnames untouched)
CLOUDFLARE_API_TOKEN=... ACCOUNT_ID=... ZONE_ID=... MODE=multitenant \
  ./deploy/zone/destroy.sh
```

## Lead test procedure (apply is the lead's deploy gate)

Run against a real zone with a scoped token. This proves the three behaviours the
issue requires: an anonymous page is served from the edge, a cart/logged-in
request bypasses, and a publish purges then re-caches.

1. **Anonymous GET is an edge HIT.** Request the home page twice as a stranger
   (no cookies):

   ```
   curl -sI https://<host>/ | grep -iE 'cf-cache-status|age|cache-control'
   curl -sI https://<host>/ | grep -iE 'cf-cache-status|age|cache-control'
   ```

   Expect `cf-cache-status: HIT` and an `Age` that GROWS on the second request.
   A growing Age means the zone edge is serving and the Worker is not invoked.

2. **A cart/session cookie BYPASSES.** Repeat with a WooCommerce cookie and with
   a logged-in cookie:

   ```
   curl -sI -H 'cookie: woocommerce_cart_hash=abc' https://<host>/cart/ \
     | grep -i cf-cache-status
   curl -sI -H 'cookie: wp_woocommerce_session_1=zzz' https://<host>/ \
     | grep -i cf-cache-status
   curl -sI -H 'cookie: wordpress_logged_in_1=zzz' https://<host>/ \
     | grep -i cf-cache-status
   ```

   Expect `cf-cache-status: BYPASS` (or `DYNAMIC`) on all three. Confirm the
   same for a POST: `curl -sI -X POST https://<host>/` is never a HIT.

3. **Multi-tenant isolation (multitenant mode only).** Request `/` on two
   different tenant hosts and confirm each returns its OWN page (compare a
   tenant-identifying string in the body), both as edge HITs. The default
   Host-inclusive cache key keeps them separate.

4. **Publish purges, then re-caches.** With the purge-on-publish plugin deployed
   (see below), warm the cache (step 1), then publish or edit a post. The next
   anonymous GET of that URL is a MISS (the purge cleared the edge), and the GET
   after that is a HIT again (re-cached):

   ```
   # after publishing /hello-world/
   curl -sI https://<host>/hello-world/ | grep -i cf-cache-status   # MISS
   curl -sI https://<host>/hello-world/ | grep -i cf-cache-status   # HIT
   ```

   Verify in the Cloudflare dashboard (or Trace) that the purge call hit only the
   changed URLs, not `purge_everything`, for a single-post edit.

## Product site (www.pagefeather.dev, CR #1461)

The marketing host used this package with `EDGE_TTL=31536000` (one year). To keep that
life, its Worker needs `PAGE_CACHE_ZONE_TTL=31536000`; follow the three steps in "What the zone
stores". Command: see [site/README.md](../../site/README.md).

**Purge on update is UNBUILT for that site.** The long life is set on purpose. A
publish can stay stale until the life ends or a manual purge. Do not document
purge-on-publish as live for pagefeather.dev until the purge path is wired and
measured there.

## Purge on publish (issue #205, the other half of #18)

With `PAGE_CACHE_ZONE_TTL=N`, without a purge a published change is stale at
the zone for up to N seconds. The
purge-on-publish path (proven, in `runtime/`)
closes that:

- `php/zone-cache-purge.php` (a gated mu-plugin) hooks `transition_post_status`
  (publish/unpublish/trash of a viewable post type), `comment_post` and
  `transition_comment_status` (approved comments), and `switch_theme` /
  `customize_save_after` / `wp_update_nav_menu` (site-wide -> purge the site's own host).
- For a post it queues the permalink, the home page, the main feed and the
  post's comments feed. Archive pages are left to `PAGE_CACHE_ZONE_TTL` (the issue's
  trade-off).
- It batches every URL a request produces into ONE call at `shutdown`, deduped.
  Over 30 URLs, or a site-wide change, falls back to a purge of the site's own
  host, `{ hosts: [<host>] }` (Free allows 30 URLs per purge-by-URL call). A zone
  can hold many sites, so a site never purges the whole zone: `index.js` drops any
  URL that is not on the site's own host (`SITE_ORIGIN`), and with no own host it
  purges nothing.
- The call goes PHP -> `index.js` (`purgeZone` op, via `post_message_to_js`) ->
  `purge-zone.mjs` helpers -> `POST /zones/{zone}/purge_cache`. The scoped Cache
  Purge token (`PURGE_TOKEN`) and zone id (`PURGE_ZONE`) live in the WORKER; PHP
  never sees the token (same boundary as the AI alt-text binding).
- Purge by URL is on Free; cache-tag purge is Enterprise only, so the URL list is
  the portable path.
- Gated: the Worker injects `define('SKYPHUSION_CACHE_PURGE', true)` only when the
  DO profile is on and both `PURGE_TOKEN` and `PURGE_ZONE` are present
  (`CACHE_PURGE=off` disables it). A site with no zone cache never calls the API.

The descriptor wiring that provisions `PURGE_TOKEN` / `PURGE_ZONE` onto a site is
a separate follow-up (it lands after the provisioning-core scaffold). CR #18 can
close once the plugin is deployed on a real zone and a live purge is verified
with the test procedure above.

Free purge-by-URL limits are 5 per second, versus 5 per minute for a Workers
Cache purge, so the zone path also gives more purge throughput (part of #18).

## Token scope

The token needs, on the one zone and account:

- Workers Routes: Edit (attach the Custom Domain, dedicated mode only).
- Zone Rulesets / Cache Rules: Edit (write the cache ruleset).
- Account Rulesets: Edit (required by the Cache Rules API).
- Zone Settings: Edit (set Web Analytics / RUM to off).

The purge plugin's token is SEPARATE and narrower: Zone > Cache Purge on the one
zone, held by the Worker. The token is read from `CLOUDFLARE_API_TOKEN` and
passed to curl through a `-K` config on a pipe, so it is never in the process
arguments. No secret is written into any file in this package.

## APO is a paid, manual, optional upgrade

Automatic Platform Optimization (APO) is a zone cache feature for a WordPress
ORIGIN response. On Free the setting is `editable=false`; it needs the 5 USD per
month APO add-on or a Pro or higher plan. For a Worker origin, APO overlaps the
free Cache Rule this package applies. So the opinionated default is Cache Rules:
free, as code, reversible. APO is an optional upgrade, not part of apply.sh.

To enable APO by hand on a paid zone (this is the exact call; it is paid and
manual, so apply.sh keeps it commented):

```
PATCH /zones/{zone_id}/settings/automatic_platform_optimization
  {"value":{"enabled":true,"cf":true,"wordpress":true,"wp_plugin":false,
            "hostnames":["wp.example.com"],"cache_by_device_type":false}}
```

## Web Analytics (RUM) stays off

Cloudflare Web Analytics (also called RUM or Insights) injects
`static.cloudflareinsights.com/beacon.min.js` into HTML when it is on. Privacy
is the primary goal, so `apply.sh` sets the zone setting `rum` to `off` on every
run.

The product site on pagefeather.dev collects no Cloudflare Insights. The theme
does not embed the beacon. Zaraz is empty for that zone. Do not add a Web
Analytics site for pagefeather.dev in the dashboard.

`apply.sh` turns the zone RUM setting off. It does not delete an account-level
Web Analytics `site_info` row. If a site still exists for the zone, delete it
with the Web Analytics API or the dashboard Manage Site > Delete flow.

Verify the HTML has no beacon:

```
curl -sL https://www.pagefeather.dev/ | grep -E 'cloudflareinsights|data-cf-beacon' || echo 'no beacon'
```

## Zaraz is opt-in, not a default

Zaraz offloads third-party browser scripts (analytics, tag managers) to the
edge. A headless b-dosql WordPress ships no trackers by default, because privacy
is the primary goal, so there is nothing to offload unless a tenant adds one.
apply.sh carries a commented Zaraz scaffold only; it does not build a Zaraz
config.
