## Management API site add, live run of the client (#4324, #4332)

One client added sites through the served API, with a second person as approver. The local service ran the packed CLI against a real Cloudflare account. All three runs ended as expected.

| Id | Plan | Date (UTC) | Wrangler | Command | Result |
| --- | --- | --- | --- | --- | --- |
| Run A | Workers Free | 2026-12-24, 06:29:33 to 06:30:47 | n/a, API | `deno run -A tests/integration/site-add-client.mjs --live --account ID --read-token-file FILE --write-token-file FILE --package TGZ --name ms1224-a-c44d1e --dir DIR` | `completed`. The front page and the login page gave HTTP 200. |
| Run B | Workers Free | 2026-12-24, 06:31:05 to 06:31:51 | n/a, API | The same command with `--name ms1224-b-9d2bc9` and `--fault kill-after-upload` | The service, its supervisor and the CLI were killed after the script upload. The add was `unknown`. After `inspect`, `finish` and `settle`, both pages gave HTTP 200. |
| Run C | Workers Free | 2026-12-24, 06:32:32 to 06:32:33 | n/a, API | The same command with `--name ms1224-c-7323ee` and `--fault refuse-reserve` | Red, as expected: exit 1, "The add did not complete". The add was `partial` with the step `reservation`. |

The times are from the creation of the add to its last update. For run B the last update is the time of `unknown`. The [change request](https://github.com/skyphusion-labs/pagefeather/issues/4387) holds the commands and [each step line of the client](https://github.com/skyphusion-labs/pagefeather/issues/4387#issuecomment-8023646397). A person started the runs.

### Commits, package and versions

| Item | Value |
| --- | --- |
| Service code and package | main `91045e34e3d656f2707f1a14f60179a0f72a67b3` |
| Client files | `6d7c01caf9e1873a6bb7d86402b5ddc40898540a`, on top of that main. The service code under `management`, `deploy` and `bin` was equal to main, apart from one test file and one README. |
| Package | `pagefeather-0.7.2.tgz`, a test package built from main, SHA-256 `ae74870ca446a36151ca8594a1dfc502911264a83e6b9088a327c39a46dbc2ff` |
| Bundle pin | Release `v0.7.2`, commit `0322432935947736fa641fe888d69d9107776026` |
| Pin, `sha256` | `ad37422e46b7e5b76a3a2d3ab836fba6b774195f5843a46adb7961c6268d35ef` |
| Pin, `sha256Wp` | `688e80849d1b74d5c0a0e0b8e37aef4368d9840e549f6655e5f6830fa57f0f36` |
| Pin, `sha256Wasmer` | `2f272c5450b4e63f1e7fa38a62474f0d37f1a0218ab4ecf63bdfe828baeec16e` |
| Versions | Deno 2.9.9, Node 26.15.1, macOS 27.3 |

### Resources

| Run | Worker | Worker id | R2 bucket | Bucket created (UTC) |
| --- | --- | --- | --- | --- |
| A | `ms1224-a-c44d1e` | `07b87f86f577414991659ebbcc6d07cd` | `pf-sa-ms1224-a-c44d1e-media-e21f82f1db4497431aa4` | 2026-12-24T06:29:50.277Z |
| B | `ms1224-b-9d2bc9` | `ee58229d3a1a4b8a8f44e4b7e9ba134d` | `pf-sa-ms1224-b-9d2bc9-media-7401baef213ce5d62c91` | 2026-12-24T06:31:10.188Z |
| C | none | none | none | none |

The control bucket `ms1224-control-b16b84` was made at 2026-12-24T06:29:30.061Z. Each run also recorded the name of a probe Worker (`pf-plancheck-` and a nonce). No probe was there at cleanup.

### Cleanup and tokens

- After each of runs A and B, the cleanup deleted the recorded Worker and bucket and read each one back as gone. The control bucket stayed.
- For run C, the script, the Worker and the bucket of its name gave HTTP 404, no bucket had its prefix, and the control bucket gave 200.
- The control bucket was deleted last and read back as 404.
- The list of the whole account (Worker scripts, Workers, R2 buckets, KV namespaces, D1 databases) was 0 in each group before and after, and the two files were equal.
- Each run folder was removed.
- [The lead then revoked both tokens](https://github.com/skyphusion-labs/pagefeather/issues/4387#issuecomment-8023674315). Before the revoke, each token was accepted. After it, each gave HTTP 401. The control, another token of the account on the same path, gave 200.

### Exit list of #4324

"Red without the guard" means that GitHub CI ran a named mutant and the test failed, or it says "not shown". The mutant ids of the store, command and route lists are in [run 51503781272](https://github.com/skyphusion-labs/pagefeather/actions/runs/51503781272/job/159168767722), the CI of pull request 4397 at `36ad9f56`. GitHub removes old logs after some time.

| Exit item | Test or evidence | Red without the guard |
| --- | --- | --- |
| Threat model and rulings are posted | [TM-MS1224](https://github.com/skyphusion-labs/pagefeather/issues/4324#issuecomment-8006370448) and [the rulings of the lead](https://github.com/skyphusion-labs/pagefeather/issues/4324#issuecomment-8006415495) | Not a guard |
| Each bound pull request has an ernst review at its head | Approvals at the head: #4351 `4417335c`, #4367 `4773b0aa`, #4386 `7c70b4da`, #4396 `2ae78985`, #4397 `36ad9f56`. Pull request #4414 (the client and this record) holds its own reviews. | Not a guard |
| One run (W3, W6) | `management/store-contract.mjs`: two parallel submissions of one name give one site and one operation; two parallel claims give one winner | Partly. S104 (no other work on a pending site) and A14 (a lost claim starts nothing). **Not shown:** the guard that keeps one name; two tokens in parallel. |
| Approval (W2, W4, W5) | `store-contract.mjs` "an approval binds the digest, two persons and one use"; `management/add-routes_test.mjs`; `management/site-add_test.mjs` | Partly. Wrong digest: S106. Changed configuration: A12, A13. Two guards of the shared store, shown by tests of a normal write: another person (S15), expired approval (S03). **Not shown:** counter 0 with no approval; a used approval; a revoked token on each side. |
| Off and other hosts (W1, W18) | `add-routes_test.mjs` W18; `store-contract.mjs` "a host that does not list the command stores nothing" | A10, R149, R150, R151, S101, S102 |
| Profile and folder (W12, W13) | `site-add_test.mjs` W12, W13 | A05 to A09, A15, A34 to A36, A40 to A44, A47 to A49. **Not shown:** a test that reads the environment of a preflight child and finds no write token. |
| Site lock | `tests/package/site-add-made-test.mjs`, "a held site lock: exit 2, made [], no non-GET request, no secret file" | **Not shown** |
| Each write step (W10) | `tests/package/site-add-kill-test.mjs`, a kill at 11 points, each finished or named; `site-add-made-test.mjs` | Partly. Pull request #4351 added mutants in `tests/package/mutations-test.mjs` for the list of what can exist (probe, reservation, bucket); they are red in the same CI job. **Not shown:** a test that fails when a step has no kill case. The points are a list by hand. |
| No request owns the run (W14) | `add-routes_test.mjs`, `site-add_test.mjs` W14 | R168, A23, A27 |
| Restart (W7) | `site-add_test.mjs` W7; `store-contract.mjs` "at a start each running add becomes unknown" | A25, A26, A50, S114 |
| Outcome (W15) | `site-add_test.mjs`, 8 cells of the map | A16, A17, S109, S120 |
| No secret and no provider fact (W16, W17) | `site-add_test.mjs` W16, one canary in the text of the CLI, with a control; `add-routes_test.mjs`, no reply holds a path or an account | Partly. A18. **Not shown:** a canary for each of the provider token, site token, admin password, account id, subdomain, nonce, Worker id and paths, and a control without the projector. |
| Operator (W8, W21) | `management/site-add-operator_test.mjs`, the guide path included | Command mutants O01 to O47. A live process: O09. A Worker of another add: O19, O41 to O45. |
| Client | `management/site-add-client_test.mjs`, a client made from the served OpenAPI document, with a stand-in provider; runs A to C here | **Not shown** in CI: the test has no mutant. It passed in [run 51506072363](https://github.com/skyphusion-labs/pagefeather/actions/runs/51506072363) at `6d7c01ca`. The guards of its hooks were taken out by hand only. |
| Live | This record. Runs A, B and C, resources removed and read back | Run C is the seeded fault |
| Results record on main | This file | Not a guard |

### Limits

- macOS only. Linux and systemd are not covered.
- One account, on Workers Free. One run of each case. A rare fault can stay hidden.
- The package is a test package from main with the `v0.7.2` pin. The published 0.7.2 does not have the change of #4326.
- The client wraps `fetch` in the CLI to record the names and ids of what the CLI creates.
- The kill in run B came from a seeded fault in the CLI process, not from outside.
- `add remove` was not run live.
- No object cache.
- The test of parallel submissions of one name runs them in one process, on one SQLite handle.
- The canary test calls the service, not the HTTP routes.
- In run C, `partial` lists `reservation` although the request was refused and nothing was made. The CLI marks a step as "may exist" before it sends the request, so that a lost reply never reads as "nothing made".
- Known output defect: after a good `finish`, `settle` calls the resources of the add "not shown to be of this add" (#4419).
