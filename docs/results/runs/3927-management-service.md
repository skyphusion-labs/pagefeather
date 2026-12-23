## Management service end-to-end run on local SQLite, Cloudflare and Bunny (#3927)

| Id | Plan | Date (UTC) | Wrangler | Command | Result |
| --- | --- | --- | --- | --- | --- |
| #3927 local | none | 2026-12-22 | n/a, CLI | `deno run -A tests/management/e2e.mjs --provider local --work DIR` | 39 passed, 0 failed, 3 not run (does not apply). |
| #3927 Cloudflare | not recorded | 2026-12-22 | n/a, CLI | `deno run -A tests/management/e2e.mjs --provider cloudflare --work DIR` | 40 passed, 0 failed, 2 not run (does not apply). |
| #3927 Bunny | not recorded | 2026-12-22 | n/a, CLI | `deno run -A tests/management/e2e.mjs --provider bunny --work DIR` | 41 passed, 0 failed, 1 not run (does not apply). |

The source of this record is the [run report on #3927](https://github.com/skyphusion-labs/pagefeather/issues/3927#issuecomment-7952550903), which holds the full output of each run.

### What ran

The run was started by hand at `3c60e43bd0cfb4bf4417d70f8cf798e744372075`, on the branch `issue-3943-move-store`. Versions: package 0.7.2, Deno 2.9.9.

The merged commit is not the commit of this run. In `management/`, the pull request changes after this run only two code comments in `management/install/cloudflare.mjs` and the text of `management/install.md`. The harness (`tests/management/e2e.mjs`, `tests/management/e2e-move.mjs`), the service bundle, `package.json` and `bin/` are equal to the commit of this run.

| | Local Deno + SQLite | Workers + D1 | Bunny Edge Scripting + Bunny Database |
| --- | --- | --- | --- |
| Passed | 39 | 40 | 41 |
| Failed | 0 | 0 | 0 |
| Not run (does not apply) | 3 | 2 | 1 |
| `--writes off`, whole command | 1 s | 65 s | 65 s |
| Seeded failures reported red | 2 of 2 | 2 of 2 | 2 of 2 |

The steps that did not run:

- Local: the read of the Worker settings, and the two refusals of an old store credential (the local service has none).
- Cloudflare: the two refusals of an old store credential (the Worker uses a D1 binding and holds no store credential).
- Bunny: the read of the Worker settings.

During a wait, the Bunny run got 3 replies that the service did not send. Neither hosted run got a reply of the version from before a change. Deno does not show if a read used a new connection.

Correction, 2026-12-22 (#4045). The measurements of this run do not change. The harness of this run gave its own reads, and the waits inside the commands, a client with HTTP/2 off and no idle connections. It did not count the connections. The installed command had a different reader: `fetch` with `connection: close`, which HTTP/2 does not obey. Measured on a local server on 2026-12-22: the header closed no connection with the `fetch` of Node 26.15.1 and of Deno 2.9.9, which speak HTTP/2 there. It did close each one with the `fetch` of Node 22.24.0 and 24.24.0, which speak HTTP/1.1. So this run did not test how the installed command read. Now the command and the harness use the same reader, which opens a new connection for each read.

A later run of the harness with the new reader, on 2026-12-22 at commit `ab857892e92131495550d5f4af0f0ba74a449780` (tree `9f362c1217bf9e1ab49a29d9b904da5c0dd12459`, a local state that is not on GitHub under this id), had 0 failed on the three hosts. It printed 531 reads on 531 connections on Cloudflare and 478 on 478 on Bunny. The local host had no such wait. The two numbers of each pair are not proof of new connections: the reader opens a connection for each call, so they must be equal. They show only which reader ran. The proof is the test `management/fresh-read_test.mjs`, in which the server counts the connections. [Record of that run](https://github.com/skyphusion-labs/pagefeather/issues/3927#issuecomment-7959311160).

A run at commit `11ec151b58f7464147351fadf9797af6d00e6b36` (tree `6a7f1cd52aca8e830241bf9d3be0b5ff444e22d1`), on 2026-12-22, passed on two hosts and failed on one:

| Host | Result |
| --- | --- |
| Local SQLite | 39 passed, 0 failed, 3 not run |
| Bunny | 41 passed, 0 failed, 1 not run |
| Workers with D1 | 38 passed, 2 failed, 2 not run; both failures came after the store move |

On Workers, after the quiet waits had ended as good, the passkey check after `passkey enable` got 403 and not 200, and the read of the completed change with the new token got 401 `unauthenticated` and not 200. Each unexpected reply was a refusal. The cause is not proven: [#4076](https://github.com/skyphusion-labs/pagefeather/issues/4076). So Workers did not pass at this commit. [Record of this run](https://github.com/skyphusion-labs/pagefeather/issues/3927#issuecomment-7961312686).

A probe on Workers with D1, on 2026-12-22, read the service after three moves of the store, each read on a new connection. The reads of a move started when `move-store` had ended, which was 61.7 to 67.1 s after the publish in the three moves, and went on for 10 minutes. In total 10960 replies came from the new settings and none from old settings. A copy that still names the old store, made on purpose, answered 401 and 403 when it had read its store before the move, and 503 when it had not. Its limits: it read nothing in the first 61 s after a publish, which is the time when an old copy is most likely to answer (one was seen up to 14.1 s after a command had ended, see [install.md](../../../management/install.md)); the probe did not bring the failure back, it did not do a cancelled move first as the end-to-end run does, and all reads came from one place. So it is not proven that an old copy sent the two replies of the failed run. [The probe result](https://github.com/skyphusion-labs/pagefeather/issues/4076#issuecomment-7963062416).

### The final runs

These runs used commit `468b28b28df805f1b3d9e9d6e55f6ea35fac6157` on `main`, on 2026-12-22 and 2026-12-23. The commands are the commands of the first table. On Workers the test ran two times, one after the other.

| Host | Passed | Failed | Not run (does not apply) |
| --- | --- | --- | --- |
| Local Deno + SQLite | 39 | 0 | 3 |
| Workers + D1, run 1 | 40 | 0 | 2 |
| Workers + D1, run 2 | 40 | 0 | 2 |
| Bunny Edge Scripting + Bunny Database | 41 | 0 | 1 |

In each run the two seeded failures were reported red. During a wait, Workers run 2 and the Bunny run each got 2 replies that the service did not send; the waits then ended as good. [Record of the final runs](https://github.com/skyphusion-labs/pagefeather/issues/3927#issuecomment-7973826994).

This commit has the fix of [pull request 4112](https://github.com/skyphusion-labs/pagefeather/pull/4112): a copy of the service that keeps an old store check after a move now answers 503. That fault was shown by a test. It is not proven that it caused the failed run at `11ec151b`, and that failure did not come back.

The race, passkey and move tests of the two hosted stores ran at the same commit: see [the race test](../../engineering/management-race.md#which-hosted-driver-can-write).

### Commands

The harness runs the shipped `manage` commands:

```text
install (also --accept-host-name, --writes)
tenant add, principal add, site add, enroll, policy, grant add
rotate (--print-secret, --token-id), revoke
passkey link, passkey accept, passkey revoke, passkey enable (also --created)
suspend, status (also --audit-count, --audit-full)
move-store (also --cancel)
remove (also --delete-store)
```

The local run also gave `--port` and `--store`. The Bunny run also gave `tenant list`.

### Limits

- A challenge lives 300 seconds, and at most 5 are open for one operation.
- D1 and local have no store credential, so "the store refuses the old service credential" is shown on Bunny Database only, with the store still alive.
- A decision from before the move is refused after it. This shows that a replay is refused, not that the move is the reason: its operation is already completed or cancelled.
- The passkey is made by the harness in software. No physical authenticator was used.
- At the final commit there was one run on local and on Bunny, and two on Workers. A rare fault can stay hidden.
- No run did `upgrade`, and no run moved the state from one provider to another.

### Resources removed

All were removed. Each recorded Bunny id gave HTTP 404, with a control at 200. The Cloudflare test account had 0 Workers and 0 databases. The run token gave HTTP 401.
