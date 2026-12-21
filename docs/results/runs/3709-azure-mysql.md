## Direct MySQL and Hyperdrive at 100 WooCommerce clients (#3709)

Both Workers ran in Ashburn (IAD) in the placement probes. At 100 clients, direct MySQL had a lower p95 on all three routes in this run. The largest gap was 280 ms on uncached requests. At 100 clients, the uncached medians differed by 11 ms. At one client, direct had a higher p95 for browse (3,518 vs 2,819 ms) and cached requests (520 vs 453 ms), but a lower uncached p95 by 554 ms. The uncached median was 43 ms higher with one client on direct. The direct run had one HTTP 5xx (#3746). The load client used nearly all available CPU in both runs. This pair cannot establish a throughput limit or a reliable winner.

| Id | Plan | Date (UTC) | Wrangler | Command | Result |
| --- | --- | --- | --- | --- | --- |
| #3709 lat1221hd | Workers Paid | 2026-12-21 | 4.107.0 | `python3 -I tests/conformance/latency_arm.py --kind approach-a --site lat1221hd --woo 1 --sub vivijure-coldrun --out hd.txt` | 12:24:08 to 12:30:38 UTC. Exit 0. All six cells measured. 10,518 requests, no errors. |
| #3709 lat1221direct | Workers Paid | 2026-12-21 | 4.107.0 | `python3 -I tests/conformance/latency_arm.py --kind approach-a --site lat1221direct --woo 1 --sub vivijure-coldrun --out direct.txt` | 12:33:55 to 12:40:23 UTC. Exit 0. All six cells measured. 10,797 requests, one HTTP 5xx. |

### What connected to MySQL

The [experiment](../../../research/lat1221/README.md) used revision `720ef46643f870d587f9b11d3159df46e1174dd5` (#3710). The two Workers used the lean driver. Both had workers.dev enabled. The account reported no custom Worker domains. The client used the workers.dev addresses. Cloudflare reported targeted placement in `azure:eastus` and a single version serving all traffic for each test.

| Live check at the start of load | Hyperdrive | Direct |
| --- | --- | --- |
| Worker version | `63e2f379-5767-467b-af98-3989a6c77f99` | `8298b82e-b31d-4ac7-9388-c88260d9439c` |
| Hyperdrive bindings in Worker settings | One, `HYPERDRIVE` | None |
| Database access | Approach A, origin pool limit 60, query cache disabled | MySQL over TCP with STARTTLS and the site secrets `LAT_USER`, `LAT_PASSWORD` and `LAT_DB` |
| Execution header on three operator probes | `remote-IAD` | `remote-IAD` |

The direct site used a separate staging database behind Hyperdrive for the import and store setup. We copied that database to the direct server over verified TLS. An old auto-draft was present in the copy and absent from staging at readback. After removing that same draft from the copy, MySQL checksums matched staging for posts, orders and users. We replaced the staging Worker with the [direct transport](../../../research/lat1221/direct.mjs) and removed the staging Hyperdrive config before either timed run.

A warmup with `LAT_PREFLIGHT=1` logged `lat1221-tls` with session cipher `TLS_AES_128_GCM_SHA256`, 45 ms to connect and 25 ms for ten sequential `SELECT 1` queries. We removed the flag and checked the live settings again before timing. The direct firewall wrapper returned exit 0. An independent Azure read returned `[]` after the test.

### End-to-end latency

Each step ran for 60 seconds, plus time for requests in flight. The same dedicated Vultr client in Los Angeles ran Hyperdrive first, then direct. These were anonymous WooCommerce GET requests. Browse used the visitor cookies from `cached-sbjs`. Cached allowed the page cache. Uncached used a fresh query parameter. No step placed an order. Neither run dropped a page or recorded a 4xx or timeout.

| Route | Clients | Hyperdrive p50 / p95 (ms) | Direct p50 / p95 (ms) | Hyperdrive requests | Direct requests | 5xx (HD / direct) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Browse | 1 | 233 / 2,819 | 238 / 3,518 | 103 | 104 | 0 / 0 |
| Browse | 100 | 630 / 1,370 | 602 / 1,244 | 3,730 | 3,902 | 0 / 0 |
| Cached | 1 | 201 / 453 | 197 / 520 | 247 | 238 | 0 / 0 |
| Cached | 100 | 561 / 1,222 | 562 / 1,169 | 3,860 | 3,833 | 0 / 0 |
| Uncached | 1 | 1,282 / 4,749 | 1,325 / 4,195 | 28 | 31 | 0 / 0 |
| Uncached | 100 | 1,536 / 5,210 | 1,525 / 4,930 | 2,550 | 2,689 | 0 / 1 |

### Database time and placement

The operator probes entered Cloudflare in Detroit (DTW). The [placement header](https://developers.cloudflare.com/workers/configuration/placement/) reported the execution location. Each `/_d1ping?n=11` probe read the site URL once on a new connection, then ten more times. The first read includes the connection. The later reads use the open connection.

| Measurement in ms | Hyperdrive | Direct |
| --- | ---: | ---: |
| First read on each of three probes | 7, 9, 10 | 31, 42, 30 |
| Median of ten later reads on each probe | 4, 4, 4 | 2, 3, 2 |
| Worker connection time p50 / p95 during the run | 4 / 33 | 31 / 67 |
| Worker total database time p50 / p95 during the run | 296 / 1,622 | 251 / 1,704 |

The last two rows use Cloudflare telemetry for application `perf` events across all six steps. Both runs had a median of one connection and 37 queries per logged request. The Worker connected faster through Hyperdrive. The direct path had faster repeated reads in these probes. The application logged 2,633 performance events for Hyperdrive and 2,772 for direct. All matched status 200. The performance logs do not account for the one 5xx the client saw. The cause remains unknown.

### Controls and limits

Each East US Azure MySQL server used General Purpose `Standard_D2ds_v4`, 128 GiB, required TLS and reported `max_connections=1365`. Each test user had a separate database and a 500-connection limit. Both Workers used remote OPcache and site packs, object caching on and L2 off.

Both imports matched the [fixture pin](../../../tests/fixtures/sample-store.env) and passed admin rotation and login. Each had 2,609 published products, 900 orders and one user. The standalone prep initially hit a WordPress database upgrade redirect. Both stores completed the upgrade before product setup. Five test products brought each to 2,614, with 900 orders. A separate fresh import after timing confirmed that the conformance runner already upgrades the store from 61833 to 64486 (#3447, #3743).

| Client measurement | Hyperdrive | Direct |
| --- | ---: | ---: |
| Time-weighted mean / peak non-idle CPU | 39.7% / 100% | 40.3% / 99.9% |
| Peak one-minute load on 3 vCPUs | 42.6 | 37.5 |
| Peak memory used (MiB) | 1,651 | 1,644 |
| Received / sent (MiB) | 1,566 / 29 | 1,616 / 30 |

The mean weights each interval by its elapsed seconds. Client CPU reached at least 95% in 17 of 70 intervals on each pass. Samples include the time to report progress. Only one run per path was made. Different servers, the fixed test order and client load can affect the result. This experiment does not compare cloud providers or establish conformance.

The six raw lines per run, settings checks, probes, telemetry summaries and client samples are in `docs/results-raw/3709-azure-mysql.json`. Both outputs passed the latency reader. Both Azure state lists were empty after destroy and both resource groups were absent. See #3709 for cleanup.
