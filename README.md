# Pagefeather

<p align="center">
  <img src="site/assets/logo.svg" alt="Pagefeather" width="96" height="96">
</p>

**WordPress and WooCommerce on Cloudflare, in your own Cloudflare account.**

This is for you if you build WordPress sites, for yourself or for clients, and you are tired of looking after a WordPress server. You keep your own Cloudflare account. There is no hosted Pagefeather service, and nothing here sells you one.

**New here?** Go to [Start here](docs/guide/start-here.md). That one page shows how to install a site, how to log in, and what the limits are. Please read the [known limitations](docs/guide/limits.md) before you build. If you come from cPanel or a LAMP host, read [From a LAMP host](docs/guide/from-lamp.md) first.

## Two ways to run a site

| | Workers Free | Workers Paid ($5 a month) |
| --- | --- | --- |
| **Built-in database.** The database lives next to the site inside Cloudflare. You need no MySQL server. | WordPress, and a light shop. Editing a WooCommerce store does not fit Free's memory ([#638](https://github.com/skyphusion-labs/pagefeather/issues/638)). | WordPress, and a light shop. [Start here](docs/guide/start-here.md). |
| **MySQL.** The site uses a MySQL server that you run somewhere else. Use this for a real WooCommerce store. | No. The installer stops at Free's CPU limit. | WordPress and a real store. [Start here: MySQL](docs/guide/start-here-mysql.md). You also pay for the MySQL server. |

Many sites on one account use Workers for Platforms: $30 a month for two or more sites ([cost](docs/guide/cost.md#cost-of-a-pagefeather-workers-for-platforms-account)).

With the built-in database option, one site handles about 5 requests a second for work the cache cannot answer ([evidence](docs/perf-dosql.md#what-sets-b-dosqls-limit)). Pages from the cache do not count toward that.

This is a young project. Some parts are measured and solid. Some are still being built. The pages below say which is which. Before 2026-11-13, the name of this repository was `wordpress-on-cloudflare`.

## How close to stock WordPress

We run the official WordPress and WooCommerce end-to-end test suites against each way of running a site, and against stock WordPress in Docker with the same suite pins. The goal is to match stock, not only to say "it works". This table is generated from [results](docs/results.md) by `tests/ci/readme_conformance.py`, and CI fails when it drifts.

<!-- conformance:begin run=#1558 -->
| Tier | Plan | WordPress | WooCommerce | WooCommerce REST API | Failures by class, our open bugs |
| --- | --- | --- | --- | --- | --- |
| stock | stock wp-env (Docker, WP 7.1.5), no Pagefeather | 22 of 22 | 224 of 229 | 211 of 214 | reference |
| approach A | Paid (approach A, Hyperdrive) | 21 of 22 | 204 of 229 | 214 of 214 | 4 suite; 24 latency; 2 not reproduced; [#1078](https://github.com/skyphusion-labs/pagefeather/issues/1078) |
| WfP b-dosql | Paid (WfP, b-dosql) | 14 of 22 | not measured | not measured | ours (data loss); [#1570](https://github.com/skyphusion-labs/pagefeather/issues/1570), [#1572](https://github.com/skyphusion-labs/pagefeather/issues/1572) |
| WfP kind a | Paid (WfP, kind a) | 22 of 22 | 203 of 229 | 214 of 214 | 9 suite; 20 latency; 1 not reproduced; [#1078](https://github.com/skyphusion-labs/pagefeather/issues/1078) |

Passed tests of expected, per suite. Run #1558, 2026-11-30. Build 0bbec65, engine e187d5fa1. Suite pins: wordpress-develop 984163c9 (WP 7.1.5); woocommerce 67e007c3 (11.2.1). Every row, its command and its raw run: [results](docs/results.md). Each failing test with its class: [classification](docs/results-raw/ev1130/README.md).
<!-- conformance:end -->

What the classes mean: **suite** is a test that also fails or is flaky on stock. **latency** is a test that stock passes and ours fails while a server request in its window took 2 s or more; that is our slow-admin problem ([#1078](https://github.com/skyphusion-labs/pagefeather/issues/1078)), and the class is a rule, not a proof. **not reproduced** failed once and passed on every repeat. **ours** is a defect of ours, with its issue linked.

Read the table this way:

- **MySQL (approach A and WfP kind a)** matches stock on WordPress (one approach A failure did not reproduce) and on the WooCommerce REST API. The WooCommerce browser suite fails more tests than stock, and every extra failure is latency or flaky. We found no new functional defect there.
- **Built-in database (b-dosql)** loses writes under the WordPress suite ([#1570](https://github.com/skyphusion-labs/pagefeather/issues/1570), [#1572](https://github.com/skyphusion-labs/pagefeather/issues/1572)). The WooCommerce suites now run to the end on b-dosql, but the result is not stable because of the memory limit ([#1572](https://github.com/skyphusion-labs/pagefeather/issues/1572)): the REST API suite (wc-api) passed 193 of 244 in its one run, and the WooCommerce suite (wc) passed between 49 and 110 of 229 across three runs on the same product code. Use the MySQL option for a store until those are fixed. The table above is run #1558. Newer runs on this tier (v0.3.0 product code, the sample store loaded, runs wc1202s, wc1202w, wc1202k and wc1202g) passed 18 to 20 of 22 in the WordPress suite across four runs; the failures were memory resets, the accepted limit below ([#1572](https://github.com/skyphusion-labs/pagefeather/issues/1572)). In the three runs that measured WooCommerce, wc passed 110, 49 and 60 of 229 (wc1202w, wc1202k, wc1202g). wc-api ran only in wc1202g; in the other two it did not run, because of a harness defect ([#1672](https://github.com/skyphusion-labs/pagefeather/issues/1672)) and a store reset that lost a write ([#1676](https://github.com/skyphusion-labs/pagefeather/issues/1676)). The rows are `#1632 wc1202s`, `#1632 wc1202w`, `#1632 wc1202k` and `#1632 wc1202g` (WfP b-dosql) in [results](docs/results.md); they are not in the table because the table holds one run.
- **The installer is ready but no stranger has tested it yet.** No one outside the project has followed these docs on a fresh Cloudflare account and reported back ([#1557](https://github.com/skyphusion-labs/pagefeather/issues/1557)). If you do, please tell us in that issue.

### The built-in database with WooCommerce: a stated limit

On the built-in database (b-dosql) with WooCommerce, a write-heavy request can still make the platform reset the Durable Object. The request then fails with a visible 500 (a `skyphusion_write_loss` answer that says what may have been saved). It does not answer success over a write that was lost; the tests that hold that line are in [#1582](https://github.com/skyphusion-labs/pagefeather/pull/1582).

**What to use it for.** The built-in database is for WordPress sites and a light shop. A real store should use the MySQL option. This is the project's decision (2026-12-02): we will not keep cutting memory from the built-in database to make it carry a busy store.

**What the sprint head (main `16ba925f9a0b`, [#1593](https://github.com/skyphusion-labs/pagefeather/issues/1593)) changed.** In the three windows below, no isolate memory reset happened, and 46 of 48 batch writes answered ok (the three main windows before it: 38 of 48; not a like-for-like pair: the new windows ran 3.3 minutes, not 4.5 to 5.5, on a newer main, with one extra `site update` before window 1, and not all of the seed's images loaded). On a store with 900 orders, the three admin screens (dashboard, orders, products) measured warm, boots included, 36 loads each, have a p50 of about 1 s and a p95 under 5 s (the `#1593 item 4` rows in [results](docs/results.md); the document request only, not a browser's full load). At the v0.3.0 freeze head (main `bc039be`, [#1632](https://github.com/skyphusion-labs/pagefeather/issues/1632), the `#1632 item 7` rows) the same three screens, warm, 36 loads each, have a p50 of 1.1 to 1.4 s and a p95 of 1.4 to 2.2 s; 2 of those 108 warm loads got no answer (client exceptions, one after 123 s).

**What is still true.** The first 50-product batch of a window failed in 2 of the 3 windows, each time with a storage reset (the second 50-product batch passed). A runtime that boots on every load (the cold worst case) has a p50 of 3.4 to 3.8 s on those screens, and 5 of 108 cold loads failed. At the freeze head `bc039be` a cold load has a p50 of 3.9 to 4.05 s and a p95 of 4.4 to 4.75 s, and 4 of 108 cold loads failed (one 500, three 503, two of them after about 59 s). A booted WooCommerce runtime sits near 80 MiB of wasm and a request takes it to a peak of 95 to 110 MiB, close to the platform's memory wall. A retired runtime beside a new boot can stack past that wall ([#598](https://github.com/skyphusion-labs/pagefeather/issues/598)), and a boot beside a retired runtime can fail its first INSERT with the memory-limit error ([#1616](https://github.com/skyphusion-labs/pagefeather/issues/1616)). The no-memory-reset result is for the three windows only: the seed on the same fresh site met a memory-labelled reset on an image upload ([#1617](https://github.com/skyphusion-labs/pagefeather/issues/1617)), and the hb1202 throwaway logged 41 platform memory-limit events in 14 hours, all in the cron leg (`PhpRuntime.alarm`, [#1570](https://github.com/skyphusion-labs/pagefeather/issues/1570); counted in [#1593](https://github.com/skyphusion-labs/pagefeather/issues/1593#issuecomment-7337178909)). The lazy-body engine does not help on this workload ([#1564](https://github.com/skyphusion-labs/pagefeather/pull/1564) stays held). **What the last throwaway test (2026-12-02, main `0980b0f`) showed.** Four clients wrote to a WooCommerce store at the same time for 8 minutes per run. One client sending one request at a time lost 0 of 69 writes, so the losses need concurrent requests. Of the requests that started with the PHP runtime below 100 MiB of wasm, 0 of 110 lost a write in one run and 1 of 125 in another; losses came at 101 to 115 MiB. Three remedies did not help (one run each): keeping the memory across a runtime restart (`PHP_MEMORY_REUSE`) lost more writes, 15 of 330 against 8 of 348; a time limit on the wait queue (`PHP_QUEUE_SHED_MS` 3000) shed 7 requests and the lost-write events did not fall, 20 against 12; a cap of 2 waiting requests answered 503 to 44 requests and left 12 lost-write events, the same as without it. The rows are in [#1632](https://github.com/skyphusion-labs/pagefeather/issues/1632). A real store should use the MySQL tiers. The measured windows:

<!-- limit:begin run=#1572 -->
| Window | Plan | Date (UTC) | Batch writes answered ok | write-loss events | Isolate resets |
| --- | --- | --- | --- | --- | --- |
| main 140 window 1 | Paid (WfP, b-dosql) | 2026-12-01 | 10 of 16 | 6 | 6 |
| main 140 window 2 | Paid (WfP, b-dosql) | 2026-12-01 | 16 of 16 | 0 | 0 |
| main 140 window 3 | Paid (WfP, b-dosql) | 2026-12-01 | 12 of 16 | 4 | 5 |
| lazy engine window 1 | Paid (WfP, b-dosql) | 2026-12-01 | 2 of 16 | 14 | 5 |
| lazy engine window 2 | Paid (WfP, b-dosql) | 2026-12-01 | 0 of 16 | 16 | 4 |
| lazy engine window 3 | Paid (WfP, b-dosql) | 2026-12-01 | 1 of 16 | 15 | 8 |
| sprint head window 1 | Paid (WfP, b-dosql) | 2026-12-02 | 16 of 16 | 0 | 0 |
| sprint head window 2 | Paid (WfP, b-dosql) | 2026-12-02 | 15 of 16 | 1 | 1 |
| sprint head window 3 | Paid (WfP, b-dosql) | 2026-12-02 | 15 of 16 | 1 | 1 |

One window is 16 batch product creates on one throwaway site. Run #1572. Build ids, the protocol and the raw lines: [results](docs/results.md).
<!-- limit:end -->

## Isolates, not containers

Pagefeather runs PHP and WordPress as WebAssembly inside Workers isolates. It does not run a container. That is the point of the project.

A container ships a whole PHP server, so it matches stock WordPress with no extra work. We chose isolates because we expect them to cost less at rest and to scale from zero without capacity planning. That is our design intent, not a measured result. Isolates are not instant for WordPress either: a request that boots a cold isolate can take 3 to 9 s more ([#1169](https://github.com/skyphusion-labs/pagefeather/issues/1169)). The hard part is to make WordPress behave the same inside an isolate. The table above is how we measure that.

We tried containers. The [`c1` spike](spikes/c1-woo-container/) is one, and the ggc.sh store ran in a Cloudflare Container until it moved to this framework ([#1471](https://github.com/skyphusion-labs/pagefeather/issues/1471)). Isolates are the product. A side-by-side row against stock WordPress in a container on another serverless provider is planned and not measured yet ([#1562](https://github.com/skyphusion-labs/pagefeather/issues/1562)), so this README claims no cost or speed win over containers.

Pagefeather runs on Cloudflare only, on purpose. Cloudflare is where this isolate architecture can run today. Other providers are not a goal.

## What works today, and where it stops

- **Guest pages can come from the edge cache.** Logged-out pages often never reach PHP. In our load test, cached reads ran at about 26 to 30 requests a second per site, with a p50 near 200 ms ([evidence](docs/load-152.md), 2026-11-08). That figure is a lower bound set by the test client.
- **Built-in database WooCommerce is a light storefront.** Cart, checkout, admin, and logged-in pages run PHP every time. Under load the site can reset, and a write in flight can be lost ([#1022](https://github.com/skyphusion-labs/pagefeather/issues/1022), [#1572](https://github.com/skyphusion-labs/pagefeather/issues/1572); [limits](docs/guide/limits.md)). For a real store, use the MySQL option.
- **The MySQL option runs WordPress and a real store on Workers Paid.** It needs an external MySQL server. A first request on a cold isolate can cost 3 to 9 s more at the client ([#1169](https://github.com/skyphusion-labs/pagefeather/issues/1169)). Checkout and admin timing limits are on the [limits](docs/guide/limits.md) page.
- **How many plugins fit** is a per-request memory limit on the heaviest admin pages ([How many plugins fit](docs/guide/limits.md#how-many-plugins-fit)). You add plugins when you deploy, not from wp-admin ([plugins and themes](docs/guide/plugins-and-themes.md)).

Live examples, all on this framework: [pagefeather.dev](https://pagefeather.dev) is a WordPress site with the built-in database. [wispress.dev](https://wispress.dev) is a WooCommerce store with the built-in database. [ggc.sh](https://ggc.sh) is a WooCommerce store with MySQL through Hyperdrive. Guest storefront pages are cached at the edge. Cart, checkout, account, and logged-in pages are never cached.

## Pick a doc path

| Path | Who it is for | Start |
| --- | --- | --- |
| **WordPress / LAMP** | Install a site, log in, day-2 work, plain limits and cost | [Guide](docs/guide/README.md) |
| **Engineering** | Workers, Durable Objects, Hyperdrive, conformance, measured results, IaC | [Engineering](docs/engineering/README.md) |

The full map of every page is the [docs map](docs/README.md). Every setting for a deploy is in the [deploy reference](deploy/README.md).

## Cost (short)

- One built-in database site on Workers Paid: $5 a month ([cost](docs/guide/cost.md), read 2026-11-06).
- Many sites on Workers for Platforms: $30 a month for two or more sites (same page).
- MySQL option: Workers Paid ($5 a month) plus a managed MySQL host. Prefer Azure Database for MySQL or PlanetScale ([cost](docs/guide/cost.md#the-mysql-option-the-database-server)).

## Contributing

Contributions are welcome, from a typo fix to a newly measured cell. A failed deploy on a plan we have not tried is a useful result too. Start with [CONTRIBUTING.md](CONTRIBUTING.md). Accessibility goals and how to report a barrier: [ACCESSIBILITY.md](ACCESSIBILITY.md).

## License

GPL-2.0-or-later: the terms of the GNU General Public License version 2, or (at your option) any later version. See [LICENSE](LICENSE) for the version 2 text.

The pagefeather engine includes PHP and the Zend Engine. See [NOTICE](NOTICE) for the required acknowledgment lines and the list of linked components. The licence texts are in [engine/notices/LICENSES](engine/notices/LICENSES). Each GitHub Release that ships the engine carries `NOTICE`, `SOURCE`, and `LICENSES.tar.gz`. A version tag ships the pinned lean engine (`spikes/b2-wordpress/engine.lock`). `PHP_ENGINE=npm` builds the npm Playground engine instead. The custom engine (variant s1-lean) is a separate prerelease; its notices are `engine/notices/lean/`.
