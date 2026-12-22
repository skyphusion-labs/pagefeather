## L2 object cache on and off, live (#2648)

| Id | Plan | Date (UTC) | Wrangler | Command | Result |
| --- | --- | --- | --- | --- | --- |
| #2648 L2 on against off | Workers Free (account test2) | 2026-12-22 18:02 to 18:40 | 4.107.0 (the pin, deploy/tools/package.json:6) | `VARIANT=b-dosql MEDIA=0 BENCH=0 ./deploy/deploy.sh` at commit 5a268bde with a measurement patch; arms off, on, off, on; 20 cold samples for each page class in each arm (240 samples, each from a new engine) | On was slower for all three classes. Pooled p50 off and on: front page 1929 and 2366 ms, admin 1844 and 2206 ms, REST 1418 and 1898 ms. Verdict: off by default |

Time for each arm, in ms. `store` is the p50 of the time that the on arms spent in the store.

| Arm | Front p50, p95 | Admin p50, p95 | REST p50, p95 | store (front, admin, REST) |
| --- | --- | --- | --- | --- |
| off 1 | 1981, 2432 | 1978, 2377 | 1498, 1706 | none |
| on 1 | 2303, 3000 | 2151, 2668 | 1898, 2251 | 523, 388, 539 |
| off 2 | 1888, 2149 | 1820, 2227 | 1402, 1668 | none |
| on 2 | 2377, 3331 | 2222, 2903 | 1963, 2680 | 644, 419, 569 |

- The difference between the two off arms (p50) was 93, 158 and 96 ms. On was slower than off by 436, 362 and 479 ms.
- Store reads for each request: 80 (front), 51 (admin), 74 (REST). All were hits.
- Store writes and deletes, from the counts that the script reads in the response header: on 1, 100 writes and 16 deletes, 55 writes skipped at the cap; on 2, 77 writes, no deletes, 17 skipped. The off arms made none. The Cloudflare GraphQL KV counts were empty, so we use the script counts.
- No failed, throttled or discarded operation. The tail had 1184 events and no line about a limit, memory or a cache failure.

Limits of this run:

- Workers Free only. Workers Paid was not measured.
- One site with 20 posts and 5 categories, and one client. WP-Cron and remote HTTP were off.
- The patch raised the lifetime floor of KV entries from 60 to 3600 s. This favours the store.
- One data center path.
- Redis was not measured.

Account: the pagefeather#2648 ruling named the testmackaye account. The lead moved the run to test2.
