# Evidence for each database route (#3829)

This page says what evidence exists for each database route of `pagefeather site add`. It was written on 2026-12-24. It changes no support level: the [support matrix](../guide/support-matrix.md) and the [README](../../README.md) say what is supported.

No release 0.8.0 exists yet, and **no cell here is evidence for 0.8.0**. Each hosted result names its date or version.

## The marks

| Mark | Meaning |
| --- | --- |
| unsupported | The CLI refuses the command for this edge and database. |
| unmeasured | We have no record to show. It does not mean that the thing fails. |
| fixture | A test with stand-ins runs in CI. No provider was called. |
| hosted | It ran at the provider. The note says when, with which command, and whether it failed. |
| upstream | A test suite of WordPress or WooCommerce ran on a hosted site of this edge and database. It is not a pass: the linked rows give the counts. |

A hosted result is one run or a few runs. A test suite run used the deploy scripts or a source build, not `site add`.

## Table

| # | Route | Add | Upstream suite | Cache invalidation | Outage and recovery | Site isolation | Restore | Removal |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Cloudflare, SQLite | hosted | upstream | fixture | unmeasured | unmeasured | hosted | hosted |
| 2 | Cloudflare Workers for Platforms, SQLite | hosted | upstream | fixture | unmeasured | hosted | unsupported | hosted |
| 3 | Bunny, SQLite | hosted | upstream | unmeasured | unmeasured | unmeasured | unsupported | hosted |
| 4 | Azion, SQLite | hosted | unmeasured | unmeasured | unmeasured | unmeasured | hosted | hosted |
| 5 | FastEdge, SQLite | hosted | unmeasured | unmeasured | hosted | unmeasured | unsupported | hosted |
| 6 | Cloudflare, MySQL attach | hosted | upstream | fixture | unmeasured | unmeasured | hosted | hosted (failed) |
| 7 | Cloudflare Workers for Platforms, MySQL attach | hosted | upstream | fixture | unmeasured | unmeasured | unsupported | fixture |
| 8 | Bunny, MySQL attach | hosted | upstream | unmeasured | unmeasured | unmeasured | unsupported | hosted |
| 9 | FastEdge, MySQL attach | hosted | unmeasured | unmeasured | unmeasured | unmeasured | unsupported | unmeasured |
| 10 | Wasmer, MySQL attach | hosted | unmeasured | unmeasured | unmeasured | unmeasured | unmeasured | unmeasured |
| 11 | Cloudflare, MySQL create PlanetScale | hosted | upstream | fixture | unmeasured | unmeasured | unmeasured | hosted (failed) |
| 12 | Wasmer, MySQL create Wasmer | hosted | unmeasured | unmeasured | unmeasured | unmeasured | hosted (failed) | hosted |
| 13 | Azion, MySQL given at edge setup (no `site add` flag) | hosted | unmeasured | unmeasured | unmeasured | unmeasured | unmeasured | unmeasured |

## Notes for each route

### 1. Cloudflare, SQLite

- **Add** (hosted): 0.7.2, 2026-12-23, Workers Free and Paid: [0.7.2 run](runs/3740-cli-matrix.md). Published 0.7.2 does not serve static files on a new Cloudflare site ([#4489 record](runs/4489-static-files.md)). With the fix, `main`, 2026-12-24: [N1](runs/4489-static-files.md).
- **Upstream suite** (upstream): WordPress browser suite, 2026-12-14: [#2536 rows](../results.md#standalone-approach-a-and-b-dosql-on-wordpress-72).
- **Cache invalidation** (fixture): [object-cache.test.mjs](../../runtime/tests/object-cache.test.mjs), with a stand-in KV. No hosted check of a stale read.
- **Restore** (hosted): 0.7.2, 2026-12-23, Free: restore to a new site passed. The removal of the restored copy needed a manual bucket cleanup: [0.7.2 run](runs/3740-cli-matrix.md).
- **Removal** (hosted): 0.7.2, 2026-12-23: passed: [0.7.2 run](runs/3740-cli-matrix.md). In the [0.7.1 run](runs/3469-ls1220-cli-matrix.md), `--delete-data` on Paid exited 3.

### 2. Cloudflare Workers for Platforms, SQLite

- **Add** (hosted): 2026-12-19, one disposable site: [#3244 record](runs/3244-wfp-manifest.md).
- **Upstream suite** (upstream): 2026-12-21: [ca1216-cq61u7 WfP b-dosql rows](../results.md#packed-npm-browser-sign-in-and-standalone-sqlite-2891).
- **Cache invalidation** (fixture): [object-cache.test.mjs](../../runtime/tests/object-cache.test.mjs), with a stand-in KV. No hosted check of a stale read.
- **Site isolation** (hosted): 2026-11-06, deploy scripts, not the CLI: to add a third site and to remove the second left the others unchanged: [isolation.sh row](../results.md#results). This is not a test of access from one site to another.
- **Removal** (hosted): 2026-11-06, deploy scripts, not the CLI: the same `isolation.sh` run. Fixture: [remove-site-test.mjs](../../deploy/provision/tests/remove-site-test.mjs).

### 3. Bunny, SQLite

- **Add** (hosted): 0.7.1: `site add` failed once, then a resume passed: [0.7.1 run](runs/3469-ls1220-cli-matrix.md). 0.7.2: `bunny add` passed from a prepared clone, after a bundle failure in a clean clone: [0.7.2 run](runs/3740-cli-matrix.md).
- **Upstream suite** (upstream): WordPress browser suite, source checkout with a probe header: [#3790 record](runs/3790-bunny-wordpress-sqlite.md).
- **Removal** (hosted): 0.7.1, `site remove`, keep and delete: [0.7.1 run](runs/3469-ls1220-cli-matrix.md). 0.7.2, `bunny remove`: [0.7.2 run](runs/3740-cli-matrix.md).

### 4. Azion, SQLite

- **Add** (hosted): 0.7.1: passed: [0.7.1 run](runs/3469-ls1220-cli-matrix.md). 0.7.2: setup and add passed on a retry ([#4166](https://github.com/skyphusion-labs/pagefeather/issues/4166)): [0.7.2 run](runs/3740-cli-matrix.md).
- **Restore** (hosted): 0.7.1: passed: [0.7.1 run](runs/3469-ls1220-cli-matrix.md).
- **Removal** (hosted): 0.7.1, keep data: passed: [0.7.1 run](runs/3469-ls1220-cli-matrix.md). Published 0.7.2 `remove` exited 1 ([#4187](https://github.com/skyphusion-labs/pagefeather/issues/4187)): [0.7.2 run](runs/3740-cli-matrix.md).

### 5. FastEdge, SQLite

- **Add** (hosted): 2026-12-16, `pagefeather fastedge`, not `site add`: [FastEdge npm SQLite fixture rows](../results.md#wasix-wasmer-storefront-and-recovery).
- **Outage and recovery** (hosted): 2026-12-16, outage only: with the storage bridge removed, a warm guest page answered HTTP 503. Recovery was not run: [warm cache outage row](../results.md#wasix-wasmer-storefront-and-recovery).
- **Removal** (hosted): 2026-12-16, `pagefeather fastedge`, the database was kept: [FastEdge npm SQLite fixture rows](../results.md#wasix-wasmer-storefront-and-recovery).

### 6. Cloudflare, MySQL attach

- **Add** (hosted): `main` with #4496, 2026-12-24: the first site check failed, four repeats passed ([#4501](https://github.com/skyphusion-labs/pagefeather/issues/4501)): [N2](runs/4489-static-files.md). 0.7.1: failed: [0.7.1 run](runs/3469-ls1220-cli-matrix.md).
- **Upstream suite** (upstream): 2026-12-13 and 2026-12-14: [rc1212 approach A rows](../results.md#2232-rc2-conformance-on-azure-mysql-paid-window-w5-sprint-rc1212), [#2536 rows](../results.md#standalone-approach-a-and-b-dosql-on-wordpress-72).
- **Cache invalidation** (fixture): [object-cache.test.mjs](../../runtime/tests/object-cache.test.mjs), with a stand-in KV. No hosted check of a stale read.
- **Restore** (hosted): 2026-12-17, the older `worker restore`, Azure MySQL: passed on the second attempt: [recovery rows](../results.md#standalone-npm-recovery-2901).
- **Removal** (hosted): 0.7.1: **failed**. `--delete-data` refused ([#3538](https://github.com/skyphusion-labs/pagefeather/issues/3538)), `--keep-data` exited 3: [0.7.1 run](runs/3469-ls1220-cli-matrix.md).

### 7. Cloudflare Workers for Platforms, MySQL attach

- **Add** (hosted): 0.7.2, 2026-12-24: exit 0: [step 1](runs/4470-wfp-update-packs.md). Published 0.7.2 does not serve static files on a new Cloudflare site ([#4489 record](runs/4489-static-files.md)). `main` with #4496: [N3](runs/4489-static-files.md).
- **Upstream suite** (upstream): 2026-12-21: [ca1216-cq61u7 WfP kind a rows](../results.md#packed-npm-browser-sign-in-and-standalone-sqlite-2891).
- **Cache invalidation** (fixture): [object-cache.test.mjs](../../runtime/tests/object-cache.test.mjs), with a stand-in KV. No hosted check of a stale read.
- **Removal** (fixture): [remove-site-test.mjs](../../deploy/provision/tests/remove-site-test.mjs).

### 8. Bunny, MySQL attach

- **Add** (hosted): 2026-12-14, source installer, not `site add`: [operator-owned MySQL installer row](../results.md#automated-bunny-edge-deployment).
- **Upstream suite** (upstream): WordPress suite, 2026-12-14: [conformance row at #2523](../results.md#automated-bunny-edge-deployment).
- **Removal** (hosted): 2026-12-14, the source installer teardown, not `site remove`: [operator-owned MySQL installer row](../results.md#automated-bunny-edge-deployment).

### 9. FastEdge, MySQL attach

- **Add** (hosted): 2026-12-16, source tree, not `site add`. The home page failed after an update: [FastEdge WASI Azure lifecycle rows](../results.md#wasix-wasmer-storefront-and-recovery).

### 10. Wasmer, MySQL attach

- **Add** (hosted): 2026-12-15, source tree with Azure MySQL, not `site add`: [WASIX with Azure MySQL row](../results.md#wasix-wordpress-and-woocommerce-on-azure-mysql). A probe on 2026-12-16 from another region timed out: [Roubaix row](../results.md#wasix-wasmer-storefront-and-recovery).

### 11. Cloudflare, MySQL create PlanetScale

- **Add** (hosted): 0.7.1: passed: [0.7.1 run](runs/3469-ls1220-cli-matrix.md).
- **Upstream suite** (upstream): 2026-12-09, sites on PlanetScale made with the deploy scripts, not with this route: [cf1209 approach A rows](../results.md#2068-conformance-on-every-tier-sprint-cf1209).
- **Cache invalidation** (fixture): [object-cache.test.mjs](../../runtime/tests/object-cache.test.mjs), with a stand-in KV. No hosted check of a stale read.
- **Removal** (hosted): 0.7.1: **failed**. `--keep-data` exited 3: [0.7.1 run](runs/3469-ls1220-cli-matrix.md).

### 12. Wasmer, MySQL create Wasmer

- **Add** (hosted): 0.7.1: passed: [0.7.1 run](runs/3469-ls1220-cli-matrix.md).
- **Restore** (hosted): 0.7.1 `site restore`: **failed** ([#3621](https://github.com/skyphusion-labs/pagefeather/issues/3621)): [0.7.1 run](runs/3469-ls1220-cli-matrix.md). 2026-12-17, the older `wasmer` command: a recovery passed: [Wasmer npm recovery row](../results.md#wasix-wasmer-storefront-and-recovery).
- **Removal** (hosted): 0.7.1: passed: [0.7.1 run](runs/3469-ls1220-cli-matrix.md).

### 13. Azion, MySQL given at edge setup (no `site add` flag)

- **Add** (hosted): 2026-12-17, the `azion` command, not `site add`: [packaged managed MySQL check](../results.md#persistent-azion-staging).

## Not covered by any route above

- CI tests that one MySQL user per site cannot read another site, on MySQL 8.4 ([live-isolation-test.py](../../deploy/azure-mysql/tests/live-isolation-test.py)). `site add` does not make these users, so no route has this as its isolation evidence.
- Hosted cache invalidation, outage and recovery, isolation, restore and removal for each route need cloud windows ([#3829](https://github.com/skyphusion-labs/pagefeather/issues/3829)).
