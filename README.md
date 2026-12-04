# Pagefeather

<p align="center">
  <img src="site/assets/logo.svg" alt="Pagefeather" width="96" height="96">
</p>

**WordPress and WooCommerce on Cloudflare, in your own Cloudflare account.**

You build WordPress sites and you are tired of looking after a server. Pagefeather runs WordPress on Cloudflare Workers instead. Your wp-admin, plugins and themes work the way you expect. You keep your own Cloudflare account. There is no hosted Pagefeather service, and nothing here sells you one.

**New here?** Go to [Start here](docs/guide/start-here.md): install a site, log in, and see the limits. Coming from cPanel or a LAMP host? Read [From a LAMP host](docs/guide/from-lamp.md) first.

This is pre-alpha. Some parts are measured and solid, some are still being built, and the [known limitations](docs/guide/limits.md) page says which is which. Please read it before you build.

## Two ways to run a site

| | Workers Free | Workers Paid ($5 a month) |
| --- | --- | --- |
| **Built-in database.** The database lives inside Cloudflare, next to the site. No MySQL server. | WordPress and a light shop. Editing a WooCommerce store does not fit in Free's memory ([#638](https://github.com/skyphusion-labs/pagefeather/issues/638)). | WordPress and a light shop. [Start here](docs/guide/start-here.md). |
| **MySQL.** The site uses a MySQL server you run somewhere else. Use this for a real store. | No. The installer stops at Free's CPU limit. | WordPress and a real store. [Start here: MySQL](docs/guide/start-here-mysql.md). You also pay for the MySQL server. |

**Running a busy store?** Use MySQL. The built-in database can lose a write when many people edit the store at once. When that happens the site shows an error; it never says "saved" for a write it lost. That is a stated limit, not a bug we are chasing ([details](docs/guide/limits.md#woocommerce-on-the-built-in-database-the-measured-write-load-windows-1572-1593-1632)).

## Does it behave like real WordPress?

We run the official WordPress and WooCommerce test suites against every way of running a site, and against stock WordPress with the same versions. The goal is to match stock. CI builds this table from the [measured results](docs/results.md), so it cannot drift.

<!-- conformance:begin run=#1558 -->
| Tier | Plan | WordPress | WooCommerce | WooCommerce REST API | Failures by class, our open bugs |
| --- | --- | --- | --- | --- | --- |
| stock | stock wp-env (Docker, WP 7.1.5), no Pagefeather | 22 of 22 | 224 of 229 | 211 of 214 | reference |
| approach A | Paid (approach A, Hyperdrive) | 21 of 22 | 204 of 229 | 214 of 214 | 4 suite; 24 latency; 2 not reproduced; [#1078](https://github.com/skyphusion-labs/pagefeather/issues/1078) |
| WfP b-dosql | Paid (WfP, b-dosql) | 14 of 22 | not measured | not measured | ours (data loss); [#1570](https://github.com/skyphusion-labs/pagefeather/issues/1570), [#1572](https://github.com/skyphusion-labs/pagefeather/issues/1572) |
| WfP kind a | Paid (WfP, kind a) | 22 of 22 | 203 of 229 | 214 of 214 | 9 suite; 20 latency; 1 not reproduced; [#1078](https://github.com/skyphusion-labs/pagefeather/issues/1078) |

Passed tests of expected, per suite. Run #1558, 2026-11-30. Build 0bbec65, engine e187d5fa1. Suite pins: wordpress-develop 984163c9 (WP 7.1.5); woocommerce 67e007c3 (11.2.1). Every row, its command and its raw run: [results](docs/results.md). Each failing test with its class: [classification](docs/results-raw/ev1130/README.md).
<!-- conformance:end -->

In plain words:

- **MySQL** matches stock WordPress and the WooCommerce REST API. In the WooCommerce browser tests it fails more than stock, and every extra failure is a slow admin page or a flaky test, not a broken feature. Making the admin faster is open work ([#1078](https://github.com/skyphusion-labs/pagefeather/issues/1078)).
- **Built-in database** passes most WordPress tests, but WooCommerce results are not stable under the test load. That is the memory limit above. Use MySQL for a store.
- **No stranger has tried the installer yet.** If you set it up on a fresh Cloudflare account, please tell us how it went in [#1557](https://github.com/skyphusion-labs/pagefeather/issues/1557).

The test classes, every failing test and the per-tier notes are on the [limits](docs/guide/limits.md) page and in the [results](docs/results.md).

## What to expect

- **Fast public pages.** Pages for logged-out visitors come from Cloudflare's cache and often never run PHP ([evidence](docs/load-152.md)).
- **Slower admin and checkout.** wp-admin, cart, checkout and logged-in pages run PHP every time. The first request after a quiet spell can take 3 to 9 seconds more ([#1169](https://github.com/skyphusion-labs/pagefeather/issues/1169)).
- **Plugins go in when you deploy**, not from wp-admin, and memory limits how many fit ([plugins and themes](docs/guide/plugins-and-themes.md), [how many fit](docs/guide/limits.md#how-many-plugins-fit)).

Live examples: [pagefeather.dev](https://pagefeather.dev) (WordPress, built-in database), [wispress.dev](https://wispress.dev) (a store, built-in database) and [ggc.sh](https://ggc.sh) (a store on MySQL).

## Why not a container?

Pagefeather runs PHP as WebAssembly inside Workers, not in a container. We expect that to cost less when the site is idle and to scale without planning. That is our goal, not a measured result yet ([#1562](https://github.com/skyphusion-labs/pagefeather/issues/1562)), so we claim no win over containers. Pagefeather runs on Cloudflare only, on purpose.

## Cost

- One site on Workers Paid: $5 a month.
- Many sites on Workers for Platforms: $30 a month for two or more sites.
- MySQL option: Workers Paid plus a MySQL host (Azure Database for MySQL or PlanetScale work well).

Full figures: [cost](docs/guide/cost.md).

## More docs

- [Guide](docs/guide/README.md): install, log in, day-to-day work, limits, cost.
- [Engineering](docs/engineering/README.md): how it works, conformance, measured results, IaC.
- [Docs map](docs/README.md) and the [deploy reference](deploy/README.md).

The repository was named `wordpress-on-cloudflare` before 2026-11-13.

## Contributing

Contributions are welcome, from a typo fix to a newly measured result. A failed deploy on a plan we have not tried is useful too. Start with [CONTRIBUTING.md](CONTRIBUTING.md). Accessibility: [ACCESSIBILITY.md](ACCESSIBILITY.md).

## License

GPL-2.0-or-later: the terms of the GNU General Public License version 2, or (at your option) any later version. See [LICENSE](LICENSE) for the version 2 text.

The pagefeather engine includes PHP and the Zend Engine. See [NOTICE](NOTICE) for the required acknowledgment lines and the list of linked components. The licence texts are in [engine/notices/LICENSES](engine/notices/LICENSES). Each GitHub Release that ships the engine carries `NOTICE`, `SOURCE`, and `LICENSES.tar.gz`. A version tag ships the pinned lean engine (`spikes/b2-wordpress/engine.lock`). `PHP_ENGINE=npm` builds the npm Playground engine instead. The custom engine (variant s1-lean) is a separate prerelease; its notices are `engine/notices/lean/`.
