# The plugin suite

Most WordPress sites depend on plugins, so a setup is only useful to you if the common plugins work on it. This page shows how we test that, and what we found. The goal, in Conrad's words (2026-11-05): "test each setup with a standard suite of plugins, SEO, standard stuff".

## The top 60 plugins (sprint pc1202, 2026-12-05)

Sprint pc1202 measured the 60 most popular plugins on wordpress.org, one at a time, on throwaway sites. The source of every row is epic #1649: comment PC-EARLY-CUT ([7435576191](https://github.com/skyphusion-labs/pagefeather/issues/1649#issuecomment-7435576191)) for plugins 1 to 20, and PC-FINAL-CUT ([7447377876](https://github.com/skyphusion-labs/pagefeather/issues/1649#issuecomment-7447377876)) for all 60.

**The tiers:**
- **Tier b** is the built-in database (`b-dosql`: PHP and SQLite in the site's Durable Object). All 60 plugins ran on it.
- **Tier a** is MySQL through Hyperdrive. Only plugins 1 to 20 ran on it, on the legacy Azure MySQL host. Tier a for plugins 21 to 60 moves to PlanetScale (#1726).

**The cut rule:**
- **works:** works on every tier that was measured.
- **limited:** degraded on at least one tier, and breaks on none.
- **not yet:** breaks on at least one tier.

**Tally:** 40 works (7 of them on both tiers), 12 limited, 8 not yet. Plugins 1 to 20: 7 works, 8 limited, 5 not yet. Plugins 21 to 60: 33 works, 4 limited, 3 not yet.

### What this table does not tell you

- **Plugins 21 to 60 are tier b only.** "works" for them means works on the built-in database. MySQL is not measured for them yet (#1726).
- **Features are not measured for plugins 21 to 60.** Their rows say that the plugin activates, runs and deactivates without breaking the site. They do not say that its features work.
- **One run per plugin per tier.** There is no repeat measurement.
- **"not classified"** means a feature step failed and no event names the cause. We do not guess one.
- **A site that was replaced** (marked "site replaced" or "site bricked") shows that the test harness recovers. It does not show that the plugin is safe.
- **One plugin at a time.** A set of plugins active together can run out of memory where each one alone does not. See [How many plugins fit](guide/limits.md#how-many-plugins-fit).

The Cloudflare column says why a site may not need the plugin. It never changes the measured verdict. See [Cloudflare does this](#cloudflare-does-this) below.

| # | Plugin | Tier a (MySQL) | Tier b (built-in database) | Cut | Cloudflare or stack overlap |
| --- | --- | --- | --- | --- | --- |
| 1 | elementor | breaks, ours-other (php-fatal) | breaks, ours-other, site bricked and replaced | **not yet** | |
| 2 | wordpress-seo | degraded, ours-other (statement-failure) | breaks, sql, deactivate fail (#1714) | **not yet** | |
| 3 | contact-form-7 | degraded, not classified (feature fail) | degraded, not classified (feature fail) | limited | |
| 4 | classic-editor | works | works | **works** | |
| 5 | litespeed-cache | degraded, ours-other | degraded, not classified (feature fail) | limited | page cache |
| 6 | google-site-kit | works | works | **works** | |
| 7 | akismet | works | works | **works** | |
| 8 | wpforms-lite | works | degraded, memory | limited | |
| 9 | wordfence | breaks, outbound | breaks, memory | **not yet** | WAF and rate limiting (needs a zone) |
| 10 | all-in-one-wp-migration | works | works | **works** | |
| 11 | wp-mail-smtp | degraded, ours-other | works | limited | none: see [Mail plugins](#mail-plugins-api-mailers-only) |
| 12 | seo-by-rank-math | degraded, ours-other | works | limited | |
| 13 | updraftplus | works | works | **works** | |
| 14 | duplicate-post | degraded, not classified (feature fail) | degraded, not classified (feature fail) | limited | |
| 15 | duplicate-page | works | works | **works** | |
| 16 | jetpack | breaks, ours-other (php-fatal) | works | **not yet** | partial |
| 17 | really-simple-ssl | degraded, loopback | degraded, loopback | limited | TLS at the edge |
| 18 | insert-headers-and-footers | works | works | **works** | |
| 19 | redirection | degraded, ours-other (feature fail) | degraded, sql (feature fail) | limited | partial |
| 20 | all-in-one-seo-pack | degraded, ours-other | breaks, sql, deactivate fail, site replaced | **not yet** | |
| 21 | wordpress-importer | not measured | works | **works** | |
| 22 | google-analytics-for-wordpress | not measured | works | **works** | |
| 23 | classic-widgets | not measured | works | **works** | |
| 24 | wps-hide-login | not measured | works | **works** | partial: Access or a WAF rule on wp-login |
| 25 | header-footer-elementor | not measured | works | **works** | |
| 26 | advanced-custom-fields | not measured | works | **works** | |
| 27 | code-snippets | not measured | works | **works** | |
| 28 | tinymce-advanced | not measured | works | **works** | |
| 29 | essential-addons-for-elementor-lite | not measured | works | **works** | |
| 30 | elementskit-lite | not measured | works | **works** | |
| 31 | limit-login-attempts-reloaded | not measured | degraded, loopback | limited | rate limiting (needs a zone) |
| 32 | astra-sites | not measured | works | **works** | |
| 33 | mailchimp-for-wp | not measured | works | **works** | |
| 34 | wp-super-cache | not measured | degraded, loopback | limited | page cache |
| 35 | loco-translate | not measured | works | **works** | |
| 36 | disable-comments | not measured | works | **works** | |
| 37 | complianz-gdpr | not measured | breaks, sql (activate fail; deactivate fail, site replaced) | **not yet** | |
| 38 | cookie-law-info | not measured | works | **works** | |
| 39 | better-search-replace | not measured | works | **works** | |
| 40 | duplicator | not measured | breaks, ours-other | **not yet** | |
| 41 | loginizer | not measured | works | **works** | rate limiting (needs a zone) |
| 42 | wp-file-manager | not measured | works | **works** | none: no writable disk, so file editing cannot work (not measured) |
| 43 | wp-fastest-cache | not measured | works | **works** | page cache |
| 44 | svg-support | not measured | works | **works** | |
| 45 | custom-post-type-ui | not measured | works | **works** | |
| 46 | safe-svg | not measured | works | **works** | |
| 47 | wp-optimize | not measured | degraded, loopback | limited | page cache and image compression |
| 48 | optinmonster | not measured | works | **works** | |
| 49 | all-in-one-wp-security-and-firewall | not measured | degraded, sql | limited | WAF and rate limiting (needs a zone) |
| 50 | worker | not measured | works | **works** | |
| 51 | google-listings-and-ads | not measured | breaks, ours-other (site bricked, replaced) | **not yet** | |
| 52 | woocommerce-payments | not measured | works | **works** | |
| 53 | woocommerce-paypal-payments | not measured | works | **works** | |
| 54 | woocommerce-gateway-stripe | not measured | works | **works** | |
| 55 | woocommerce-services | not measured | works | **works** | |
| 56 | woo-checkout-field-editor-pro | not measured | works | **works** | |
| 57 | facebook-for-woocommerce | not measured | works | **works** | |
| 58 | yith-woocommerce-wishlist | not measured | works | **works** | |
| 59 | woocommerce-pdf-invoices-packing-slips | not measured | works | **works** | |
| 60 | woo-variation-swatches | not measured | works | **works** | |

**Words in the verdicts:**
- **ours-other:** the failure is in our stack, in a class that has no name of its own yet. The tier a statement-failures are #1715.
- **sql:** a SQL statement the built-in database did not accept. The tier b activation and deactivate failures of wordpress-seo and all-in-one-seo-pack are the #1714 class.
- **loopback:** the plugin calls the site's own URL. See [Requests to the site's own URL](guide/limits.md#requests-to-the-sites-own-url-1157).
- **memory:** the request ran out of memory.
- **outbound:** an outbound request from PHP failed.

**Open issues for the breaks:** #1714 (wordpress-seo, all-in-one-seo-pack on tier b), #1715 (tier a statement-failures and fatals), #1719 (wordfence and wpforms-lite memory on tier b), #1790 (complianz-gdpr, duplicator and google-listings-and-ads on tier b).

## Cloudflare does this

Some popular plugins do a job that Cloudflare or this stack already does. For those, a site may not need the plugin at all. Source: PC-REDUNDANCY on #1649 ([7439282597](https://github.com/skyphusion-labs/pagefeather/issues/1649#issuecomment-7439282597)), checked against the docs named in each part.

**The rule:** an overlap never changes a measured verdict. It is a reason that a site may not need the plugin. It never moves a plugin to "works", and it never hides an engine break. Wordfence is still "not yet", even if a zone WAF covers its firewall.

### Page cache and optimization plugins: not needed, and they cannot work as designed

These plugins write their page cache as files under `wp-content`. There is no writable local disk on this stack ([from-lamp.md](guide/from-lamp.md#what-a-normal-host-does-for-you-and-how-this-does-it)). The stack already caches guest pages in two layers:

- **The Worker's own page cache** (Workers Cache in front of the Worker, purged when content changes). On a hit, no PHP runs ([approach-b.md](research/approach-b.md), section 8c).
- **The zone cache** (Cloudflare Cache Rules, `deploy/zone`). It bypasses carts, checkout, logged-in users and the other per-user requests. On a hit, the Worker is not invoked at all ([deploy/zone/README.md](../deploy/zone/README.md)). It needs a real zone: a `*.workers.dev` address has no zone cache.

| Plugin | In the 60? | What Cloudflare or the stack covers | What the plugin still does that Cloudflare does not |
| --- | --- | --- | --- |
| litespeed-cache | 5 | Its page cache needs a LiteSpeed web server, so it does nothing here. The Worker cache and the zone cache cover it. | Its image and CSS tools, which need the QUIC.cloud service. |
| wp-super-cache | 34 | Page cache on disk. Covered. | Nothing that matters here. |
| wp-fastest-cache | 43 | Page cache on disk. Covered. | Minify (see autoptimize). |
| wp-optimize | 47 | Page cache, and image compression. Image resizing goes to Cloudflare Images ([approach-b.md](research/approach-b.md), `php/cf-images-editor.php`). | Database cleanup (revisions, transients). |
| w3-total-cache | not measured | Page, object and browser cache, and CDN rewrite. Covered by the two cache layers, the stack's object cache drop-in and the edge. | Nothing that matters here. |
| autoptimize | not measured | Joining CSS and JS files gains less when the edge serves HTTP/2 or HTTP/3. Not measured here. | **Minify. This is not an overlap:** Cloudflare deprecated Auto Minify on 2024-08-05 ([Cloudflare API deprecations](https://developers.cloudflare.com/fundamentals/api/reference/deprecations/#2024-08-05), read 2026-12-05). |

### Security plugins: covered only with a zone in front

The Cloudflare WAF, rate limiting rules and Access cover most of what these plugins do. All of them need a real zone. A `*.workers.dev` address has no rate limiting rule, so each failed login there costs CPU ([approach-b.md](research/approach-b.md), the break test, round 3).

Who sets these rules up:
- **The multi-tenant setup (Workers for Platforms):** `deploy/wfp/terraform/shared/waf.tf` holds the Cloudflare Managed Ruleset with its WordPress rules, a challenge on more than 5 `wp-login.php` POSTs per IP in 60 s, and a block on `xmlrpc.php` POST floods. `deploy/wfp/terraform/shared/access.tf` is an optional Access application on `/wp-admin`, off by default. See [framework.md](guide/framework.md#edge-security-zone-level). The managed ruleset and both of these rate limits need a Pro zone or higher, and a Pro zone allows only 2 rate limiting rules. On a Free zone `up.sh` makes no managed ruleset, one rate limit on `wp-login.php` and a block on `xmlrpc.php` instead (#1899). Whether a given zone has them applied is the operator's step.
- **A dedicated zone (one site on its own domain):** `deploy/zone` sets the cache rules only. It sets no WAF, rate limiting or Access rule. The operator sets those on the zone.

| Plugin | In the 60? | What Cloudflare covers (with a zone) | What the plugin still does that Cloudflare does not |
| --- | --- | --- | --- |
| wordfence | 9 | Firewall and login rate limit: WAF and rate limiting. | Malware file scan, login 2FA. |
| all-in-one-wp-security-and-firewall | 49 | Firewall and brute-force limit. Its `.htaccess` rules do nothing here, because there is no Apache. | User and file-change audit, 2FA. |
| limit-login-attempts-reloaded | 31 | Rate limiting on `/wp-login.php`. | Lockout per user name. |
| loginizer | 41 | Rate limiting on `/wp-login.php`. | Lockout per user name, 2FA (paid version). |
| wps-hide-login | 24 | Partial. Access, or a WAF rule on `/wp-login.php`, protects the login better than a hidden address. | Nothing that matters when Access is on. |
| really-simple-ssl | 17 | Cloudflare issues and renews the certificate ([byo-domain.md](guide/byo-domain.md)). The HTTP to HTTPS redirect is a zone setting ([Always Use HTTPS](https://developers.cloudflare.com/ssl/edge-certificates/additional-options/always-use-https/)) that the operator sets; no pagefeather IaC sets it. | Security headers. A Cloudflare [Response Header Transform Rule](https://developers.cloudflare.com/rules/transform/response-header-modification/) also does this. |

### Partial overlap

| Plugin | In the 60? | What Cloudflare or the stack covers | What the plugin still does that Cloudflare does not |
| --- | --- | --- | --- |
| jetpack | 16 | Image CDN and site stats overlap the edge cache, Cloudflare Images and [Web Analytics](https://developers.cloudflare.com/web-analytics/). | Most of Jetpack: backups, social, forms, search. |
| redirection | 19 | Static redirects can be Cloudflare [redirect rules](https://developers.cloudflare.com/rules/url-forwarding/single-redirects/) on the zone. | The 404 log, and redirects that editors manage in wp-admin. |
| wp-file-manager | 42 | Not an overlap. There is no writable disk, so it cannot do its job. Its row says only that it activates cleanly; file editing was not measured. | |

## Mail plugins: API mailers only

Ruling (Conrad, 2026-12-05, #1754): **API mailers only. SMTP is not supported.**

By default, `wp_mail()` goes through the Worker to Cloudflare Email Service ([from-lamp.md](guide/from-lamp.md#what-a-normal-host-does-for-you-and-how-this-does-it)). A mail plugin such as wp-mail-smtp replaces that transport, so a site can send through its own provider.

- **SMTP does not work.** SMTP (port 587 or 465) needs a TCP socket from PHP. PHP has no socket on this stack: outbound HTTP from PHP goes through the Worker's `fetch()`. We do not build a socket bridge for it. This is a stated limit of the stack.
- **API mailers are the supported path.** In a mail plugin, choose the provider's API option (for example SendGrid, Mailgun, Postmark, Brevo or Amazon SES), not "Other SMTP". An API mailer sends over HTTP through `wp_remote_*`.
- **Not measured yet.** pc1202 measured wp-mail-smtp (plugin 11) as limited. Its feature check used the PHP mailer, so the plugin's own mailers were not tested. An API mailer is measured under #1754.

A mail plugin is not an overlap. A site needs one when it must send through its own provider.

## Backups: not covered yet

Backup and migration plugins (updraftplus, all-in-one-wp-migration, duplicator) are not covered by this page. Their rows above say only whether the plugin activates without breaking the site. They do not say that a backup or a restore works. What pagefeather offers for backups is a later step.

The sections below are the first suite run of 2026-11-05 and the Gate 2 harness. They are kept as the record.

## The suite

The 20 most popular plugins on wordpress.org (`browse=popular`, read 2026-11-05), without WooCommerce (it has its own test, `tests/woo.py`) and Hostinger (a host's own plugin): 18 plugins. Versions and SHA-256 of each zip are pinned in [tests/plugins/suite.txt](../tests/plugins/suite.txt).

## Method

`tests/plugins/plugins.py` runs against any target. First a baseline row "(none)": the home page, a post, the dashboard and `plugins.php` with no suite plugin active. Then, for each plugin, one at a time:

1. Activate it through the REST API and read the status back.
2. Home page and a post, logged out (fresh render, `?nocache=`).
3. Dashboard and the plugin's own admin page, logged in (no error text, the wp-admin frame present).
4. One thing the plugin does that a client can see, where there is one: Yoast and Rank Math print SEO tags and a sitemap; Contact Form 7 accepts a submission; Classic Editor shows its editor; Duplicate Post and Duplicate Page make one draft; Elementor opens its editor. The rest are "admin page only".
5. Deactivate it.

A step is tried up to 3 times. "pass (n retried)" means n steps needed a second or third try. `tests/plugins/report.py` makes the matrix below from `tests/plugins/results/*.jsonl`.

If you are used to installing plugins from wp-admin, this is the biggest change. Plugins must be in the build on every target. Every site is code-locked, so a plugin is never installed from wp-admin: adding one is a code deploy (#458). A wp-admin install would not persist anyway (approach B and A: the in-memory file system; C1, now retired: the container disk; HostlessWP: the bundle made at deploy). Approach B and our A put the 18 plugins in 7 builds (`runtime/plugin-suite.sh`): all 18 do not fit under the 64 MiB Worker limit (with Jetpack alone the upload is 63,024 KiB). HostlessWP bundles them all in one Worker (code bundles loaded on first read, 211 to 348 MB packaged).

## Matrix

Runs of 2026-11-05. A and HostlessWP on the public MySQL path ([approach-a.md](research/approach-a.md)); our A plugin rows are from the tunnel path, and Rank Math on A Paid was rerun on the public path after a harness fix.

| Plugin | A, Free | A, Paid | HostlessWP, Free | HostlessWP, Paid | B, Free | B, Paid | C1, Paid | A2 (PlanetScale), Paid |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| (none) | fail: login failed (503) | pass | pass | pass | pass | pass | pass | pass |
| elementor | fail: login failed (503) | pass | pass | pass | fail: post, dashboard, function (cpu limit) | pass | pass | pass |
| wordpress-seo | fail: login failed (503) | pass | pass | pass | fail: dashboard, admin_page, function (cpu limit) | pass | pass | pass |
| contact-form-7 | fail: dashboard (cpu limit) | pass | pass | pass | fail: home, dashboard (cpu limit) | pass | pass | pass |
| classic-editor | fail: dashboard (cpu limit) | pass | pass | pass | fail: activate | pass | pass | pass |
| litespeed-cache | fail: activate (503) | pass | pass | pass | fail: plugin list (cpu limit) | pass | pass | pass |
| google-site-kit | fail: login failed (503) | pass | pass | pass | fail: post, dashboard, admin_page (cpu limit) | pass | pass | pass |
| akismet | fail: activate (503) | pass | pass | pass | fail: plugin list (cpu limit) | pass | pass | pass |
| wpforms-lite | fail: home, post, dashboard, admin_page (cpu limit) | pass (1 retried) | pass (1 retried) | pass | fail: dashboard, admin_page (cpu limit) | pass | pass | pass (1 retried) |
| all-in-one-wp-migration | fail: post, dashboard, admin_page (500, cpu limit) | fail: dashboard, admin_page (500); since #29: pass (`wp-ref-a`, 2026-11-06) | pass | pass | fail: plugin list (cpu limit) | pass | pass | fail: dashboard, admin_page (500) |
| wordfence | fail: login failed (503) | pass (1 retried) | pass | pass | fail: activate (503) | pass | pass | pass |
| wp-mail-smtp | fail: login failed (503) | pass | pass | pass | fail: dashboard, admin_page (cpu limit) | pass | pass | pass |
| seo-by-rank-math | fail: login failed (503) | pass | pass | pass | fail: dashboard, admin_page (cpu limit) | pass | pass | pass |
| updraftplus | fail: login failed (503) | pass | pass | pass | fail: plugin list (cpu limit) | pass | pass | pass |
| duplicate-post | fail: plugin list (cpu limit) | pass | pass | pass | fail: plugin list (cpu limit) | pass | pass | pass |
| duplicate-page | fail: plugin list (cpu limit) | pass | pass | pass | fail: plugin list (cpu limit) | pass | pass | pass |
| jetpack | fail: login failed (200) | pass | pass | pass | fail: login failed (200) | pass | pass | pass |
| really-simple-ssl | fail: login failed (503) | pass | pass | pass | fail: dashboard (cpu limit) | pass | pass | pass |
| insert-headers-and-footers | fail: login failed (503) | pass | pass | pass | fail: dashboard, admin_page (cpu limit) | pass | pass | pass |
| **passed** | 0 of 18 | 17 of 18 | 18 of 18 | 18 of 18 | 0 of 18 | 18 of 18 | 18 of 18 | 17 of 18 |

## Findings

- **Workers Free.** Every Free failure for approach B and our A is the CPU limit (or a 503 from it). HostlessWP runs PHP in a Durable Object on Free and passes 18 of 18. Issue #28 brings that design to approach B.
- **The frozen clock.** A Worker does not advance `Date.now()` during CPU work, so `uniqid()` looped to the CPU limit on `plugins.php`, `themes.php` and every request with Contact Form 7 active. Approach B Paid went from 3 to 17 of 18 with the fix ([approach-b.md](research/approach-b.md) 8h). HostlessWP had the same fix first.
- **BLOBs over the D1 bridge.** Wordfence stores its settings in a BLOB column, which arrived in PHP as an array: a fatal error on activation. Fixed in approach B (18 of 18 on Paid).
- **C1.** PHP's built-in server did not run `index.php` for a directory, so `/wp-admin/` showed the home page. Fixed in `router.php` (18 of 18).
- **Mail.** No target here has a mail transport configured. Contact Form 7 accepts the form and returns `mail_failed`.
- **All-in-One WP Migration on our A Paid** answers 500 on every admin page: it calls `mysqli_*` on `$wpdb->dbh`, which our A does not provide as a mysqli link. HostlessWP passes because it ships a userland mysqli. Issue #29.
  Since issue #29, A has a userland mysqli. Measured locally on MariaDB 11.4: the plugin passes; without the layer, dashboard and admin page answer 500. Re-run on Paid (`wp-ref-a`, 2026-11-06): pass. The other plugins were not re-run on that build ([approach-a.md](research/approach-a.md)).
- **Harness fixes during the runs** (each found when a result looked wrong, then confirmed): a post is found by the REST API instead of assuming id 1; Rank Math's setup is skipped right after activation, before its admin page is checked; a failed plugin list from a CPU limit is reported as the platform's failure, not the harness's.

## Gate 2: the harness for the plugins a developer keeps (#422, #426)

This part, and the two sections after it, are a working record for maintainers, so they are terser.

`tests/plugins/gate2.py` tests the Gate 2 list in `tests/plugins/gate2.txt` on the sample store with WooCommerce active. WooCommerce is the control. The Nov 5 suite above used a near-empty site; this harness does not. It runs on a throwaway site only.

- **Plugins and themes are in the build** (`PLUGINS=`, `THEMES=`). Conrad's ruling (2026-11-13): installs and updates are code deploys, so the harness has no wp-admin install phase. The old `install`, `check` and `fetch` phases were removed.
- **Phases:** `function` (activate, admin screens, settings save, visible job, deactivate), `stack-activate` (tier 1), `cms` (below), and `report`.
- **Recording:** one JSON line per request, with headers only. Every write is read back and classed `ok/ok`, `fail/fail`, `fail/changed` or `ok/unchanged`. The last two are answer/state disagreements.
- **write-loss:** counted from `x-write-loss`, and from a Workers Logs export (`report --logs`).
- **The report:** it prints each item's first failing step next to its prediction.
- **One SEO plugin per site** (Conrad, 2026-11-13): Yoast and Rank Math are each tested alone. Before the harness activates one, it checks that the other is not active. If the other is active, it records a refusal and runs nothing for that item.

The first use is a one-pass prediction check (a maintainer ruling, 2026-11-13). Payments, mail, the stack profile and the 10-round runs are deferred until #293, #407 and the admin memory work (#394, #411) move.

## Gate 2, tier 1: the CMS phase (#422)

"Feels like WordPress" means the standard CMS work in wp-admin works (Conrad, 2026-11-13). `gate2.py cms` (code in `tests/plugins/cms.py`) measures it on the built-in stack, one step per function:

| Function | What the phase does |
|---|---|
| Block editor | loads `post-new.php`; makes a draft with blocks; saves it twice (revisions +2); publishes it; the front page shows the last text; loads the editor for the post |
| Media | uploads a small PNG; reads the file back from its URL; finds it in the library; loads `upload.php`; deletes it |
| Menus | block theme: a navigation with two links; classic theme: a menu with two items, put in an empty location if there is one; loads `nav-menus.php` |
| Widgets | classic theme with a widget area: adds a block widget and reads it back; loads `widgets.php`. Otherwise not applicable. |
| Site editor or Customizer | block theme: loads `site-editor.php`, changes one global style, reads it back, puts it back; classic theme: loads `customize.php`, saves the tagline through the Customizer, reads it back, puts it back |
| Settings | changes the tagline by REST and puts it back; saves the General settings form unchanged |
| Users and roles | makes an author; makes it an editor; logs in as it and makes a draft; deletes it (its posts go to the admin) |
| Comments | a visitor comment from the front (Turnstile test key); approves it; replies as the admin; the front shows both |

Each write is read back and classed as above. `ROUNDS=<n>` repeats the phase (default 1). Everything a round makes carries the round's run id and is deleted at the end of the round. Then the round compares the counts (posts, pages, media, comments, users, menus, navigation, widgets) with the counts before it. A round that leaves a row fails its `cleanup` step. The cleanup tries a delete again after a 5xx answer (up to 3 times, 10 s apart); that is housekeeping, and the measured steps never retry. `CMS_FUNCTIONS="settings,users"` runs only those functions, in that order. Each function ends with a `function` step that holds its result. Tests: `tests/plugins/cms_test.py` (offline, a fake WordPress).

## Gate 2, tier 1: the standard stack on plain WordPress (#422)

Tier 1 runs the same harness on a plain b-dosql site with no WooCommerce. The site is loaded with the Theme Unit Test fixture (`tests/fixtures/load-theme-unit.sh`, pins in `tests/fixtures/theme-unit.env`).

- **The stack:** `GATE2_LIST=tier1.txt` holds Elementor, Yoast SEO, Contact Form 7, ACF, Wordfence, UpdraftPlus and Astra, one of each kind. `tier1-alt.txt` holds the second run's alternates: Rank Math, WPForms Lite and Hello Elementor.
- **`STACK=1`:** the items stay active together. The `stack-activate` phase activates them all, and the one-SEO guard still holds.
- **Elementor's visible job:** a new page, its editor, a save through Elementor's own `elementor_ajax` `save_builder`, and then the page renders the saved heading.
- **Request classes:** every request is labelled operator, login, `admin-ajax:<action>`, editor-save, admin-page, admin-write, rest-read, rest-write or front. The report adds a class table with the request count, fail rate, resets, write-loss and WASM memory. That table is the evidence for which requests would go to an admin container, if that path is chosen (the decision is open until the new engine is fully tested).
- **Visible jobs not in the first pass:** ACF's field group, Wordfence's scan and UpdraftPlus's backup report "not in this pass". They report that, never a pass.

