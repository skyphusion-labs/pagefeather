## /_evict on a live Paid site, the fix and main (#3294)

| Id | Plan | Date (UTC) | Wrangler | Command | Result |
| --- | --- | --- | --- | --- | --- |
| #3294 fix, first head | Workers Paid, throwaway b-dosql site `er1219-paid`, workers.dev only | 2026-12-19 20:39 | 4.107.0 | deploy at `b8b3f88e`, WooCommerce 11.2.1 active (primed build), idle evict, then evict with 3 `/shop/` in flight | Every `/_evict` answered 200 or 409 (busy). Every `/shop/` answered 200. The first page after the idle evict: memLive 1, retiredMem 0. No isolate reset in the tail. |
| #3294 fix, drain head | the same site | 2026-12-19 20:55 | 4.107.0 | `CODE_ONLY=1` redeploy at `357f6a22`, the same steps, plus a `/shop/` 0.1 s after the busy evict | Every `/_evict` answered 200. The page during the drain answered 503 with `retry-after: 1` and `x-pf-evicting: 1`. Every other `/shop/` answered 200, memLive 1, retiredMem 0. No isolate reset in the tail. |
| #3294 control | the same site | 2026-12-19 21:00 | 4.107.0 | `CODE_ONLY=1` redeploy at main `4cadf94e`, the steps of the first head | Every `/_evict` answered 500 (error code 1101). 9 of 12 in-flight `/shop/` answered 500; the other 3 (the pages of try 1, b1-p1 to b1-p3) answered 200. The next page waited 44.9 s and answered 503 (the PHP lock shed at its 60 s stale bound). The page after it booted beside a retired memory: memLive 2, retiredMem 1 (74.5 MiB). |
| #3294 fix, Free | Workers Free, a non-conformance test account, throwaway b-dosql plain site (no WooCommerce, no media), workers.dev only | 2026-12-20 02:02 | 4.107.0 | local build and deploy at `a06abef0`, `VARIANT=b-dosql BENCH=0 THROWAWAY=1` (store default as shipped), 3 warm pages, 3 idle evicts each followed by 3 pages, 1 evict with 3 pages in flight | PASS on this site and these runs. Every `/_evict` answered 200. Every page answered 200, except the first page after each idle evict: 503 with `retry-after: 1` and `x-pf-evicting: 1`, then 200 on the retry. The 3 in-flight pages answered 200. All 34 ledger lines: memLive 1, retiredMem 0, one isolate. No isolate reset, no exceeded-memory line, no 500, no 1101 in the tail. See the section "Free, a06abef0". |

### The drain head, step by step (`357f6a22`, build `357f6a2292bb-e43d4cb15-wooprimed`)

- Idle `POST /_evict`: 200, `pending 0`, `running 0`. The tail logged `evict-abort` with `why: idle` after 250 ms. The next three `/shop/`: 200, `x-boot: 0` (the runtime was kept), memLive 1, retiredMem 0.
- `POST /_evict` 0.4 s after 3 `/shop/` went in: 200, `pending 2`, `running 1`. A `/shop/` 0.1 s later: 503, `x-pf-evicting: 1`, `retry-after: 1`, and the tail logged `evict-refused` (`at: arrive`). The 3 in-flight pages answered 200 in 0.69 to 1.38 s. The abort came after them, with `pending 0` and `running 0` read at the abort.
- The evict after that: 200. The next two `/shop/`: 200, memLive 1, retiredMem 0.
- Tail for 20:55:50 to 20:56:45: 36 `ok` outcomes. The only 3 exceptions are the aborts themselves (`evict for a new build (issue #35)`). No `isolate-reset` line, no exceeded-memory line.

### The control at main (`4cadf94e`)

- Idle `POST /_evict`: 500, `error code: 1101` (the abort ran in the same turn as the answer). The next page booted (`x-boot: 1`) with memLive 1, retiredMem 0. In this run the retired memory had already been released before that page.
- Each of 4 busy evicts: 500. The 3 pages in flight with try 1 (b1-p1 to b1-p3) answered 200. The 9 pages in flight with tries 2 to 4 all answered 500.
- The next page: 503 after 44.9 s. The tail logged a `php-lock` shed `at: stale`, `why: stuck`, `headMs: 60000`, `depth: 9`.
- The page after it: 200 after 45.7 s, `x-boot: 1`, memLive 2, retiredMem 1 (74.5 MiB). This is the stacking of #3294.
- Tail for 21:00:00 to 21:02:40: 32 `ok`, 13 `aborted`, 14 `exception`, 1 `canceled`. No `isolate-reset` line and no exceeded-memory line.

### Limits

- This is one run per head on one Paid site, in one region. It is not a rate.
- The memory-limit reset itself did not reproduce at main on Paid in this run. The stacking that causes it did (memLive 2, 74.5 MiB retired). A /shop/ page used about 98 MiB of WebAssembly memory here. The reset needs the second boot to push the isolate past 128 MiB, and this run did not reach that.
- The live run is of the drain head `357f6a22`. Two changes came after it, from review (REVIEW-3312-ERNST F6, F7), and were not run live: the drain flag also expires by the clock (15 s after the start) when its continuation is lost, and no cron leg starts during a drain. Both are measured by unit tests only (`runtime/tests/evict.test.mjs`, `runtime/tests/entrypoints.test.mjs`).
- The drain's 10 s bound did not fire live: every live run ended within it. The bound was measured on local workerd only (`runtime/tests/evict-stack-e2e.sh`, arm 3: an abort at 10.0 s under a 14 s run).
- Free was not measured at the drain head in this run (Free was measured later at `a06abef0`: see the section "Free, a06abef0" below). Two local builds for `er1219-free` stopped in the OPcache file trace (no answer within 180 s). The laptop load was 9.5 to 17 at the time. The Paid builds of the same sha traced cleanly. The data plane Terraform made for `er1219-free` was destroyed.
- Kind a (MySQL) has no `/_evict` route and was not run. Workers for Platforms was not run (the lead's ruling: the reset path is the same).
- Both sites were torn down by exact name with `deploy/destroy.sh`. The Workers, D1, KV, R2, Hyperdrive and Durable Object inventories of both accounts after the teardown matched those before, row for row.

### Free, a06abef0

Run 2026-12-20 02:02 to 02:04 UTC (21:02 to 21:04 on 2026-12-19, US Eastern) on a Workers Free account. The account is a non-conformance test account (no account id here). One throwaway site, `er1219f2-free`, `VARIANT=b-dosql BENCH=0 THROWAWAY=1`, no `MEDIA`, no `WOO_ACTIVE` (a plain WordPress site), `PACK_STORE` unset (the deploy chose on: the plan is Workers Free). Code: main at merge `a06abef04a4bb7cbd501bd1bc3691d5ae1cc9501` (#3312), build id `a06abef04a4b-e43d4cb15`, read back from the live `/_build` before the first step. Wrangler 4.107.0 (the `deploy/tools` pin, also used for the tail).

**Build source.** A LOCAL build on the laptop by `deploy/deploy.sh`. The `opcache-build` CI run for this sha (run 50557347209) passed, but it has no artifact that `deploy.sh` can use (the artifact list of the run was empty), so a local build was the only way. The build waited for the laptop load to fall under 12 (it was 7.5 at the start of the build, 32 to 69 during it) and finished: OPcache `740 files`, 36 packs, `Total Upload 14918.12 KiB`.

**Method.** `wrangler tail er1219f2-free --format json` ran from before the first probe request to after the last. `probe.py` (scratch, not committed) sent every request with the spike token, `x-mem-ledger: 1` and its own `x-perf-id`. The store default was kept and `/_evict` was sent WITHOUT `x-pf-evict-drop` (the product call, which keeps the runtime). A page is `GET /?nocache=<random>` (PHP, not the page cache). A 503 with `x-pf-evicting` was retried after its `retry-after` (1 s). memLive and retiredMem are the memory ledger of each page (`x-mem-ledger: 1`, the `perf` line of the tail, key `mem.runtimes`). `/_heap` was not used: it answers 404 on a site without `HEAP_PROBE=on`, and this deploy did not set it.

| Step | Request | Code | Time (s) | Notes |
| --- | --- | --- | --- | --- |
| Warm | 3 pages | 200, 200, 200 | 0.61, 0.39, 0.42 | `x-boot: 0`, wasm 73 MiB, memLive 1, retiredMem 0 |
| Idle evict 1 | `POST /_evict` | 200 | 0.11 | |
| | page 1 | 503 (`x-pf-evicting: 1`, `retry-after: 1`), retry 200 | 0.11, 0.65 | retry after 1 s |
| | pages 2, 3 | 200, 200 | 0.38, 0.40 | `x-boot: 0`; memLive 1, retiredMem 0 on all 3 |
| In-flight evict | 3 pages in flight, `POST /_evict` 0.4 s later | evict 200; pages 200, 200, 200 | evict 0.68; pages 1.09, 1.09, 1.10 | no page was refused |
| | 2 pages after a 3 s wait | 200, 200 | 0.44, 0.55 | memLive 1, retiredMem 0 |
| Idle evict 2 | `POST /_evict` | 200 | 0.09 | |
| | page 1 | 503 (`x-pf-evicting: 1`), retry 200 | 0.09, 0.60 | |
| | pages 2, 3 | 200, 200 | 0.56, 0.51 | memLive 1, retiredMem 0 on all 3 |
| Idle evict 3 | `POST /_evict` | 200 | 0.09 | |
| | page 1 | 503 (`x-pf-evicting: 1`), retry 200 | 0.09, 0.40 | |
| | pages 2, 3 | 200, 200 | 0.34, 0.39 | memLive 1, retiredMem 0 on all 3 |

**Tail.** 58 events, all `outcome: ok`. Each request logs twice (the Worker and the object), so they are 28 requests and 2 alarm events: 17 pages of 200, 3 of 503, 4 evicts of 200, and 2 `/_build` and 2 `/_heap` (404) from my own checks before the probe. The only 4 exceptions are the 4 aborts themselves (`evict for a new build (issue #35)`). Counts over the raw tail text: `isolate-reset` 0, `exceeded` 0, `memory limit` 0, `was reset` 0, `frame-stranded` 0, `frame-rollback` 0, `1101` 0. The 34 ledger lines (17 start, 17 end, one pair per page answered 200) all come from one isolate (`srmze9`) and all read `rt` 1, memLive 1, retiredMem 0, wasm 72.9 MiB.

**Result for this site: PASS.** No 500, no 1101, no reset, retiredMem 0 after every step. A page sent in the drain window (the first page after an idle evict, sent at once) was refused with 503 `x-pf-evicting` and passed on its first retry, 1 s later, all 3 times.

**Teardown.** `deploy/destroy.sh` for `er1219f2-free` exited 0. The Worker read back 10007 (does not exist) and the site answered 404. The Workers, R2, KV and D1 lists of the account after the teardown matched the lists before (all four empty), and the Terraform workspace was removed.

**Limits.**
- One site, one region (the object ran in colo DTW), one run, 3 idle evicts and 1 in-flight evict. The Free reset is intermittent, so a PASS on 4 evicts is not a rate and does not show that it cannot happen.
- A plain site, not WooCommerce. The page used 73 MiB of WebAssembly memory; the WooCommerce `/shop/` of the earlier Free runs booted beside a retired runtime of 82.8 to 91.1 MiB when it reset. This run did not load that page, so it does not show that the reset is gone for a store on Free. The earlier Free resets (`3212-pack-store-memory-free.md`) were of the dropping evict plus a WooCommerce page.
- The dropping evict (`x-pf-evict-drop: 1`, the old behavior) was not run, so the retired-runtime case was not exercised here. The kept runtime was the only state measured (`x-boot: 0` on every page after an evict).
- The in-flight evict met pages that took about 1.1 s. The drain's 10 s bound and the 15 s clock expiry did not fire. The busy answer (`pending 2`, `running 1`) of the Paid run was not read here (the response body of `/_evict` was not saved), and no page was sent in the drain window of the in-flight evict.
- 2 of the 3 in-flight pages (`c1.inflight1`, `c1.inflight3`) are not matched by request id to a ledger line (the id of concurrent requests; cause not checked). The 34 ledger lines in the tail as a whole all read memLive 1, retiredMem 0.
- The ledger and the tail were the instruments. The tail could have shown a reset (the earlier Free runs logged it with the same patterns), but this run did not run a positive control against this site.
- Free plan limits on requests, CPU time and Durable Object rows were not measured. Kind a (MySQL) has no `/_evict` route and Workers for Platforms was not run.
