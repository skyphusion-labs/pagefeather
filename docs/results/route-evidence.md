# Evidence for each database route (#3829)

This page says what evidence exists for each database route of `pagefeather site add`. It was written on 2026-12-24. It changes no support level: the [support matrix](../guide/support-matrix.md) and the [README](../../README.md) say what is supported.

0.8.0 is released (2026-12-26). **A cell is evidence for 0.8.0 only if its note names 0.8.0.** Each hosted result names its date or version.

## The marks

| Mark | Meaning |
| --- | --- |
| unsupported | The CLI refuses the command for this edge and database. |
| unmeasured | We have no record to show. It does not mean that the thing fails. |
| fixture | A test with stand-ins runs in CI. No provider was called. |
| hosted | It ran at the provider with a `pagefeather site` command. |
| hosted, other command | It ran at the provider with another command or a script, and no `pagefeather site` run of it passed. The note says which. |
| upstream | A test suite of WordPress or WooCommerce ran on a hosted site of this edge and database. It is never a pass: the linked rows give the counts. |
| (failed) | Added to a mark when every cited run failed. |
| (mixed) | Added to a mark when some cited runs failed and some passed. On `upstream` it means that a suite gave no result. Test failures inside a suite add no suffix. |
| (part) | The record covers only a part of what the column means. |

For (failed) and (mixed), a run also counts as failed when the command passed and the record shows that its result was not usable as documented.

A hosted result is one run or a few runs. A test suite run used the deploy scripts or a source build, not `site add`.

The columns: **cache invalidation** means that a change to the site is seen after it, in the object cache or in the guest page cache, and the note says which. **Outage and recovery** means that a provider, database or storage that the running site needs stops, and the site serves again after it. **Site isolation** means that one site cannot read or change the data of another.

## Table

| # | Route | Add | Upstream suite | Cache invalidation | Outage and recovery | Site isolation | Restore | Removal |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Cloudflare, SQLite | hosted (mixed) | upstream | hosted, other command | unmeasured | unmeasured | hosted | hosted (mixed) |
| 2 | Cloudflare Workers for Platforms, SQLite | hosted | upstream | fixture | unmeasured | hosted, other command (part) | unsupported | hosted, other command (mixed) |
| 3 | Bunny, SQLite | hosted (mixed) | upstream | hosted, other command | unmeasured | unmeasured | unsupported | hosted |
| 4 | Azion, SQLite | hosted (mixed) | unmeasured | unmeasured | unmeasured | unmeasured | hosted | hosted (mixed) |
| 5 | FastEdge, SQLite | hosted, other command (mixed) | unmeasured | hosted, other command | hosted, other command (part) | unmeasured | unsupported | hosted, other command |
| 6 | Cloudflare, MySQL attach | hosted (mixed) | upstream | fixture | unmeasured | unmeasured | hosted, other command (mixed) | hosted (failed) |
| 7 | Cloudflare Workers for Platforms, MySQL attach | hosted (mixed) | upstream | fixture | unmeasured | unmeasured | unsupported | hosted, other command (mixed) |
| 8 | Bunny, MySQL attach | hosted, other command | upstream | fixture | hosted, other command (part) | unmeasured | unsupported | hosted, other command |
| 9 | FastEdge, MySQL attach | hosted, other command (mixed) | unmeasured | unmeasured | unmeasured | unmeasured | unsupported | hosted, other command |
| 10 | Wasmer, MySQL attach | hosted, other command (mixed) | unmeasured | unmeasured | unmeasured | unmeasured | unmeasured | unmeasured |
| 11 | Cloudflare, MySQL create PlanetScale | hosted | upstream (mixed) | fixture | unmeasured | unmeasured | unmeasured | hosted (failed) |
| 12 | Wasmer, MySQL create Wasmer | hosted | unmeasured | unmeasured | unmeasured | unmeasured | hosted, other command (mixed) | hosted (mixed) |
| 13 | Azion, MySQL given at edge setup (no `site add` flag) | hosted, other command | unmeasured | unmeasured | unmeasured | unmeasured | unsupported | unmeasured |

## Notes for each route

### 1. Cloudflare, SQLite

- **Add** (hosted (mixed)): 0.7.2, 2026-12-23, Workers Free and Paid: [0.7.2 run](runs/3740-cli-matrix.md). Published 0.7.2 does not serve static files on a new Cloudflare site ([#4489 record](runs/4489-static-files.md)). With the fix, `main`, 2026-12-24: [N1](runs/4489-static-files.md).
- **Upstream suite** (upstream): WordPress browser suite, 2026-12-14: [#2536 rows](../results.md#standalone-approach-a-and-b-dosql-on-wordpress-72).
- **Cache invalidation** (hosted, other command): 2026-11-06, Workers Free, deploy scripts: `cache_coherence.py` changed the site and read logged-out pages with 0 failures ([coherence rows](../results.md#results)), and the `break.py` check that a new post purges the cached page passed ([approach B research](../research/approach-b.md)). The rows do not show the shared KV tier on. Fixture: [object-cache.test.mjs](../../runtime/tests/object-cache.test.mjs).
- **Restore** (hosted): 0.7.2, 2026-12-23, Free: restore to a new site passed. The removal of the restored copy needed a manual bucket cleanup: [0.7.2 run](runs/3740-cli-matrix.md).
- **Removal** (hosted (mixed)): 0.7.2, 2026-12-23: the first site was removed. The removal of the restored copy exited 3, then 2: [0.7.2 run](runs/3740-cli-matrix.md). 0.7.1 on Paid: three `--delete-data` removals exited 3: [0.7.1 run](runs/3469-ls1220-cli-matrix.md).

### 2. Cloudflare Workers for Platforms, SQLite

- **Add** (hosted): 2026-12-19, one disposable site: [#3244 record](runs/3244-wfp-manifest.md).
- **Upstream suite** (upstream): 2026-12-21: [ca1216-cq61u7 WfP b-dosql rows](../results.md#packed-npm-browser-sign-in-and-standalone-sqlite-2891).
- **Cache invalidation** (fixture): [object-cache.test.mjs](../../runtime/tests/object-cache.test.mjs), with a stand-in KV. No hosted check of a stale read.
- **Site isolation** (hosted, other command (part)): 2026-11-06, deploy scripts, not the CLI: to add a third site and to remove the second left the others unchanged: [isolation.sh row](../results.md#results). This is not a test of access from one site to another.
- **Removal** (hosted, other command (mixed)): 2026-11-06, `deploy/wfp/site remove`: the other sites stayed: [isolation.sh row](../results.md#results). 2026-11-28, `cli.mjs remove --delete-data` from a source tree: a clean run removed this site and one MySQL site. A remove of this site with a token without the Vectorize scope exited 3 (partial) and left the search index: [rr1128 criterion 4 row](../results.md#results), [#1484](https://github.com/skyphusion-labs/pagefeather/issues/1484). Fixture: [remove-site-test.mjs](../../deploy/provision/tests/remove-site-test.mjs).

### 3. Bunny, SQLite

- **Add** (hosted (mixed)): 0.7.1: `site add` failed once, then a resume passed: [0.7.1 run](runs/3469-ls1220-cli-matrix.md). 0.7.2: `bunny add` passed from a prepared clone, after a bundle failure in a clean clone: [0.7.2 run](runs/3740-cli-matrix.md).
- **Upstream suite** (upstream): Source checkout with a probe header, 2026-12-22: 45 passed and 73 failed: [#3790 record](runs/3790-bunny-wordpress-sqlite.md). Published 0.7.2, 2026-12-23: 43 passed and 75 failed: [0.7.2 suite run](runs/3790-direct-072.md).
- **Cache invalidation** (hosted, other command): Guest page cache, 2026-12-15, `bunny add --guest-cache` from a locally packed CLI: after a post edit the first read had the new title. Read from one place only: [guest HTML cache row](../results.md#automated-bunny-edge-deployment).
- **Restore** (unsupported): `site restore` is refused. A restore at add time, `bunny add --restore-bundle`, passed on 2026-12-15: [Bunny SQLite site recovery row](../results.md#automated-bunny-edge-deployment).
- **Removal** (hosted): 0.7.1, `site remove`, keep and delete: [0.7.1 run](runs/3469-ls1220-cli-matrix.md). 0.7.2, `bunny remove`: [0.7.2 run](runs/3740-cli-matrix.md).

### 4. Azion, SQLite

- **Add** (hosted (mixed)): 0.7.1: passed: [0.7.1 run](runs/3469-ls1220-cli-matrix.md). 0.7.2: setup and add passed on a retry ([#4166](https://github.com/skyphusion-labs/pagefeather/issues/4166)): [0.7.2 run](runs/3740-cli-matrix.md).
- **Upstream suite** (unmeasured): Published 0.7.2, 2026-12-23: the WordPress suite stopped in setup, because an admin screen answered HTTP 503 ([#4186](https://github.com/skyphusion-labs/pagefeather/issues/4186)). No test ran: [0.7.2 suite run](runs/3790-direct-072.md).
- **Restore** (hosted): 0.7.1: passed: [0.7.1 run](runs/3469-ls1220-cli-matrix.md).
- **Removal** (hosted (mixed)): 0.7.1, keep data: passed, and two Workers and two Durable Object namespaces per site stay on the account ([#3579](https://github.com/skyphusion-labs/pagefeather/issues/3579)): [0.7.1 run](runs/3469-ls1220-cli-matrix.md). Published 0.7.2 `remove` exited 1 ([#4187](https://github.com/skyphusion-labs/pagefeather/issues/4187)): [0.7.2 run](runs/3740-cli-matrix.md).

### 5. FastEdge, SQLite

- **Add** (hosted, other command (mixed)): 2026-12-16, `pagefeather fastedge add`: the first add answered HTTP 502, because the staged WordPress fixture was outdated. The CLI removed the app. The next run passed: [FastEdge npm SQLite fixture rows](../results.md#standard-wasi-on-gcore-fastedge).
- **Cache invalidation** (hosted, other command): 2026-12-16, research scripts. Guest page cache: after a WordPress write, one miss and then a hit on the new revision: ["Gcore WASI guest cache after WordPress writes" row](../results.md#standard-wasi-on-gcore-fastedge). Object cache: only a theme cache group flush between two apps through Redis was checked, not a database write: ["Gcore WASI shared theme object cache" row](../results.md#standard-wasi-on-gcore-fastedge).
- **Outage and recovery** (hosted, other command (part)): 2026-12-16, outage only: with the storage bridge removed, a warm guest page answered HTTP 503. Recovery was not run: [warm cache outage row](../results.md#standard-wasi-on-gcore-fastedge).
- **Removal** (hosted, other command): 2026-12-16, `pagefeather fastedge remove`, the database was kept: [FastEdge npm SQLite fixture rows](../results.md#standard-wasi-on-gcore-fastedge).

### 6. Cloudflare, MySQL attach

- **Add** (hosted (mixed)): `main` with #4496, 2026-12-24: the first site check failed, four repeats passed ([#4501](https://github.com/skyphusion-labs/pagefeather/issues/4501)): [N2](runs/4489-static-files.md). 0.7.1: failed: [0.7.1 run](runs/3469-ls1220-cli-matrix.md).
- **Upstream suite** (upstream): 2026-12-13 and 2026-12-14: [rc1212 approach A rows](../results.md#2232-rc2-conformance-on-azure-mysql-paid-window-w5-sprint-rc1212), [#2536 rows](../results.md#standalone-approach-a-and-b-dosql-on-wordpress-72). Newest, 2026-12-21: [ca1216-cq61u7 approach A rows](../results.md#packed-npm-browser-sign-in-and-standalone-sqlite-2891).
- **Cache invalidation** (fixture): [object-cache.test.mjs](../../runtime/tests/object-cache.test.mjs), with a stand-in KV. No hosted check of a stale read.
- **Restore** (hosted, other command (mixed)): 2026-12-17, the older `worker restore`, Azure MySQL: passed on the second attempt: [recovery rows](../results.md#standalone-npm-recovery-2901).
- **Removal** (hosted (failed)): 0.7.1: failed. `--delete-data` refused ([#3538](https://github.com/skyphusion-labs/pagefeather/issues/3538)), `--keep-data` exited 3: [0.7.1 run](runs/3469-ls1220-cli-matrix.md). On 2026-12-24 a site of `main` was removed after each of its adds ([record](runs/4489-static-files.md)). No exit code is recorded, so this does not count in the mark. The last removals of that day, over all sites, left two KV namespaces and three empty buckets, which were deleted by ID ([end note](https://github.com/skyphusion-labs/pagefeather/issues/4039)).

### 7. Cloudflare Workers for Platforms, MySQL attach

- **Add** (hosted (mixed)): 0.8.0 from npm, 2026-12-26: exit 0, its site check passed, 3 of 3 rounds of pages passed and 132 of 132 linked static files were good: [N1](runs/3844-wfp-published-update.md). `site update` of a 0.7.2 site to 0.8.0 passed twice in the same record (U1, U2); this table has no update column. 0.7.2, 2026-12-24: exit 0: [step 1](runs/4470-wfp-update-packs.md). Published 0.7.2 does not serve static files on a new Cloudflare site ([#4489 record](runs/4489-static-files.md)). `main` with #4496: [N3](runs/4489-static-files.md).
- **Upstream suite** (upstream): 2026-12-21: [ca1216-cq61u7 WfP kind a rows](../results.md#packed-npm-browser-sign-in-and-standalone-sqlite-2891).
- **Cache invalidation** (fixture): [object-cache.test.mjs](../../runtime/tests/object-cache.test.mjs), with a stand-in KV. No hosted check of a stale read.
- **Removal** (hosted, other command (mixed)): 0.8.0 from npm, 2026-12-26: `site remove --delete-data` ended with exit 3 on both sites, because the run token had no Vectorize right and the command could not check for a search index. All parts read back gone, and a separate read found 0 Vectorize indexes: [R1, R2](runs/3844-wfp-published-update.md). No `pagefeather site remove` run of this route has passed. Other command: 2026-11-28, `cli.mjs remove --delete-data` from a source tree: a clean run removed this site and one SQLite site: [rr1128 criterion 4 row](../results.md#results). On 2026-12-24 three sites of this route were removed with `cli.mjs remove` from a branch tree. The run files, which are not in this repository, show exit 3 for the three, with the search index left. The leftovers named under route 6 were over all sites ([end note](https://github.com/skyphusion-labs/pagefeather/issues/4039)).

### 8. Bunny, MySQL attach

- **Add** (hosted, other command): 2026-12-14, source installer, not `site add`: [operator-owned MySQL installer row](../results.md#automated-bunny-edge-deployment).
- **Upstream suite** (upstream): WordPress suite, 2026-12-14: [conformance row at #2523](../results.md#automated-bunny-edge-deployment).
- **Cache invalidation** (fixture): Guest page cache (`--guest-cache`): [guest-cache.test.mjs](../../research/bunny-edge/guest-cache.test.mjs), with a stand-in Redis and no database. No hosted check on MySQL.
- **Outage and recovery** (hosted, other command (part)): 2026-12-13, not `site add`: with the Azure firewall blocking the path, the site answered HTTP 503, and 200 after a rule was added: [Bunny Azure firewall control row](../results.md#automated-bunny-edge-deployment). This was a blocked path on a fresh server, not a database that stopped under a running site.
- **Restore** (unsupported): `site restore` is refused. A restore at add time, `bunny add --restore-bundle`, on 2026-12-15 failed once and passed on the retry. The source had no uploads: [Bunny Azure MySQL site restore rows](../results.md#automated-bunny-edge-deployment).
- **Removal** (hosted, other command): 2026-12-14, the source installer teardown, not `site remove`: [operator-owned MySQL installer row](../results.md#automated-bunny-edge-deployment).

### 9. FastEdge, MySQL attach

- **Add** (hosted, other command (mixed)): 2026-12-16, `site-deploy.py add --kind mysql`, the script behind `fastedge add`: the home page answered HTTP 532 on six of six checks, with no update involved: [FastEdge Azure MySQL read guard row](../results.md#standard-wasi-on-gcore-fastedge). The Terraform lifecycle runs of that day installed the site, then had home page failures after an update, and served the home page five of five times after a restore: [FastEdge WASI Azure lifecycle rows](../results.md#standard-wasi-on-gcore-fastedge).
- **Removal** (hosted, other command): 2026-12-16, `site-deploy.py remove` from the source tree, the script behind `fastedge remove`. Provider reads verified the removal of the app, binary and secrets: [FastEdge Azure MySQL read guard row](../results.md#standard-wasi-on-gcore-fastedge), [#2754](https://github.com/skyphusion-labs/pagefeather/issues/2754).

### 10. Wasmer, MySQL attach

- **Add** (hosted, other command (mixed)): 2026-12-15, source tree with Azure MySQL, not `site add`: [WASIX with Azure MySQL row](../results.md#wasix-wordpress-and-woocommerce-on-azure-mysql). A probe on 2026-12-16 from another region timed out: [Roubaix row](../results.md#wasix-wasmer-storefront-and-recovery).

### 11. Cloudflare, MySQL create PlanetScale

- **Add** (hosted): 0.7.1: passed: [0.7.1 run](runs/3469-ls1220-cli-matrix.md).
- **Upstream suite** (upstream (mixed)): 2026-12-09, sites on PlanetScale made with the deploy scripts, not with this route: [cf1209 approach A rows](../results.md#2068-conformance-on-every-tier-sprint-cf1209). The WooCommerce browser suite gave no result: both runs stopped in its global setup.
- **Cache invalidation** (fixture): [object-cache.test.mjs](../../runtime/tests/object-cache.test.mjs), with a stand-in KV. No hosted check of a stale read.
- **Removal** (hosted (failed)): 0.7.1: failed. `--keep-data` exited 3: [0.7.1 run](runs/3469-ls1220-cli-matrix.md).

### 12. Wasmer, MySQL create Wasmer

- **Add** (hosted): 0.7.1: passed: [0.7.1 run](runs/3469-ls1220-cli-matrix.md).
- **Restore** (hosted, other command (mixed)): 0.7.1 `site restore` exited 1. This was not a test of the documented restore: the test driver could not make the staged target ([#3621](https://github.com/skyphusion-labs/pagefeather/issues/3621)), and the CLI refused a full site as the target: [0.7.1 run](runs/3469-ls1220-cli-matrix.md). Older restores passed: a full restore on 2026-12-16 ([full site restore row](../results.md#wasix-wasmer-storefront-and-recovery)), and the `wasmer` command recovery on 2026-12-17 ([Wasmer npm recovery row](../results.md#wasmer-packed-npm-preview)).
- **Removal** (hosted (mixed)): 0.7.1: `--delete-data` passed on two apps. `--keep-data` was refused for managed MySQL with exit 1, where exit 2 was expected ([#3607](https://github.com/skyphusion-labs/pagefeather/issues/3607)): [0.7.1 run](runs/3469-ls1220-cli-matrix.md).

### 13. Azion, MySQL given at edge setup (no `site add` flag)

- **Add** (hosted, other command): 2026-12-17: a managed MySQL staging site ran at Azion ([persistent managed MySQL staging row](../results.md#persistent-azion-staging)). The record does not name the command that added it. `azion update` and `azion check` then passed on it ([packaged managed MySQL check](../results.md#persistent-azion-staging)).
- **Restore** (unsupported): `azion restore` takes a SQLite snapshot only, and `azion backup` refuses a MySQL site ([staging.py](../../research/azion-edge/staging.py)). Use the Azure database workflow. The support matrix showed this as preview when this page was written ([#4534](https://github.com/skyphusion-labs/pagefeather/issues/4534)).

## Not covered by any route above

- CI tests that one MySQL user per site cannot read another site, on MySQL 8.4 ([live-isolation-test.py](../../deploy/azure-mysql/tests/live-isolation-test.py)). `site add` does not make these users, so no route has this as its isolation evidence.
- Where a cell says unmeasured or fixture, a hosted run is still missing, and it needs a cloud window ([#3829](https://github.com/skyphusion-labs/pagefeather/issues/3829)). The hosted results for cache, outage and restore above are older and narrower than what that issue asks.
