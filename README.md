# Pagefeather

<p align="center">
  <img src="site/assets/logo.svg" alt="Pagefeather" width="96" height="96">
</p>

**A multi-edge framework for WordPress and WooCommerce, in your own accounts.**

**[Pagefeather 0.7.2](https://github.com/skyphusion-labs/pagefeather/releases/tag/v0.7.2) is out** (pre-alpha, 2026-12-21). The CLI now distinguishes a failed `workers.dev` lookup from an unreachable site, reports incomplete MySQL installs and checks Cloudflare Pages deployment history before it deletes storage. Before you restore a SQLite backup, read the [first-import 404 and recovery steps](https://github.com/skyphusion-labs/pagefeather/blob/v0.7.2/docs/guide/limits.md#L262).

You build WordPress sites and you are tired of looking after a server. Pagefeather runs WordPress on edge platforms instead. It builds PHP as WebAssembly and gives each platform a thin host layer: the request path, the database, media, cache, cron and mail. Use wp-admin for content and settings. Add or update [plugins and themes at deploy time](docs/guide/plugins-and-themes.md). You keep your own accounts, data and bills. There is no hosted Pagefeather service, and nothing here sells you one.

Edge compute is stateless, but a WordPress site is not: it holds posts, orders, media and users that must survive every change. Pagefeather is built so you can trust that state through the whole life of the site, from install through updates, backups, restores and rollbacks to removal, on compute that keeps nothing between requests. That is why Pagefeather has more parts than a runtime that only starts WordPress: each step of a site's life needs its own path for the database, storage, backups and cleanup, and its own test. The [results](#does-it-behave-like-real-wordpress) say what we measured, and on which builds.

## Where it runs

| Platform | Status | Start |
| --- | --- | --- |
| **Cloudflare Workers** | **Supported.** For 0.7.2 use `npx pagefeather@0.7.2 site add <site>`. The [comparison](#does-it-behave-like-real-wordpress) names the builds it measures. The latest canary covers selected suites. It does not certify the 0.7.2 package. | [Guide](#install-on-cloudflare-the-supported-path) |
| **Bunny.net Edge Scripting** | **Preview.** In 0.7.2 `npx pagefeather@0.7.2 site add <site> --edge bunny` installs a site. The `pagefeather bunny` command still works. | [Guide](deploy/bunny/README.md) |
| **Azion Functions** | **Preview.** In 0.7.2 `npx pagefeather@0.7.2 site add <site> --edge azion` installs a site. The `pagefeather azion` command still works. | [Guide](deploy/azion/README.md) |
| **Wasmer Edge (WASIX)** | **Research.** In 0.7.2 `npx pagefeather@0.7.2 site add <site> --edge wasmer --db mysql --create wasmer` requests a managed MySQL database. Provider charges can apply. The `pagefeather wasmer` command still works. | [Guide](research/wasmer-edge/README.md) |
| **Gcore FastEdge (standard WASI)** | **Research.** In 0.7.2 `npx pagefeather@0.7.2 site add <site> --edge fastedge` is experimental. The `pagefeather fastedge` command still works. | [Guide](deploy/fastedge/README.md) |
| **Deno (local)** | **Research.** Not released. Run it from a clone, on your own machine only. | [Guide](runtime/deno/README.md) |

The commands above show the edge selection. Bunny, Azion and FastEdge also need a trusted checkout (`--source <checkout>`) and the inputs in each guide. For Azion, run setup before add. The unified Azion add command uses SQLite.

Each platform has one of three tiers:

- **Supported.** In a release. Measured against stock WordPress with the official test suites, installed by a stranger from the docs alone, and a results row for every claim. Cloudflare is the reference target.
- **Preview.** A `pagefeather` command installs a site in your own account, and installs, checkouts and recovery are measured. The formal conformance round has not run on it yet, and it is not on the supported path. Read its limits and keep a backup.
- **Research.** These are experiments. Use only disposable sites. Each guide says what blocks it.

A platform moves up a tier the way Cloudflare did: conformance against stock, a stranger run from the docs alone, and a results row for every claim. Details: [other edge platforms](#other-edge-platforms-preview-and-research).

## Install on Cloudflare (the supported path)

Pick the plan your Cloudflare account is on. Each start page states its plan, its monthly cost, its measured limits and how to remove the site.

| Your plan | Start | Cost a month |
| --- | --- | --- |
| **Workers Free** | [Start here (Workers Free)](docs/guide/start-here.md): one command, `npx pagefeather@0.7.2 site add <site>`, makes a site with the built-in database, the try-it path. Use plain WordPress. WooCommerce there is [experimental and unsupported](docs/guide/limits.md#woocommerce-on-the-built-in-database-is-experimental-and-unsupported-4557); see the [pack store and memory limits](docs/guide/limits.md#woocommerce-on-workers-free-with-the-pack-store-3212). | $0 for Workers Free ([cost](docs/guide/cost.md#plan-limits)) |
| **Workers Paid** | [Start here (Workers Paid)](docs/guide/start-paid.md): one command, `npx pagefeather@0.7.2 site add <site> --db mysql ...`, with your database choice: `--attach <id> --placement <aws\|gcp\|azure>:<region>` for your own MySQL (we recommend Azure Database for MySQL), or `--create planetscale` (one Cloudflare bill, but slower, [#2083](https://github.com/skyphusion-labs/pagefeather/issues/2083)). | $5 for Workers Paid, plus your database. Azure bills apart; PlanetScale is about $39 a month ([cost](docs/guide/cost.md#the-mysql-option-the-database-server)) |

In 0.7.2 `worker` is the old spelling of `site`. It works with a note and is removed in 0.8.0.

Coming from cPanel or a LAMP host? Read [From a LAMP host](docs/guide/from-lamp.md) first. Every other way to install (many sites, a clone with `deploy.sh`, import, the site manager, a SaaS zone) is on [Other ways to install](docs/guide/other-ways-to-install.md).

This is pre-alpha. Some parts are measured and solid, some are still being built, and the [known limitations](docs/guide/limits.md) page says which is which. Please read it before you build.

**Management service (Preview).** New in 0.8.0: `pagefeather manage` installs and runs a service that answers for your sites over HTTP. It is not on the supported path. [What it serves](management/README.md).

## Two ways to run a site on Cloudflare

| | Workers Free | Workers Paid ($5 a month) |
| --- | --- | --- |
| **Built-in database.** The database lives inside Cloudflare, next to the site. No MySQL server. | WordPress. WooCommerce activated in a [Free shell deployment](docs/results/runs/3212-woo-shop-free.md) with the pack store. Memory resets can still lose writes (#1572). WooCommerce here is [experimental and unsupported](docs/guide/limits.md#woocommerce-on-the-built-in-database-is-experimental-and-unsupported-4557). | WordPress. WooCommerce here is [experimental and unsupported](docs/guide/limits.md#woocommerce-on-the-built-in-database-is-experimental-and-unsupported-4557). [Start here](docs/guide/start-here.md). |
| **MySQL.** The site uses a MySQL server you run somewhere else. Use this for a store. Pagefeather is pre-alpha: test with it, and do not run a real shop on it yet. | No. Measured on Free: Cloudflare refuses the Worker upload (code 100328), and without that setting PHP stops at the 10 ms CPU limit ([#2195](https://github.com/skyphusion-labs/pagefeather/issues/2195)). | WordPress and WooCommerce. [Start here: MySQL](docs/guide/start-here-mysql.md), listed on [Other ways to install](docs/guide/other-ways-to-install.md). You also pay for the MySQL server. |

**Which tier do we recommend?** MySQL on Azure Database for MySQL, Flexible Server (WfP kind a, or approach A). Reason: speed. Azure has triggers, so the object cache versions stay on. In a paired run on 2026-12-12 a page made a mean of 31 statements on Azure and 62 on PlanetScale ([#2300](https://github.com/skyphusion-labs/pagefeather/issues/2300#issuecomment-7650106841)). Azure Burstable has no high availability ([sources](docs/results.md#1837-load-on-azure-eastus-approach-a-control-sprint-azctl1206)), and Azure bills apart from Cloudflare. PlanetScale is a supported, slower option: one Cloudflare bill, a primary and 2 replicas with automatic failover, and `deploy/onboard/onboard.mjs` makes it ([onboarding](docs/guide/onboarding.md#get-planetscale-through-cloudflare)). PlanetScale was last measured in run #2068, on main f3622c64 ([section](docs/results.md#2068-conformance-on-every-tier-sprint-cf1209)). You name the host yourself; no tool picks one. Put the database in the same region as the Worker's placement. **The built-in database (b-dosql)** is for WordPress sites, not stores. In run rc1212 it passed 171 of 229 WooCommerce tests, against 192 to 193 for the MySQL tiers on Azure ([rows](docs/results.md#2232-rc2-conformance-on-azure-mysql-paid-window-w5-sprint-rc1212)), and it has open defects ([limits](docs/guide/limits.md#which-tier-and-the-b-dosql-limits)). Speed on PlanetScale: [results](docs/results.md), sections #1706 and #1819 (load) and rows #1738 (admin).

**Running a store?** Use MySQL. Pagefeather is pre-alpha: test with it, and do not run a real shop on it yet. WooCommerce on the built-in database is [experimental and unsupported](docs/guide/limits.md#woocommerce-on-the-built-in-database-is-experimental-and-unsupported-4557). It can lose a write when many people edit the store at once. When that happens the site shows an error; it never says "saved" for a write it lost ([details](docs/guide/limits.md#woocommerce-on-the-built-in-database-the-measured-write-load-windows-1572-1593-1632)). A checkout that fails part way can also lead to a second order and a second payment when the shopper tries again; we measured this on the built-in database with a failure that we injected, and we did not test it on MySQL ([#4542](https://github.com/skyphusion-labs/pagefeather/issues/4542)).

## Does it behave like real WordPress?

### Latest canary with suite results

A canary checks selected deployments and suites on one build. Each count shows how many tests had the expected outcome out of the suite total. Missing or incomplete suites stay unmeasured. This run did not test stock WordPress.

<!-- canary:begin latest -->
| Tier | Plan | WordPress | WooCommerce | WooCommerce REST API |
| --- | --- | --- | --- | --- |
| approach A | Paid (approach A, Hyperdrive, Azure eastus) | 103 of 118 | 214 of 229 | 213 of 214 |
| paid-dosql | Paid (paid-dosql, built-in Durable Object SQLite) | 103 of 118 | not measured | not measured |
| WfP kind a | Paid (WfP, kind a, Azure eastus) | 104 of 118 | 214 of 229 | 213 of 214 |
| WfP b-dosql | Paid (WfP, b-dosql, built-in Durable Object SQLite) | 104 of 118 | not measured | not measured |

[Run ca1216-cq61u7](docs/results.md), 2026-12-21 UTC, build `d273d4ba`. [Failing tests](docs/results/failures/cq61u7.md).
<!-- canary:end -->

### Comparison with stock WordPress

We run the official WordPress and WooCommerce test suites against Pagefeather and stock WordPress. CI checks the following table against the named [baseline runs](docs/results.md). A new canary does not replace those measurements. Different test totals prevent a direct comparison.

<!-- conformance:begin run=#3133:stock,rc1212-b11,rc1212-b12,rc1212-b13,#2548 -->
| Tier | Plan | WordPress | WooCommerce | WooCommerce REST API | Failures by class, our open bugs |
| --- | --- | --- | --- | --- | --- |
| stock | stock wp-env (Docker, WP 7.2), no Pagefeather | 118 of 118 | 218 of 229 | 211 of 214 | reference |
| approach A | Paid (approach A, Hyperdrive, Azure eastus) | 19 of 22 | 193 of 229 | 214 of 214 | 6 suite; 31 latency; 2 unexplained |
| WfP kind a | Paid (WfP, kind a, Azure eastus) | 79 of 118 | 216 of 229 | 214 of 214 | 52 unclassified |
| WfP b-dosql | Paid (WfP, b-dosql, built-in Durable Object SQLite) | 103 of 118 | 171 of 229 | 239 of 244 | 9 suite; 37 latency; 7 unexplained; 15 unclassified; [#2089](https://github.com/skyphusion-labs/pagefeather/issues/2089), [#1572](https://github.com/skyphusion-labs/pagefeather/issues/1572), [#1022](https://github.com/skyphusion-labs/pagefeather/issues/1022), [#1570](https://github.com/skyphusion-labs/pagefeather/issues/1570) |
| paid-dosql | Paid (paid-dosql, built-in Durable Object SQLite) | 103 of 118 | not measured | not measured | 15 unclassified |
| approach A | Paid (approach A, Hyperdrive, Azure eastus2) | 104 of 118 | 210 of 229 | 214 of 214 | 33 unclassified |
| WfP kind a | Paid (WfP, kind a, Azure eastus2) | 103 of 118 | 215 of 229 | 214 of 214 | 29 unclassified |

Not like for like, WordPress: the totals differ (stock 118; approach A 22; WfP kind a 118; WfP b-dosql 118; paid-dosql 118; approach A 118; WfP kind a 118), so the counts in that column are not comparable.
Not like for like, WooCommerce REST API: the totals differ (stock 214; approach A 214; WfP kind a 214; WfP b-dosql 244; approach A 214; WfP kind a 214), so the counts in that column are not comparable.
WfP b-dosql mixes runs: wp from #2548, wc from rc1212-b13, wc-api from rc1212-b13.
approach A, Paid (approach A, Hyperdrive, Azure eastus2): a later run did not end cleanly, so these results are from an earlier run: WordPress (box failed: JOB_FAILED; 103 expected, 15 unexpected of 118 seen), WooCommerce (box failed: JOB_FAILED), WooCommerce REST API (box failed: JOB_FAILED; 214 expected, 0 unexpected of 214 seen).
WfP kind a, Paid (WfP, kind a, Azure eastus2): a later run did not end cleanly, so these results are from an earlier run: WordPress (box failed: JOB_FAILED; 104 expected, 14 unexpected of 118 seen), WooCommerce (box failed: JOB_FAILED), WooCommerce REST API (box failed: JOB_FAILED; 214 expected, 0 unexpected of 214 seen).
Passed tests of expected, per suite. Stock: run #3133, 2026-12-19; Pagefeather: run rc1212-b11, 2026-12-13, build 5c54b93d; Pagefeather: run rc1212-b13, 2026-12-13; Pagefeather: run #2548, 2026-12-19, 2026-12-23, 2026-12-25, build 8b4a85b4, d0aa4f1f, fad7a247. Every row and its command: [results](docs/results.md). Why each test failed: [classification](docs/results-raw/rc1212/README.md). Which tests failed: [failing tests](docs/results/failures/cqaxnr.md).
<!-- conformance:end -->

c1 (the container path) was not run: `tests/conformance/box-job.sh` has no c1 kind ([#2489](https://github.com/skyphusion-labs/pagefeather/issues/2489)).

In plain words:

- **MySQL** matches stock on the WooCommerce REST API: 214 of 214 on approach A and on kind a. Run rc1212 ran on RC2 main `5c54b93d` on Azure MySQL in eastus ([rows](docs/results.md#2232-rc2-conformance-on-azure-mysql-paid-window-w5-sprint-rc1212)). The WooCommerce browser suite passed 193 of 229 on approach A and 192 of 229 on kind a, against 224 of 229 for stock in run #2068 (WordPress 7.1.5). Run #3133, the stock row in the table above (WordPress 7.2 suite pin), passed 218 of 229. Most failures are LATENCY: slow admin pages ([#1078](https://github.com/skyphusion-labs/pagefeather/issues/1078)). Each arm ran once, so a LATENCY failure is not reproduced. PlanetScale was last measured in run #2068, on main f3622c64 ([section](docs/results.md#2068-conformance-on-every-tier-sprint-cf1209)).
- **Built-in database (b-dosql):** in run rc1212 it ran WooCommerce and the WooCommerce REST API for the first time since run #2068, where the seeds failed ([#2089](https://github.com/skyphusion-labs/pagefeather/issues/2089), now closed). It passed 171 of 229 WooCommerce tests and 239 of 244 REST API tests ([rows](docs/results.md#2232-rc2-conformance-on-azure-mysql-paid-window-w5-sprint-rc1212)). But it loses writes after a Durable Object isolate memory reset under WooCommerce. Write-loss events in the arm windows: wp 3, wc 28, wc-api 2. That is the open limit [#1572](https://github.com/skyphusion-labs/pagefeather/issues/1572). Use MySQL for a store: WooCommerce here is [experimental and unsupported](docs/guide/limits.md#woocommerce-on-the-built-in-database-is-experimental-and-unsupported-4557). The fi1211 stranger run (main d9360b24, Workers Free, 2 vCPU box, rows on [#1861](https://github.com/skyphusion-labs/pagefeather/issues/1861)) deployed a plain WordPress site in 219 s and 256 s, and it served `/` with 200. WooCommerce did not install there ([#2178](https://github.com/skyphusion-labs/pagefeather/issues/2178)). On Workers Paid (main 3d8fb89b, `WOO_ACTIVE=1`), the pi1211 stranger run installed WooCommerce 11.2.1 in a deploy of 361 s, and `/shop/`, `/cart/` and `/my-account/` answered 200. Placing an order was not tested, and no payment method is set up out of the box ([row](https://github.com/skyphusion-labs/pagefeather/issues/1861#issuecomment-7618217358)).
- **Stranger runs have tried the installer, path by path.** In each, a seat with no memory of this repository followed only the docs on a fresh account (the fi1211 and pi1211 rows on [#1861](https://github.com/skyphusion-labs/pagefeather/issues/1861), for example the MySQL path on PlanetScale, which passed). The doc defects each run found are tracked there. Not every path has been run. If you set it up on a fresh Cloudflare account, please tell us how it went in [#1557](https://github.com/skyphusion-labs/pagefeather/issues/1557).

The test classes, every failing test and the per-tier notes are on the [limits](docs/guide/limits.md) page and in the [results](docs/results.md). How to run these tests again: the [conformance runbook](docs/runbooks/conformance.md).

## What to expect on Cloudflare

- **Fast public pages.** Pages for logged-out visitors come from Cloudflare's cache and often never run PHP ([evidence](docs/research/load-152.md)).
- **Slower admin and checkout.** wp-admin, cart, checkout and logged-in pages run PHP every time. The first request after a quiet spell can take 3 to 9 seconds more ([#1169](https://github.com/skyphusion-labs/pagefeather/issues/1169)).
- **Plugins go in when you deploy**, not from wp-admin, and memory limits how many fit ([plugins and themes](docs/guide/plugins-and-themes.md), [how many fit](docs/guide/limits.md#how-many-plugins-fit)).

Live examples: [pagefeather.dev](https://pagefeather.dev) (WordPress, built-in database), [wispress.dev](https://wispress.dev) (a WooCommerce demo on the built-in database; see the store note above) and [ggc.sh](https://ggc.sh) (a store on MySQL).

## Why not a container?

Pagefeather runs PHP as WebAssembly inside Workers, not in a container. We expect that to cost less when the site is idle and to scale without planning. That is our goal, not a measured result yet ([#1562](https://github.com/skyphusion-labs/pagefeather/issues/1562)), so we claim no win over containers. The same engine also runs on other edge platforms, each with its own host layer; see the next section.

## Other edge platforms: Preview and Research

Each platform runs the same WordPress on a different host layer, in accounts you own, with no hosted Pagefeather service. None is on the supported path yet, and the formal conformance round has not run on any of them. A direct WordPress browser run of the published 0.7.2 release on Bunny Database (SQLite) passed 43 of 118 tests (run #3790, 2026-12-23, [rows](docs/results/runs/3790-direct-072.md)). That is the current Bunny figure. An earlier run from a source checkout passed 45 of 118 (run #3790, 2026-12-22, [rows](docs/results/runs/3790-bunny-wordpress-sqlite.md)). The Azion run stopped in setup and has no score. Preview platforms install from a `pagefeather` command; read the limits in the table and keep a backup. Research platforms are for people who want to help build the path. Some still lean on Cloudflare pieces (a D1 bridge, a Workers gateway, Hyperdrive); the table says where.

| Platform | What it runs | Measured so far | What is not done |
| --- | --- | --- | --- |
| **Bunny.net Edge Scripting** (Preview) | The Pagefeather engine in an Edge Script. Bunny Database (SQLite) or your own MySQL over verified TLS. Bunny Storage for media. Optional Upstash Redis and QStash. Install with the `pagefeather bunny` command or `deploy-example.py`. [Guide](deploy/bunny/README.md). | WordPress browser suite at `c59f6ce6`: 17 of 22 on Azure MySQL, 7 of 22 on Bunny Database. On Azure MySQL, 7 of 7 test checkouts saved an order. Backup, restore and a custom hostname passed ([rows](docs/results.md#automated-bunny-edge-deployment)). | WooCommerce and Gutenberg suites not run. SQLite checkout timed out 4 of 7 times, so treat it as a test only. MySQL reach from every Bunny location is not verified. |
| **Wasmer Edge (WASIX)** (Research) | A WASIX build of the engine ([engine/wasix](engine/wasix/README.md)) with native PHP MySQL: Wasmer-managed MySQL, or Azure over verified TLS. Media on a Wasmer volume. Staged releases, rollback, custom hostnames and a full-site transfer. [Guide](research/wasmer-edge/README.md). | On Azure: WordPress 7.2 installed and a Store API checkout made an order; home page p50 450 ms ([rows](docs/results.md#wasix-wordpress-and-woocommerce-on-azure-mysql)). On managed MySQL: a checkout, media and thumbnails survived release, rollback and a restore to a fresh app; home page median 916 to 970 ms ([rows](docs/results.md#wasix-wasmer-storefront-and-recovery)). | It uses PHP's development HTTP server; a supported path needs a production HTTP host. Volumes are in one region. Managed MySQL TLS runs with chain checks off (a private CA). Plugin installs in the lifecycle check returned 502 ([rows](docs/results.md#wasmer-plugin-lifecycle)). Wasmer to Azure from Roubaix timed out. |
| **Gcore FastEdge (standard WASI)** (Research) | WordPress built as a standard WASI HTTP component on a PHP 8.5 SDK (not the pinned engine). SQLite is loaded from a snapshot each request, and writes persist through an HTTPS bridge to a D1 database in your Cloudflare account; `--kind mysql` uses Azure MySQL through a relay. The `pagefeather fastedge` command adds, checks, updates, rolls back and removes a fixture. [CLI](deploy/fastedge/README.md), [research](research/wasi-edge/README.md). | Home page 12 of 12 at concurrency four, median 448 ms. A post write and a separate REST read passed, and a stale write returned 412. Login and the dashboard worked with separate asset and runtime apps ([rows](docs/results.md#standard-wasi-on-gcore-fastedge)). | WooCommerce checkout fails on hosted FastEdge (HTTP 532, execution and memory limits); it passed only in local runners. One app with the full browser bundle exceeded the plan's memory limit. The command needs a prebuilt component and a relay you set up ([#2710](https://github.com/skyphusion-labs/pagefeather/issues/2710)). |
| **Azion Functions** (Preview) | Private WordPress and WooCommerce staging behind a generated Cloudflare Workers gateway. SQLite snapshots, or a dedicated Azure MySQL schema through Hyperdrive. The `pagefeather azion` command covers setup, add, update, check, backup, restore, rollback and remove. [CLI](deploy/azion/README.md), [staging runbook](research/azion-edge/STAGING.md). | From a packed npm tarball, both backends passed admin, publishing, WooCommerce checkout, media, object cache, scheduled cron and mail. Rollback served the earlier revision, and a SQLite backup restored into a new site with its order ([rows](docs/results.md#persistent-azion-staging)). | SQLite snapshots are capped at 1,900,000 bytes. On a restored SQLite site, a new cart write returned HTTP 503. First seed and first dashboard requests sometimes needed a retry. Use the Azure workflow for MySQL recovery. |
| **Deno (local)** (Research) | One WordPress site on a loopback address with the pinned engine and a local SQLite database. [Guide](runtime/deno/README.md). | Boot and first home page median 662 ms on macOS arm64 ([benchmark](research/deno-opcache/README.md)). | Local only. No scheduled jobs, mail or WooCommerce. It is the lab the Bunny path grew from, not a host. |

## Cost on Cloudflare

- One site on Workers Paid: $5 a month.
- Many sites on Workers for Platforms: $30 a month for two or more sites.
- MySQL option: Workers Paid plus a MySQL host (you choose the host; any MySQL 8 server works. We recommend Azure Database for MySQL. PlanetScale is a supported option: one Cloudflare bill, which needs a paid Cloudflare plan, but slower, about twice the queries a page). It does not run on Workers Free ([#2195](https://github.com/skyphusion-labs/pagefeather/issues/2195)).

Full figures: [cost](docs/guide/cost.md).

## More docs

- [Guide](docs/guide/README.md): install, log in, day-to-day work, limits, cost.
- [Engineering](docs/engineering/README.md): how it works, conformance, measured results, IaC.
- [Docs map](docs/README.md) and the [deploy reference](deploy/README.md).
- Other edge platforms, not supported yet. Preview: [Bunny.net](deploy/bunny/README.md) and [Azion Functions](deploy/azion/README.md). Research: [Wasmer Edge](research/wasmer-edge/README.md), [Gcore FastEdge](deploy/fastedge/README.md) and [local Deno](runtime/deno/README.md). Each guide states its measured limits. Each platform bills through its own provider.

If you use an engine mirror, keep logins out of `LEAN_BASE_URL` and `PF_ENGINE_BASE_URL`. Use a public base URL. See [engine download settings](deploy/README.md#engine-download-settings).

The repository was named `wordpress-on-cloudflare` before 2026-11-13.

## Contributing

Contributions are welcome, from a typo fix to a newly measured result. A failed deploy on a plan we have not tried is useful too. Start with [CONTRIBUTING.md](CONTRIBUTING.md). Accessibility: [ACCESSIBILITY.md](ACCESSIBILITY.md).

## License

GPL-2.0-or-later: the terms of the GNU General Public License version 2, or (at your option) any later version. See [LICENSE](LICENSE) for the version 2 text.

The Pagefeather engine includes PHP and the Zend Engine. See [NOTICE](NOTICE) for the required acknowledgment lines and the list of linked components. The license texts are in [engine/notices/LICENSES](engine/notices/LICENSES). Each GitHub Release that ships the engine carries `NOTICE`, `SOURCE`, and `LICENSES.tar.gz`. A version tag ships the pinned lean engine (`runtime/engine.lock`). `PHP_ENGINE=npm` builds the npm Playground engine instead. The custom engine (variant s1-lean) is a separate prerelease; its notices are `engine/notices/lean/`.
