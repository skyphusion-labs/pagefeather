## The site check wait after `site add`, live check: NOT EXERCISED (#4524, #4501)

**This is not a pass.** 25 runs counted. Only 1 was exercised; the plan needs 2. No run failed, no run stopped, and no measurement failed. #4501 stays open.

The check asks: on a new Worker, does `site add` end with exit 0 when the site check or the admin login meets an early 404 or 500 after `GET /` first answered 200, and does the trace show that it met one? The plan and its classes are in #4524. The change under test is #4522.

| Id | Plan | Date (UTC) | Wrangler | Command | Result |
| --- | --- | --- | --- | --- | --- |
| 4524, 25 new sites, one at a time | Workers Paid | 2026-12-24 23:40 to 2026-12-25 01:49 | n/a, API | `pagefeather site add <site> --db mysql --attach <hyperdrive id> --placement azure:eastus` | **NOT EXERCISED.** 25 of 25 exit 0. Exercised: 1 (run 11). Not exercised: 24. Fail: 0. Stop: 0. Failed measurements: 0 |

Edge: `cloudflare` (workers.dev), the default. Database: MySQL, one Azure Database for MySQL flexible server (`B_Standard_B1ms`, East US) through one Hyperdrive configuration. Each run added a new site, removed it, and made the database again, empty. Every trace row is from location `DTW`. No trace row was lost.

### The exercised run (11)

- **What came:** after `GET /` had answered 200, one `GET /` answered 404 with 19,984 bytes and no mark header of the site, in 25 ms.
- **What `site add` printed:** `site check: guest GET /: HTTP 404 without any mark of the site; asking again in 3s`
- **The wait:** the pause was 3 s. The next answer, 200, arrived 5.3 s after the 404. The site check then passed, and `site add` ended with exit 0.
- Before the first 200, the same run had one `POST /_install` 404, asked again after 2 s.

The requests of run 11 to its site:

| Time (UTC) | Method and path | Status | ms | Bytes | Mark headers |
| --- | --- | --- | --- | --- | --- |
| 00:34:17.190 | POST /_install | 404 | 218 | 19984 | none |
| 00:34:32.898 | POST /_install | 200 | 13693 | 104663 | none |
| 00:34:33.294 | GET /_ocversions | 200 | 379 | 99 | none |
| 00:34:33.922 | POST /_ocversions | 200 | 628 | 227 | none |
| 00:34:34.288 | GET /_ocversions | 200 | 365 | 189 | none |
| 00:34:37.137 | GET / | 200 | 2840 | 84787 | x-entrypoint, x-pf-rendered |
| 00:34:37.770 | GET /wp-json/wc/store/v1/products | 404 | 630 | 114 | x-pf-call, x-pf-wc-routes |
| 00:34:39.602 | GET / | 200 | 1831 | 84787 | x-d1-calls, x-d1-failures, x-d1-ms, x-php-ms |
| 00:34:39.630 | GET / | 404 | 25 | 19984 | none |
| 00:34:44.884 | GET / | 200 | 2251 | 84787 | x-entrypoint, x-pf-rendered |
| 00:34:47.256 | GET / | 200 | 369 | 84787 | x-entrypoint, x-pf-rendered |
| 00:34:47.697 | GET /_ocversions | 200 | 440 | 189 | none |
| 00:34:48.141 | GET /wp-includes/css/dashicons.min.css | 200 | 443 | 59354 | none |
| 00:34:48.280 | GET /wp-includes/js/jquery/jquery.min.js | 200 | 133 | 87553 | none |
| 00:34:48.452 | GET /wp-includes/images/w-logo-blue.png | 200 | 170 | 3032 | none |
| 00:34:49.637 | POST /wp-login.php | 302 | 1182 | 0 | x-pf-call |

### Early answers before the first `GET / 200`

These do not count as exercised, because the check waited for them before #4522 too. Each 404 here had 19,984 bytes and no mark header. The one 500 had an empty body and no mark header.

| Unmarked answers | Runs | What came, and the printed pauses |
| --- | --- | --- |
| 0 | 7, 21 | nothing |
| 1 | the other 18 runs | `POST /_install` 404; 2 s |
| 2 | 19, 24 | two `POST /_install` 404; 2 and 4 s |
| 3 | 5 | `POST /_install` 404, 500, 404; 2, 4 and 8 s |
| 3 | 17 | `POST /_install` 404 (2 s), then `GET /_ocversions` 404 and `GET /` 404; no line was printed for these two |
| 6 | 8 | six `POST /_install` 404; 2, 4, 8, 10, 10 and 10 s |

### All runs

"Early" is the number of unmarked answers before the first `GET / 200`. "Asked again" is the number of "asking again" lines of the site check. "Seconds" is the whole `site add` run, with its 120 s wait.

| Run | Class | Exit | Early | Asked again | Seconds | Location |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | not exercised | 0 | 1 | 0 | 281 | DTW |
| 2 | not exercised | 0 | 1 | 0 | 278 | DTW |
| 3 | not exercised | 0 | 1 | 0 | 288 | DTW |
| 4 | not exercised | 0 | 1 | 0 | 278 | DTW |
| 5 | not exercised | 0 | 3 | 0 | 296 | DTW |
| 6 | not exercised | 0 | 1 | 0 | 273 | DTW |
| 7 | not exercised | 0 | 0 | 0 | 273 | DTW |
| 8 | not exercised | 0 | 6 | 0 | 328 | DTW |
| 9 | not exercised | 0 | 1 | 0 | 290 | DTW |
| 10 | not exercised | 0 | 1 | 0 | 274 | DTW |
| 11 | **exercised, pass** | 0 | 1 | 1 | 281 | DTW |
| 12 | not exercised | 0 | 1 | 0 | 283 | DTW |
| 13 | not exercised | 0 | 1 | 0 | 573 | DTW |
| 14 | not exercised | 0 | 1 | 0 | 292 | DTW |
| 15 | not exercised | 0 | 1 | 0 | 285 | DTW |
| 16 | not exercised | 0 | 1 | 0 | 278 | DTW |
| 17 | not exercised | 0 | 3 | 0 | 278 | DTW |
| 18 | not exercised | 0 | 1 | 0 | 280 | DTW |
| 19 | not exercised | 0 | 2 | 0 | 284 | DTW |
| 20 | not exercised | 0 | 1 | 0 | 275 | DTW |
| 21 | not exercised | 0 | 0 | 0 | 277 | DTW |
| 22 | not exercised | 0 | 1 | 0 | 281 | DTW |
| 23 | not exercised | 0 | 1 | 0 | 278 | DTW |
| 24 | not exercised | 0 | 2 | 0 | 301 | DTW |
| 25 | not exercised | 0 | 1 | 0 | 281 | DTW |

Run 13 took 573 s, about twice the others. Its requests to the site span only 23 s, so the extra time was before or after them. The cause was not examined.

### Commit, package and bundle

| Item | Value |
| --- | --- |
| Run commit | `0d781d9dccad93b2972195d54b60f42a31e80147` (holds #4522) |
| Package | `pagefeather-0.7.2.tgz`, packed from the run commit, SHA-256 `48a7776651f2dcb839c435fefb078b20189ac14ef1670b6282fb227dd094a616` |
| Bundle | a local bundle built from the run commit, not checked against the release pin |
| SHA-256 of the list of all bundle files | `3983be091ff8b8058564715cde9fbde68118231650f8c4496f0d021f6aa56b20` |
| SHA-256 of `a.manifest.json` | `d21e6672a1def8039e2041f1e20e69449a5fbda7094620724985ab0ec6e5c509` |

The trace came from `tests/live/request-trace.mjs`. It records only the requests of the command to the test site.

### Limits

- One run met an early answer after the first 200. It passed. One case does not show that the wait is long enough.
- No unmarked 404 or 500 came on the admin login or on the Store API path, so those waits were not exercised live.
- One account, one evening, one location, `workers.dev` with MySQL only. Not covered: SQLite, Workers for Platforms, a release download.

### Cleanup

Each site was removed, and its recorded Worker, KV namespace and bucket were read back as absent. The Hyperdrive configuration was deleted and read back as absent. The database server and its resource group were destroyed. The account lists after the run equal the lists from before, by id: Workers, Durable Object namespaces, KV, R2, Hyperdrive, queues, mTLS certificates and dispatch namespaces.
