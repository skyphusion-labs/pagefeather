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

"Red without the guard" means that GitHub CI ran a named mutant and the test failed. The CI runs that are cited:

- [run 51503781272](https://github.com/skyphusion-labs/pagefeather/actions/runs/51503781272/job/159168767722), pull request 4397 at `36ad9f56`: the mutant ids of the store, command and route lists.
- [run 51530886360](https://github.com/skyphusion-labs/pagefeather/actions/runs/51530886360/job/159256695577), pull request 4426 at `c6e0933f`: A54 to A61 and the two mutants of pagefeather#4421 in `tests/package/mutations-test.mjs`.
- A62, A63 and K01 to K10: The CI run is named in https://github.com/skyphusion-labs/pagefeather/issues/4421#issuecomment-8026933414

GitHub removes old logs after some time.

| Exit item | Test or evidence | Red without the guard |
| --- | --- | --- |
| Threat model and rulings are posted | [TM-MS1224](https://github.com/skyphusion-labs/pagefeather/issues/4324#issuecomment-8006370448) and [the rulings of the lead](https://github.com/skyphusion-labs/pagefeather/issues/4324#issuecomment-8006415495) | Not a guard |
| Each bound pull request has an ernst review at its head | Approvals at the head: #4351 `4417335c`, #4367 `4773b0aa`, #4386 `7c70b4da`, #4396 `2ae78985`, #4397 `36ad9f56`. Pull requests #4414 (the client and this record) and #4426 (the later tests) hold their own reviews. | Not a guard |
| One run (W3, W6) | `management/store-contract.mjs`: two parallel submissions of one name give one site and one operation; two parallel claims give one winner. `management/site-add_test.mjs` W3: parallel submissions from two tokens of one person, and from two persons, give one start | S104 (no other work on a pending site), A14 (a lost claim starts nothing), A58 (one name; red on the reply: the table key still keeps one row) |
| Approval (W2, W4, W5) | `store-contract.mjs` "an approval binds the digest, two persons and one use"; `management/add-routes_test.mjs`; `management/site-add_test.mjs`, with a count of starts of 0 for no approval, a used approval and a revoked token on each side | Wrong digest: S106. Changed configuration: A12, A13. Another person: S15. Expired approval: S03. No approval: A54, A62. Used approval: A55, A63. Revoked token of the requester: A56; of the approver: A57. The claim holds "the approval exists" and "it is not used" two times, in its condition and in the write that uses it. With the condition removed, the CLI does not start: A62 and A63 are red on the reply. The copy in the write has no mutant of its own. A54 and A55 remove both. |
| Off and other hosts (W1, W18) | `add-routes_test.mjs` W18; `store-contract.mjs` "a host that does not list the command stores nothing" | A10, R149, R150, R151, S101, S102 |
| Profile and folder (W12, W13) | `site-add_test.mjs` W12, W13, and the variables of a real preflight child | A05 to A09, A15, A34 to A36, A40 to A44, A47 to A49, A59 |
| Site lock | `tests/package/site-add-made-test.mjs`, "a held site lock: exit 2, made [], no non-GET request, no secret file" | `site add runs under a held site lock` |
| Each write step (W10) | `tests/package/site-add-kill-test.mjs`, a kill at 11 points, each finished or named, and a test that fails for a write request or a step with no kill case; `site-add-made-test.mjs`. The steps `database` and `kv` have no kill case: the words of `site add` from the service never send them (`--db sqlite`, object cache off), and the test checks that the CLI does not list them | `the CLI has a step with no kill case`; the mutants of pull request #4351 for the list of what can exist. The CI mutant shows the step half only. The half "a write request with no kill case" was shown red by hand: one point was taken out of the list of the test |
| No request owns the run (W14) | `add-routes_test.mjs`, `site-add_test.mjs` W14 | R168, A23, A27 |
| Restart (W7) | `site-add_test.mjs` W7; `store-contract.mjs` "at a start each running add becomes unknown" | A25, A26, A50, S114 |
| Outcome (W15) | `site-add_test.mjs`, 8 cells of the map | A16, A17, S109, S120 |
| No secret and no provider fact (W16, W17) | `site-add_test.mjs` W16, one canary for each of the provider token, site token, admin password, account id, subdomain, nonce, Worker id and paths, with a control before the projector; `add-routes_test.mjs`, no reply holds a path or an account | A18, A60, A61 |
| Operator (W8, W21) | `management/site-add-operator_test.mjs`, the guide path included | Command mutants O01 to O47. A live process: O09. A Worker of another add: O19, O41 to O45. |
| Client | `management/site-add-client_test.mjs`, a client made from the served OpenAPI document, with a stand-in provider; runs A to C here | K01 to K10. The client also passed in [run 51506072363](https://github.com/skyphusion-labs/pagefeather/actions/runs/51506072363) at `6d7c01ca`. |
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
