# Pagefeather runtime: WordPress on D1, run locally

WordPress 7.2 runs in a Worker as PHP 8.3 in WebAssembly. The database is D1. Run in local workerd.

## Run

```sh
npm ci
./prepare.sh          # loader for workerd; patches the binary (memory, OPcache SAPI list)
./build.sh            # WordPress tree: build/site.zip and build/public/
./opcache.sh          # precompiled PHP: build/opcache.zip (runs e2e.sh on wrangler dev)
./run.sh _install     # installs WordPress into local D1
./run.sh              # prints "port N"; open http://localhost:<that port>/
./e2e.sh              # pages, login, admin, editor, REST write
php tests/dialect-test.php
php tests/zone-cache-purge-test.php   # zone cache purge-on-publish (#205)
node --test tests/purge-zone.test.mjs # zone purge op + gate helpers (#205)
php tests/pdf-invoice-test.php         # WooCommerce PDF invoices (#227)
node --test tests/pdf-invoice.test.mjs # PDF invoice op + helpers (#227)
```

Admin login for the local spike: `admin` / `local-spike-password`. These and the keys in `php/wp-config.php` are for local use only.

A response has `x-d1-calls`, `x-d1-ms`, `x-d1-failures` and `x-php-ms` (on Cloudflare, wall time at I/O points, not CPU: #716, `docs/research/perf-dosql.md` "Citing CPU") (and the other timing and statistics headers listed in `perf-headers.mjs`) only when the request carries the valid `x-spike-token`, or when the Worker has the var `PERF_HEADERS=on`. `GET /_last` returns the statements of the last request.

The [local Deno target](deno/README.md) runs one WordPress site with SQLite.

## Deploy

```sh
export CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=...
ENV=paid                                    # or free; see wrangler.toml
wrangler d1 create wp-on-d1-$ENV            # put its id in wrangler.toml [env.$ENV]
wrangler r2 bucket create wp-on-d1-$ENV-media  # the media library
wrangler r2 bucket lifecycle add wp-on-d1-$ENV-media staging-expiry staging/ --expire-days 1  # refused large uploads
wrangler deploy --env $ENV
wrangler secret put WP_SALT --env $ENV      # random, 32+ bytes
wrangler secret put SPIKE_TOKEN --env $ENV  # gates /_install, /_last, /_mem, /_peak
curl -X POST -H "x-spike-token: ..." -H "x-admin-password: ..." https://<worker>.workers.dev/_install
```

On Workers Paid the install runs in one request (about 32 s). On Workers Free it exceeds the CPU limit. Load the database from a local install instead: `wrangler d1 export b2-local --local --output dump.sql`, then `wrangler d1 execute <db> --remote --env free --file dump.sql`, then set the admin password.

`SPIKE_TOKEN=... ADMIN_PASSWORD=... ./e2e.sh https://<worker>.workers.dev` runs the same checks against a deploy.

## Media library on R2

`php/r2-uploads.php` is an mu-plugin. It stores uploads in the R2 bucket bound as `MEDIA`, and the Worker serves `/wp-content/uploads/*` from that bucket before PHP runs. URLs do not change.

The design is from Human Made's [S3 Uploads](https://github.com/humanmade/S3-Uploads) (GPL-2.0): a stream wrapper plus the `upload_dir` filter. S3 Uploads uses the AWS SDK over HTTPS. A Worker gives PHP no network, so our `r2://` wrapper sends each operation (get, head, put, delete, list) through `post_message_to_js()` to the Worker, and the Worker calls the R2 binding. See `docs/engineering/prior-art.md`.

Without the `MEDIA` binding the plugin is off, and uploads stay in one isolate's memory.

Image sizes come from the Cloudflare Images binding (`IMAGES`), not GD. `php/cf-images-editor.php` is a WordPress image editor whose resize, crop, rotate and flip calls become Images transforms. The Worker reads the source from R2, runs the transforms, and writes the result to R2, so image bytes never enter PHP. GD in a 128 MB isolate cannot decode a normal phone photo.

A media upload over 1 MB (up to 20 MB) goes from the Worker straight to R2 under `staging/`. PHP gets a small marker, and the file is copied to its final name inside R2. So a phone photo never comes into PHP's memory.

## PDF order invoices (Browser Rendering)

`php/pdf-invoice.php` renders a WooCommerce order to a real PDF invoice with the Browser Rendering binding (`BROWSER`). When an order reaches `processing` or `completed`, PHP sends the order as structured data to the Worker; the Worker builds the invoice HTML, renders it to a PDF with `@cloudflare/puppeteer`, stores it under a private `invoices/` prefix in the `MEDIA` bucket, and returns a signed, expiring download link. The customer sees the link in the order email and on the order page; the admin sees it on the order screen.

The HTML template and the signing secret (`INVOICE_TOKEN`) stay in the Worker, so PHP relays the download link but never holds the secret and cannot forge one. Without the `BROWSER` binding the plugin is a no-op. Browser Rendering is a Paid feature and does not run in local `wrangler dev`. See `docs/pdf-invoice.md`.

Two uploads with the same name on two isolates would overwrite each other. The plugin reserves each file name with one atomic D1 insert, in the table `_r2_reserved`.

## Page cache

`[cache] enabled = true` with `exports.Pages.cache` turns on Workers Cache for the `Pages` entrypoint only. The default entrypoint is the gateway (not cached): it sends a page request with no WordPress cookie to `Pages` without its Cookie header, so other cookies do not split the cache key (issue #63). The engine (`index/page-cache.mjs`) marks logged-out public pages cacheable at the edge for `PAGE_CACHE_TTL` seconds (default 120) with `Cache-Tag: wp-pages`; the browser gets `no-cache`. The mu-plugin `php/edge-cache.php` purges the tag when content changes, through `Pages.purge()`. Add `?nocache` to a URL to skip the cache. See `docs/research/approach-b.md` 8c.

**The render stamp, `x-pf-rendered` (#628).** `Pages` adds `x-pf-rendered: <epoch ms>` to every page it renders: the time PHP rendered it. A cached copy keeps the stamp of the run that rendered it. So two reads with the same stamp came from a cache, whatever `cf-cache-status` says. The outer status can hide an inner hit: a top-level `[cache]` with no `exports` blocks caches the gateway too, and its own copy then answers `EXPIRED` while `Pages` is served from cache (measured on pfa-sb1114l, 2026-11-15: 934 gateway runs, 21 `Pages` runs). `tests/load/page_stale.py` uses the stamp as its cache proof.

The header is guest-visible, by choice. It carries a render time only: no request data, no visitor data, no site data. It is not one of the operator-only headers (`perf-headers.mjs`), because a guest read is what the probe must see.

## PHP in a Durable Object (Workers Free)

`PHP_IN_DO=on` runs PHP in the `PhpRuntime` Durable Object (binding `PHP_RUNTIME`), not in the Worker. A Worker request on Free stops at about 2 s of CPU; an object request may use 30 s. The Worker keeps static assets, R2 uploads and the page cache. The design is from HostlessWP. Local check: `DEV_ENV=do-local ./opcache.sh`, then `DEV_ENV=do-local ./run.sh` and `./e2e.sh`. Deploy env: `do-free`. See `docs/research/approach-b.md` 8i.

## The database in the PHP object

With `PHP_IN_DO=on`, `DB_IN_DO=on` makes the object's own SQLite (`ctx.storage.sql`) the WordPress database, in place of D1. No network per query. `/_install` installs into it. `dbmove.py` exports and imports a site (also from D1). Local check: `DEV_ENV=dosql-local ./opcache.sh`, then `DEV_ENV=dosql-local ./run.sh` and `./e2e.sh`. Deploy env: `dosql-free`. See `docs/research/approach-b.md` 8j.

## WooCommerce

WooCommerce is in the build (`WOO_VERSION` in `build.sh`). `tests/woo.py` runs a store and a guest checkout. Activate it with `POST /_activate?plugin=woocommerce/woocommerce.php` (spike token). For WooCommerce the answer also carries `installed` (#661): true only when the install really completed (the stored `woocommerce_version` equals the code's, no `wc_installing` lock is left, and the administrator holds `edit_products` and `manage_woocommerce`), with the details in `install`. deploy.sh requires `active` AND `installed`. An activation that finds WooCommerce inactive first clears a `wc_installing` lock, which only an earlier attempt that died mid-install can have left; otherwise `WC_Install::install()` would skip the install while WordPress still saved the plugin as active. On Paid, checkout exceeds the isolate memory limit; see `docs/research/approach-b.md` 8f.

## How it fits together

| File | Job |
| --- | --- |
| `index.js` | The engine entry (wrangler `main`). Boots PHP, routes requests, runs PHP's D1 statements, and holds the `PhpRuntime` and `Pages` classes, the exports and the module state. Each area below gets its state from `index.js` as a parameter. |
| `index/*.mjs` | The engine areas, moved out of `index.js` (#1320). See the next table. |
| `php/d1-pdo.php` | `D1_PDO`: the PDO the SQLite driver uses. Sends each statement to D1. |
| `php/db.php` | `wp-content/db.php`: loads the SQLite driver and gives it `D1_PDO`. |
| `php/wp-config.php` | Local config. |
| `opcache.sh` | Boots the Worker locally with an empty OPcache, runs `e2e.sh`, saves the compiled files to `build/opcache.zip`. Run before a deploy. |
| `build.sh` | Downloads pinned WordPress and `sqlite-database-integration`, assembles the tree, patches the plugin installer to use the D1 connection. |

### The engine areas (`index/`)

`index.js` creates each state object once and passes it to the area that uses it. An area module keeps no hidden state of its own. The map of the split, with the functions and the state each one takes, is `docs/engineering/engine-map.md`.

| File | Job |
| --- | --- |
| `index/pure.mjs` | Helpers with no state: zip index and entry reads, base64, SQL parameter and row helpers, and small parsers. |
| `index/email.mjs` | Outbound mail: the `EMAIL` send, the retry store, the mail queue and the mail tick. State: `mailState`. |
| `index/page-cache.mjs` | Page cache headers, versioned page requests and the purge schedule. State: `purge`. |
| `index/object-cache.mjs` | The WordPress object cache for PHP, in the isolate, with an optional KV tier (`OC_KV`). State: `oc`. The persistent tier (L2) is KV or Upstash Redis; see "Persistent object cache" below. |
| `index/redis-object-cache.mjs` | The Upstash Redis REST client for that tier: one hash per group, HSETEX, HGET, HDEL, DEL. Coded errors only. |
| `index/lazy-fs.mjs` | Unzips WordPress files into PHP's memory when PHP first reads them. State: `lfs`. |
| `index/packs.mjs` | The boot pack, the remote OPcache packs and the site packs, fetched on demand under a per-request budget. State: `packs`. |
| `index/db-bridge.mjs` | Runs PHP's SQL on the object's SQLite, the undo log of real transactions, the dump and import of a site, and the fault seams. State: `dbState`, `fault`. |
| `index/cron.mjs` | The WordPress cron leg. State: `cron`. The alarm driver (`index/alarm-driver.mjs`) calls `runCron` with a boot callback; the PHP lock comes in as `withPhp` from `index.js`. |
| `index/service-ops.mjs` | AI alt text, zone purge, browser rendering for invoice PDFs, Turnstile verification, and analytics pageviews. The module owns no mutable state. The Turnstile slot stays in `index.js`. |
| `index/r2-ops.mjs` | R2 bridge operations and name reservations, upload staging and cleanup, rollback file removal, and signed invoice downloads. State: `r2State`. |

A test that reads the engine source reads `index.js` and every `index/*.mjs` together, through `tests/engine-src.mjs` (or `.sh`, `.php`). Do not read `index.js` alone: CI (`tests/ci/engine-src-guard.sh`) fails a test that does.

## What D1 does differently, and what D1_PDO does about it

| D1 behaviour | D1_PDO |
| --- | --- |
| Refuses `sqlite_version()` | Answers `3.45.0` locally. |
| Refuses access to its own `_cf_*` tables | Hides them from schema reads, answers their pragmas with nothing. |
| Refuses unknown pragmas | Answers the driver's empty-result pragma locally. |
| Has no SQL transactions | Accepts BEGIN, COMMIT, SAVEPOINT, RELEASE without sending them. A ROLLBACK undoes nothing. |
| Cannot run PHP functions | `php/d1-dialect.php` rewrites them to plain SQLite, or computes them in PHP when the arguments are constant. |

## Persistent object cache (pagefeather#3357, pagefeather#3358)

The in-isolate object cache (L1) has an optional persistent tier (L2). It is on only when `OBJECT_CACHE_L2` is `on`.

| Var | Meaning |
| --- | --- |
| `OBJECT_CACHE_BACKEND` | Unset or `kv`: the `OC_KV` binding. `redis`: Upstash Redis REST (`UPSTASH_REDIS_REST_URL`, secret `UPSTASH_REDIS_REST_TOKEN`). Any other value turns L2 off and logs `oc-l2-off` with code `backend`. No deploy path renders this var or the Upstash names; set them by hand. |
| `SITE_NAME`, `SITE_ORIGIN` | The site namespace. Every L2 key is `oc:<SITE_NAME>@<host of SITE_ORIGIN>:<encoded key>`. Both come from deploy-time vars only, never from a header or PHP, and both are full-match validated. Missing or invalid: L2 is off for reads, writes and deletes, with one `oc-l2-off` line (code `namespace`) per isolate. |

Redis layout: one hash per group (`oc:<ns>:<encoded group>`), one field per key, a TTL per field (HSETEX). There is no SCAN.

Every persistent write has a TTL of at most `OC_L2_TTL_CEILING_S` (86400 s, a constant in `index/pure.mjs`) and at least 60 s (the KV minimum).

With `DB_IN_DO=on` every L2 key also holds a random site token that the object keeps in its storage (#3851): `oc:<site>@<host>:<token>:<key>`. A database import, a WP-CLI run, the install, a flush and a group flush drop the token, so no older entry is read again. An instance that starts without the persistent cache (`OBJECT_CACHE=off`, L2 off, or no usable store) drops it too, and a token made for one backend is not used with the other (#4015). If the token cannot be read, the instance makes no L2 call. A token change that fails is reported: a flush answers false, and WP-CLI and the install say that they failed (#4016). `docs/guide/limits.md` lists the cases that stay.

The `options` group goes to L2 only under a versioned key (approach A with `OBJECT_CACHE_VERSIONS=on`), where an options write renames every options key. On b-dosql it stays in the in-memory cache and the database (#3369): the group holds the role table, and a set from an older instance that lands after a change would stay readable until its TTL.

**Migration.** The KV key format changed (it now carries the site namespace), so old KV entries go cold and expire. No data is lost: it is a cache. L2 is off by default (#2648); `OBJECT_CACHE_L2=on` at add time turns it on (`deploy/provision/standalone.mjs`); a site that has no `SITE_NAME` or no valid `SITE_ORIGIN` loses L2 and logs one `oc-l2-off` line until the vars are set.

**Limits.**
- One Redis database may serve several sites, but the token is not per site: a holder of the token can read and write every site's cache. A cache write is code-execution grade in WordPress (a cached value can be a serialised object). Give each trust domain its own database.
- A site name that is reused (a deleted site, then a new site with the same name and origin host) can read the old site's entries until the TTL ceiling passes.
- After 32 store writes in a request, a further set stays in memory only, and its key is deleted from the store, so no older value stays (#4048). No delete is sent when this request read the key and it was not there. Past 200 deletes in a request (8 with Redis), a site with a key token (`DB_IN_DO=on`) drops the token instead and logs `oc-l2-capped-token`: every entry of the site is then left behind.
- The cap of 32 does not include a write that waits. A set of a key that was written less than 1 s before waits for the end of that second. If the set was made before 32 writes started, it is written then, also when 32 have started by that time. So one request can schedule more than 32 store writes, one for each such key (#4064). Once 32 writes have started, a new set does not wait to write: its key is deleted, also when an older value of it waits.
- After one Redis failure in a request, no more Redis reads are made in that request. Sets and deletes are still sent.
