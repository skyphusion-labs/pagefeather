## /_evict on a live Paid site, the fix and main (#3294)

| Id | Plan | Date (UTC) | Wrangler | Command | Result |
| --- | --- | --- | --- | --- | --- |
| #3294 fix, first head | Workers Paid, throwaway b-dosql site `er1219-paid`, workers.dev only | 2026-12-19 20:39 | 4.107.0 | deploy at `b8b3f88e`, WooCommerce 11.2.1 active (primed build), idle evict, then evict with 3 `/shop/` in flight | Every `/_evict` answered 200 or 409 (busy). Every `/shop/` answered 200. The first page after the idle evict: memLive 1, retiredMem 0. No isolate reset in the tail. |
| #3294 fix, drain head | the same site | 2026-12-19 20:55 | 4.107.0 | `CODE_ONLY=1` redeploy at `357f6a22`, the same steps, plus a `/shop/` 0.1 s after the busy evict | Every `/_evict` answered 200. The page during the drain answered 503 with `retry-after: 1` and `x-pf-evicting: 1`. Every other `/shop/` answered 200, memLive 1, retiredMem 0. No isolate reset in the tail. |
| #3294 control | the same site | 2026-12-19 21:00 | 4.107.0 | `CODE_ONLY=1` redeploy at main `4cadf94e`, the steps of the first head | Every `/_evict` answered 500 (error code 1101). 9 of 12 in-flight `/shop/` answered 500; the other 3 (the pages of try 1, b1-p1 to b1-p3) answered 200. The next page waited 44.9 s and answered 503 (the PHP lock shed at its 60 s stale bound). The page after it booted beside a retired memory: memLive 2, retiredMem 1 (74.5 MiB). |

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
- Free was not measured at the drain head. Two local builds for `er1219-free` stopped in the OPcache file trace (no answer within 180 s). The laptop load was 9.5 to 17 at the time. The Paid builds of the same sha traced cleanly. The data plane Terraform made for `er1219-free` was destroyed.
- Kind a (MySQL) has no `/_evict` route and was not run. Workers for Platforms was not run (the lead's ruling: the reset path is the same).
- Both sites were torn down by exact name with `deploy/destroy.sh`. The Workers, D1, KV, R2, Hyperdrive and Durable Object inventories of both accounts after the teardown matched those before, row for row.
