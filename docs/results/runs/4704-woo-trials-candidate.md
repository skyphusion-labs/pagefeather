## Disposable WooCommerce checkout trials on the 0.8.0 candidate (#4704)

Seven cases of the [#3828 trials](3828-woo-trials.md), run again at commit `fad7a247dd8e3cee493143ffab34c0782463a793` (the built tree and the harness), on a Paid test account, 2026-12-25. The cases ran from 18:11:00Z to 18:53:09Z. workers.dev only, synthetic payments, no real mail. The built runtime is from `woo-trial` build run 51824446948, artifact sha256 `b4acb3aac5bab581905b256f8d290b908c8e2d0d76221f7c01422e2f3595ca49`. The change request is [#4704](https://github.com/skyphusion-labs/pagefeather/issues/4704), and these figures are from its [result comment](https://github.com/skyphusion-labs/pagefeather/issues/4704#issuecomment-8073966574) and from the [end note](https://github.com/skyphusion-labs/pagefeather/issues/4039#issuecomment-8073966282) of the test window. Setup started between 17:50Z and 17:52Z, before the booked start of 18:00Z.

The speed target is 600,000 ms from the last checkout until the due work is done. **The two reservation cases, `resg` and `resp`, failed: each gave 2 orders and 2 payment events for one purchase** ([#4542](https://github.com/skyphusion-labs/pagefeather/issues/4542), open). The failure is injected. The correctness grades of these seven cases are the same as at `e3ab15b4`. **WooCommerce on b-dosql stays experimental and unsupported.**

| Id | Plan | Date (UTC) | Wrangler | Command | Result |
| --- | --- | --- | --- | --- | --- |
| claimed | Workers Paid | 2026-12-25 | 4.107.0 | `--mode claimed --clients 1` | correctness pass; speed not graded. 1 effect |
| plain1 | Workers Paid | 2026-12-25 | 4.107.0 | `--mode plain --clients 1` | correctness pass; speed fail, 603,333 ms. 1 order, 1 payment, 1 notification |
| plain10 | Workers Paid | 2026-12-25 | 4.107.0 | `--mode plain --clients 10` | correctness pass; speed fail, 1,802,650 ms. 10 orders, 10 payments, 10 notifications |
| cont10 | Workers Paid | 2026-12-25 | 4.107.0 | `--mode contention --clients 10` | 5 units in stock. correctness pass; speed fail, 1,261,384 ms. 5 orders, 5 payments, 5 notifications |
| lost | Workers Paid | 2026-12-25 | 4.107.0 | `--mode lost --clients 1` | correctness pass; speed pass, 543,544 ms. The retry was refused; 1 order, 1 payment |
| resg | Workers Paid | 2026-12-25 | 4.107.0 | `--mode reserve-get --clients 1` | **correctness fail**; speed fail, 603,648 ms. 2 orders and 2 payment events for one purchase ([#4542](https://github.com/skyphusion-labs/pagefeather/issues/4542)) |
| resp | Workers Paid | 2026-12-25 | 4.107.0 | `--mode reserve-post --clients 1` | **correctness fail**; speed fail, 665,345 ms. 2 orders and 2 payment events for one purchase ([#4542](https://github.com/skyphusion-labs/pagefeather/issues/4542)) |

In `resg` and `resp` the first checkout answered HTTP 500 with the marker `unknown`, and one retry answered HTTP 200. Only the second order sent a notification.

### Limits

- One run for each case. The cases overlapped, so a speed figure is not an isolated measurement.
- The failure of the reservation cases was injected.
- `killb`, `killa`, `plain50` and `plain100` were not run.
- No order email was canceled or failed.
- A real payment gateway, real mail and MySQL were not used.

### Teardown

- The 8 Workers with the prefix `pfwoo1225-` were removed, with the bucket `pfwoo1225-box` (read-back 404), the client machine and its firewall. The comparison with the lists saved before the run shows nothing left and 0 differences.
- All tokens of the run are revoked.
- Before the result was posted, a search of the results for 29 keys found 0 hits. A second search for 37 values, plain, base64 and inside gzip, also found 0.
