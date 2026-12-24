## Eight-product trials on current main plus the reader branch, 23 December 2026 (#3819)

This run repeats the [22 December replay](3819-writer-replay.md) with the runtime and engine that main had on 23 December. No write failed. This does not explain the four writes that failed in the first run.

| Id | Plan | Date (UTC) | Wrangler | Command | Result |
| --- | --- | --- | --- | --- | --- |
| #3819 main, Standalone 1 | Workers Paid, b-dosql | 2026-12-23 | 4.107.0 | `load.py` with woo 100 45 twice, wide 100 120 | 7199 of 7199 validated, 738 writes passed |
| #3819 main, WfP 1 | Workers Paid, b-dosql | 2026-12-23 | 4.107.0 | `load.py` with woo 100 45 twice, wide 100 120 | 8718 of 8774 validated, 1134 writes passed |
| #3819 main, Standalone 2 | Workers Paid, b-dosql | 2026-12-23 | 4.107.0 | `load.py` with wide 100 120 twice | 8124 of 8124 validated, 853 writes passed |
| #3819 main, WfP 2 | Workers Paid, b-dosql | 2026-12-23 | 4.107.0 | `load.py` with wide 100 120 twice | 10455 of 10486 validated, 1372 writes passed |

### What ran

- The 16 reader objects are not on main. They are in draft [#3797](https://github.com/skyphusion-labs/pagefeather/pull/3797). So this run used main at `82fdfdb2` merged with `c87b461b`. The exact tree is [`bcf786cb`](https://github.com/skyphusion-labs/pagefeather/tree/bcf786cb13e408446752002abf395c73aff4f295/research/replica) on the branch `research/3819-main-readers-trial`. That branch is for this test only.
- Main now gives each object its own PHP engine state (#3900). In the merge, the reader methods use that state. Main's open-file guard did not change. The recovery code has one change from the reader branch: `runtime/undo-log.mjs` leaves the reader table `_wp_replica_dirty` out of the undo triggers.
- The engine was `engine-lean-b640f58b`, the default on main. It has the fix for both leaks.
- The method, the store, the settings and the client were the same as in the 22 December replay, with these differences. The two paths ran at the same time, each with its own Worker, store and client. The client reset the products before every window. A failed write would also have recorded its request frame, object status and write-loss header.
- Each path had its own store. Anonymous requests and a direct request for the private site archive returned 404 before seeding. Priming sent 96 reads and saw all 16 readers.
- The standalone version was `75f49f8e-e8d5-4bdd-af6d-2750dd703aba`. The Workers for Platforms (WfP) dispatcher was `2a1c0e1a-4e1b-4028-a8dd-2edd73f27e66` and its user Worker was `4393e5c8-2d6a-4e07-8154-af94d57837bd`.

### Results

| Path | Series UTC | Window | Seconds | Valid / admitted | Valid writes / attempted | Peak CPU % | Drain s | Full history |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| Standalone | 16:56:19 | 1 | 45 | 1424 / 1424 | 146 / 146 | 13.5 | 2.17 | Pass |
| Standalone | 16:56:19 | 2 | 45 | 1700 / 1700 | 172 / 172 | 10.6 | 4.29 | Pass |
| Standalone | 16:56:19 | 3 | 120 | 4075 / 4075 | 420 / 420 | 11.8 | 6.64 | Pass |
| WfP | 16:56:24 | 1 | 45 | 1725 / 1725 | 253 / 253 | 11.7 | 3.98 | Pass |
| WfP | 16:56:24 | 2 | 45 | 2097 / 2097 | 258 / 258 | 13.9 | 2.89 | Pass |
| WfP | 16:56:24 | 3 | 120 | 4896 / 4952 | 623 / 623 | 38.7 | 4.77 | Fail |
| Standalone | 17:02:24 | 1 | 120 | 3848 / 3848 | 414 / 414 | 12.4 | 3 | Pass |
| Standalone | 17:02:24 | 2 | 120 | 4276 / 4276 | 439 / 439 | 12.8 | 3.97 | Pass |
| WfP | 17:02:42 | 1 | 120 | 5169 / 5169 | 703 / 703 | 10.8 | 3.22 | Pass |
| WfP | 17:02:42 | 2 | 120 | 5286 / 5317 | 669 / 669 | 13.1 | 6.14 | Fail |

- All 34,583 requests returned HTTP 200. All 4,097 writes passed. Each of the six wide windows sent the four inputs that failed in the first run, once each.
- All five standalone windows passed the full history check. Three of the five WfP windows passed.
- Two WfP windows failed the check because 87 reads had no reader evidence ([#3989](https://github.com/skyphusion-labs/pagefeather/issues/3989)). The gateway now records why. For 86 reads, the call to the reader failed with the platform's "overloaded" error and the primary answered. For one read, the reader refused and the primary answered. These reads passed the client's product check. The client kept no version for them, so this run does not show that they were current.
- As an extra check, I ran the history checker on those two windows without the 87 reads. The remaining events passed. This is not a full pass.
- The Worker logs for the run had no memory reset, no open-file replacement and no write-loss record. A search for the reader fallback found its records, so the log search worked.

### Limits

- A clean run does not show what caused the first four failures. Their logs no longer exist.
- The writes were slower than on 22 December. Standalone wide windows had 414 to 439 writes in 120 seconds, against 773 to 840. WfP had 623 to 703, against 810 to 859. We did not find the cause. Fewer writes also make this a smaller test of the writer than the first replay.
- No runtime reached the open-file guard in this run, so it did not test the guard.
- This run does not test main without the readers, and it does not qualify the readers.

### Evidence and cleanup

The raw client results are in `docs/results-raw/3819-main-trials/`. Request IDs and edge trace IDs are removed. Run `python3 research/replica/check_history.py RESULT.json` from the tree above on an unpacked file. It stops at the first window that fails.

The clients, firewalls, Workers, dispatch namespace, KV namespace, bucket and both Durable Object namespaces are deleted, and a read of each found nothing. The run token is revoked.
