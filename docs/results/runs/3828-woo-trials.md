## Disposable WooCommerce checkout trials on the built-in database (#3828)

Eleven new b-dosql stores, one for each case, at tree `e3ab15b4246c6cd82ec8b6244f8f6d071c518a23` (branch `woo-trial-3828`), on a Paid test account, 2026-12-24 from 17:34:23Z to 19:40:53Z. workers.dev only, synthetic payments, no real mail. The plan and its change request are [#4512](https://github.com/skyphusion-labs/pagefeather/issues/4512), and these figures are from its [result comment](https://github.com/skyphusion-labs/pagefeather/issues/4512#issuecomment-8044577966).

A window passes only if the correctness grade and the speed grade both pass. The speed target is 600,000 ms from the last checkout until the due work is done. The case `plain1` ran first as a gate on correctness. **The two reservation cases failed: each gave 2 orders and 2 payment events for one purchase** ([#4542](https://github.com/skyphusion-labs/pagefeather/issues/4542)).

Seven of these cases ran again on the 0.8.0 candidate on 2026-12-25: [#4704](4704-woo-trials-candidate.md).

Command: `python3 -IB research/woo-trial-3828/run_case.py` (on the trial branch; it runs the driver `tests/live/woo_checkout.py` and only adds a read of the queued email schedule) with the mode and client count below, `--verifier research/checkout-reconcile/reconcile.py --run`, `--config` (the per-case file with the store, sink and keys) and `--out` (the result file of the case). `plain1` also had `--email-diagnostics`.

| Id | Plan | Date (UTC) | Wrangler | Command | Result |
| --- | --- | --- | --- | --- | --- |
| plain1 | Workers Paid | 2026-12-24 | 4.107.0 | `--mode plain --clients 1` | correctness pass; speed fail, 603,249 ms. 1 order |
| cont10 | Workers Paid | 2026-12-24 | 4.107.0 | `--mode contention --clients 10` | 5 units in stock. correctness pass; speed fail, 1,261,923 ms. 5 accepted, 5 refused as out of stock |
| plain10 | Workers Paid | 2026-12-24 | 4.107.0 | `--mode plain --clients 10` | correctness pass; speed fail, 1,803,923 ms. 10 orders, 10 payments, 10 notifications |
| lost | Workers Paid | 2026-12-24 | 4.107.0 | `--mode lost --clients 1` | the answer of a completed checkout is lost. correctness pass; speed pass, 540,650 ms. The retry was refused; 1 order |
| claimed | Workers Paid | 2026-12-24 | 4.107.0 | `--mode claimed --clients 1` | correctness pass; speed not graded. One effect |
| killb | Workers Paid | 2026-12-24 | 4.107.0 | `--mode kill-before --clients 1` | correctness fail, expected; speed not graded. The effect is lost ([#367](https://github.com/skyphusion-labs/pagefeather/issues/367)) |
| killa | Workers Paid | 2026-12-24 | 4.107.0 | `--mode kill-after --clients 1` | correctness pass; speed not graded. One effect |
| resg | Workers Paid | 2026-12-24 | 4.107.0 | `--mode reserve-get --clients 1` | **correctness fail**; speed fail, 661,869 ms. 2 orders and 2 payment events for one purchase ([#4542](https://github.com/skyphusion-labs/pagefeather/issues/4542)) |
| resp | Workers Paid | 2026-12-24 | 4.107.0 | `--mode reserve-post --clients 1` | **correctness fail**; speed fail, 609,290 ms. 2 orders and 2 payment events for one purchase ([#4542](https://github.com/skyphusion-labs/pagefeather/issues/4542)) |
| plain50 | Workers Paid | 2026-12-24 | 4.107.0 | `--mode plain --clients 50` | correctness pass; speed fail, 6,662,017 ms. 50 orders, 50 payments, 50 notifications, stock 0. The slowest checkout took 46.7 s |
| plain100 | Workers Paid | 2026-12-24 | 4.107.0 | `--mode plain --clients 100` | **no result**: correctness incomplete, speed none. The driver stopped before any checkout. The cause is not known ([#4544](https://github.com/skyphusion-labs/pagefeather/issues/4544)) |

### The reservation cases

A reservation case records a reservation, makes the close of the request's undo frame fail after the last PHP statement, and retries once with the same cart. A second reservation was expected, because the retry reaches checkout again. A second order and a second payment event were not expected.

| Moment | Orders | Payment events | Stock (start 2) |
| --- | --- | --- | --- |
| First checkout answers HTTP 500, `x-write-loss: unknown` | 1, `processing` | 1 | 2 |
| One retry answers HTTP 200 | 2, both `processing` | 2 | 1 |
| End of the run | 2 | 2 | 1 |

Only the second order sent a notification.

### Limits

- One run for each case. Eleven stores ran in one window, and some ran at the same time, so a speed figure of an overlapped case is not an isolated measurement.
- The failure of the reservation cases was injected. The rate of real failures in this part of a request is not measured. A real object reset in that place was not run.
- A checkout with no outside call was not tested against that failure.
- The queued email schedule check measures nothing in `claimed`, `killa` and `killb`, which place no order.
- No order email was canceled or failed. This does not show which path the failure of [#4319](https://github.com/skyphusion-labs/pagefeather/issues/4319) took, so that issue stays open.
- Custom domain write with Workers Scripts Edit: not measured. Routes were not compared.
- A real payment gateway, real mail and MySQL were not used.

### Teardown

- 12 Workers (11 stores and the event sink) removed. The last comparison shows nothing left and no difference in the other Workers of the account.
- The client machine and its firewall were destroyed; both are absent on read-back.
- The transfer bucket was emptied and deleted; its read-back answered 404.
- All tokens of the run were revoked; their read-backs answered 404. The Workers, bucket and bucket item tokens were tried again and got 401.
- A search of the results for 48 keys, plain, base64 and inside gzip, found 0 hits. The local key folders were deleted.
