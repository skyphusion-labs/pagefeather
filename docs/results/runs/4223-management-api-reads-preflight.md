## Management API reads and preflight, live upgrade and operator suite (#4223)

| Id | Plan | Date (UTC) | Wrangler | Command | Result |
| --- | --- | --- | --- | --- | --- |
| #3866 local | local | 2026-12-23 | n/a, CLI | `deno run -A tests/management/e2e.mjs --provider local --work DIR` | 45 passed, 0 failed, 3 not run (does not apply). |
| #3866 Cloudflare | Workers Free | 2026-12-23 | n/a, CLI | `deno run -A tests/management/e2e.mjs --provider cloudflare --work DIR` | 46 passed, 0 failed, 2 not run (does not apply). |
| #3866 Bunny | not recorded | 2026-12-23 | n/a, CLI | `deno run -A tests/management/e2e.mjs --provider bunny --work DIR` | 47 passed, 0 failed, 1 not run (does not apply). |
| #3867 D1, run 1 | Workers Free | 2026-12-23 | n/a, API | `node management/race/cli.mjs run d1 --test operator --record FILE --result FILE` | **Fail.** The create of the database got HTTP 500 from the provider. No case ran on D1. The local check of the same command had run the cases on local SQLite before the create. |
| #3867 D1, run 2 | Workers Free | 2026-12-23 | n/a, API | The same command, with new files | Pass, 20 of 20 cases. |
| #3867 Bunny | not recorded | 2026-12-23 | n/a, API | `node management/race/cli.mjs run bunny --test operator --record FILE --result FILE` | Pass, 20 of 20 cases. |
| #3234 client | Workers Free | 2026-12-23 | n/a, CLI | `deno run -A tests/integration/preflight-client.mjs --live --account ID --token-file FILE --name NAME` | Pass, each of the 5 steps. |
| #3234 client, control | Workers Free | 2026-12-23 | n/a, CLI | The same command, after the token was revoked | Red, as expected: `authentication-rejected`. |

The [change request](https://github.com/skyphusion-labs/pagefeather/issues/4224) holds the report of each run. A person started each run. Versions: package 0.7.2, Deno 2.9.9.

| Runs | Commit |
| --- | --- |
| Live upgrade, three hosts | `dc38415aa018e216493edff8128e70f7e74e1cc3` |
| Operator suite | `ba8721c7611c5ae873b4dcb7b3ad6376d0a42300` |
| Client, and its control | `869087ec8c525987f2355b058f4644532b5ae1d5` |

### Live upgrade

The harness made an npm package from its commit, installed it with an empty home folder and an empty npm cache, and installed the service with it. On local, the installed command ran (the stopped move calls the code without it). On Workers and Bunny, the harness called the command module of the installed package in its own process. It then upgraded the service to a second package with other bundle digests. On each of the three hosts:

- the served code changed;
- the secrets, the store id, the host name and the history were the same;
- the passkey from before the upgrade confirmed a change;
- a repeated upgrade changed nothing;
- the three seeded failures were reported red. One of them is an upgrade that rotates a secret. On Bunny this is `upgrade --rotate-store-credential`. On local and Workers, it is an `upgrade` and then a rotation of a bearer token.

`manage upgrade` ran against live providers for the first time in these runs.

| | Local Deno + SQLite | Workers + D1 | Bunny Edge Scripting + Bunny Database |
| --- | --- | --- | --- |
| `--writes off`, whole command | 1 s | 76 s | 69 s |
| Replies that the service did not send, during a wait | none | 41 | 2 |
| Replies of the version from before a change, during a wait | none | 0 | 0 |

The local run has no such wait, so it prints no numbers for the last two rows.

### Operator suite

The same test file ran the operator commands on local SQLite, D1 and Bunny Database. The seeded failure (a store that loses a grant) was red in each run that got to the cases. The last case is about a removal that the store lost. The harness makes that loss on Bunny only; on D1 and local, the case runs removals that the store keeps.

D1, run 1: the suite reported a possible leftover, not confirmed, because the provider gave no id. The list of databases did not hold that name in four reads in 37 seconds. In run 2 the same list showed a new database within 4 seconds of its create, and did not hold the name of run 1. The list was empty at the end. This is not a read by id.

### Second host names

- **Bunny:** the service answered on the default name of the Edge Script with 421 `wrong_origin`. So the name was real, and the service refused it.
- **Workers:** the version URL gave the 404 of the provider. To show that the harness builds the right name, a throwaway Worker was made in the same account on the same day. With version URLs on, the built name got the reply of that Worker, and a name with a wrong version id got 404. With version URLs off, the built name got 404.

### Client

The client reads the OpenAPI document that the service serves and builds its calls from it. The service ran on local Deno with the packed CLI. The token had the permission Workers Scripts Read only, and D1 refused it.

| Step | Result |
| --- | --- |
| Capabilities | The test change, the preflight of `site add` and the site list are available. The site status is unavailable, with the reason `site_grant_needed` |
| Site list | The one site of the tenant |
| Preflight of a new site | `ready`. The check `workers-subdomain` is `verified` |
| Operation | The test change was submitted, and its record was read as `queued` |
| Token of a second tenant | 403 `forbidden` |

### Limits

- The preflight checks one thing: that the token can read the `workers.dev` name of the account. `ready` does not say that `site add` will pass.
- The preflight needs a host that can start a Node process. Workers and Bunny Edge Scripting cannot, and say that it is unavailable.
- The API changes no site and no provider. The only change it takes is the harmless test change.
- The service bundle changed after the live upgrade runs, when pull requests 4241 and 4257 merged. The harness ran again at `869087ec` on local Deno only: 45 passed, 0 failed, 3 not run (does not apply). It did not run again on Workers or Bunny.
- One passing run on each host. A rare fault can stay hidden.
- A D1 run of the operator suite read 21,857 rows written today before it created anything, so the reading was not 0.
- The rows that a live upgrade writes to D1 are not known. The reading of the provider for one day went up and down between 20,278 and 39,730 (#4293).
- The passkey is made by the harness in software. No physical authenticator was used.
- No run moved the state from one provider to another.

### Resources removed

Cloudflare: the 2 Workers and 4 databases gave HTTP 404, with a control at 200. The databases were read by id. The account had 0 Workers and 0 databases at the end. Each token of a run was revoked and then gave HTTP 401. Bunny: the Edge Script, the pull zone and 4 databases gave HTTP 404 by id, with a control at 200.
