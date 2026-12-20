## ls1220: live CLI smoke matrix of pagefeather 0.7.1 (#3469)

| Id | Plan | Date (UTC) | Wrangler | Command | Result |
| --- | --- | --- | --- | --- | --- |
| #3469 ls1220 CLI matrix, 0.7.1 | eight lanes: Cloudflare Free, Paid and Workers for Platforms reads, Azion, Bunny, Wasmer, FastEdge (not run), auth and refusals | 2026-12-19 to 2026-12-20 | n/a (published CLI) | `npx -y pagefeather` 0.7.1 through `tests/live/cli_matrix.py` | 221 rows: 192 ran, 141 pass, 51 fail, 29 not run. See the tables below. |

This file records the live smoke matrix of the published `pagefeather` CLI, version 0.7.1, run in sprint ls1220 (epic #3458). It is a record of what was measured. The 0.7.1 failures below are recorded as measured, not as fixed.

### What was run

- **Artifact.** The published npm package `pagefeather`, version 0.7.1 (run through `npx -y` with the version pinned). Tarball sha256 `0140f727b340a12a1d75c04660b4a563a145e73a5d8bd47445fab7b253289678`. Tag `v0.7.1` is commit `bc3a6543`. The driver checked the tarball hash before the first case; the rows of every lane except Free and FastEdge carry it in their `tarball` field. The rows of the Free lane and the FastEdge lane have no `tarball` field (the `version` field reads 0.7.1 on every row).
- **Driver.** `tests/live/cli_matrix.py` (see `tests/live/README.md`). One row is one run of one command. The driver used at each lane was the driver of `main` at that time; the rows do not record a driver commit. The driver grammar and refusals were changed during the sprint (see the driver issues below), so a lane that ran early used an earlier driver.
- **When.** The sprint ran 2026-12-19 to 2026-12-20. The rows carry the stamps 2026-12-20 11:39 UTC (first, Free) to 2026-12-20 18:19 UTC (last, Wasmer).
- **Vantage.** The lead laptop (auth, preflight, db, onboard, FastEdge and Workers for Platforms) and member laptop seats (Free, Paid, Azion, Bunny, Wasmer). The vantage column of each table names which. A member seat is shown as `member laptop seat`.
- **Accounts, by label only.**
  - Cloudflare Free: two Free test accounts (not conformance accounts). The auth lane used one of them.
  - Cloudflare Paid: the prod account, with throwaway `ls1220-` names and a per-run token for each run. PlanetScale rows ran in a PlanetScale test organization.
  - Workers for Platforms: the prod account and the prod SaaS zone. Reads and refusals only, with a read-only per-run token and an open CR issue.
  - Bunny, Upstash, QStash (region eu-central-1), Wasmer, Azion: test accounts. FastEdge: no account (not run).
- No account id, zone id, token id, email address or prod host name is in this file. A command that named the prod SaaS zone shows `<the prod SaaS zone>`. Home paths are shown as `~/`.

### How to re-run

The cases file names real account ids, so it stays out of the repository (the ids are checked by hash). Build one from `tests/live/cases/example.json`.

```
python3 -I tests/live/cli_matrix.py run --cases <cases file> --out <run>.jsonl --vantage <label>
python3 -I tests/live/cli_matrix.py render --in <run>.jsonl [<more>.jsonl ...] --out <matrix>.md
python3 -I tests/live/cli_matrix.py scan --in <matrix>.md <run>.jsonl <run>.jsonl.logs --needles-from <credential file> ...
```

`tests/live/README.md` has the cases file format, the safety rules and the scan. The driver exits 0 when every executed case passes, 1 when one fails, and 2 when it refuses the file.

### How to read the tables

- Each table is the output of the `render` command of the driver, one lane at a time. Home paths and member seat names were replaced after the render (see above).
- `render` keeps the last row of an id inside one run file. This file has more than one run file per lane, so an id can appear more than once: a later row of the same id is a re-run. Rows are in the order of the run files, which is time order. The last row of an id is its state at the end of the lane.
- A `fail` row means the exit status or the envelope did not match the case. It does not always mean a 0.7.1 defect. Some `fail` rows are a wrong expectation in the case, or a setup fault; the lane section says which, and the defects section lists the 0.7.1 and driver issues.
- `Read-back` is `pass` or `fail` only where the case asked for a read-back. `none` means the case had no read-back. `[REDACTED]` inside a command cell is the scrub of the driver (it hides a short value, see #3518).
- Exit 3 with kind `partial` means the CLI finished part of the work and left a rest.

### Totals

| Lane | Rows | Ran | Pass | Fail | Not run | Distinct ids, last row: pass / fail / not run |
| --- | --- | --- | --- | --- | --- | --- |
| Auth, preflight, db, onboard and refusals (Cloudflare Free label) | 12 | 10 | 8 | 2 | 2 | 8 / 2 / 2 |
| Cloudflare Workers Free (two Free test accounts, SQLite and MySQL refusals) | 42 | 38 | 34 | 4 | 4 | 34 / 4 / 4 |
| Cloudflare Workers Paid on prod (SQLite, PlanetScale through Cloudflare billing and Hyperdrive) | 40 | 37 | 23 | 14 | 3 | 23 / 9 / 3 |
| Workers for Platforms on prod (reads and refusals only) | 21 | 16 | 8 | 8 | 5 | 8 / 3 / 5 |
| Azion | 37 | 37 | 29 | 8 | 0 | 29 / 0 / 0 |
| Bunny | 36 | 34 | 23 | 11 | 2 | 21 / 2 / 2 |
| Wasmer | 26 | 20 | 16 | 4 | 6 | 16 / 4 / 6 |
| FastEdge | 7 | 0 | 0 | 0 | 7 | 0 / 0 / 7 |
| Total | 221 | 192 | 141 | 51 | 29 | |

"Rows" counts every row of the lane, a re-run included, after the first-pass rows that a later pass replaced were dropped (Wasmer) and the not-run rows of ids that later ran were dropped (for example Workers for Platforms). The Bunny table shows only the last row of each id; the Bunny row count (36) still counts the earlier tries.

### Auth, preflight, db, onboard and refusals

Vantage: lead laptop, one Free test account label, a token in the environment.

| Id | Edge | Plan | Command | Expected exit | Exit | Envelope ok | Read-back | Vantage | Status |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| x-auth-status | cloudflare | free | `pagefeather auth cloudflare status --json` | 1 | 2 | true | none | lead laptop | fail |
| x-pf-worker-list | cloudflare | free | `pagefeather preflight worker list --json` | 0 | 0 | true | none | lead laptop | pass |
| x-pf-worker-add | cloudflare | free | `pagefeather preflight worker add ls1220-x1 --json` | 0 | 0 | true | none | lead laptop | pass |
| x-db-dry | cloudflare | free | `pagefeather db create planetscale --name ls1220-x1 --dry-run --json` | 0 | 0 | true | none | lead laptop | pass |
| x-onboard-dry | cloudflare | free | `pagefeather onboard planetscale --name ls1220-x1 --dry-run --json` | 0 | 0 | true | none | lead laptop | pass |
| x-r-site-add-both | cloudflare | free | `pagefeather site add ls1220-x1 --edge cloudflare --attach ls1220-x1 --create planetscale --json` | 2 | 2 | true | pass | lead laptop | pass |
| x-r-db-noname | cloudflare | free | `pagefeather db create planetscale --dry-run --json` | 2 | 2 | true | none | lead laptop | pass |
| x-r-onboard-noname | cloudflare | free | `pagefeather onboard planetscale --dry-run --json` | 2 | 2 | true | none | lead laptop | pass |
| x-r-pf-wfp-nozone | cloudflare | free | `pagefeather preflight wfp setup --json` | 2 | 1 | true | none | lead laptop | fail |
| x-r-edge-td-nostate | cloudflare | free | `pagefeather edge teardown --edge azion --json` | 2 | 2 | true | none | lead laptop | pass |

#### Not run (reason)

| Id | Edge | Plan | Verb | Reason |
| --- | --- | --- | --- | --- |
| x-auth-login | cloudflare | free | login | needs an interactive browser OAuth sign-in; cannot be scripted |
| x-exit3 | cloudflare | free | remove | exit 3 measured on the Paid lane (site remove --delete-data, #3534); no partial result can be made from these read-only families |


Measured:

- `preflight worker list` and `preflight worker add` exit 0. `db create planetscale --dry-run` and `onboard planetscale --dry-run` exit 0.
- Refusals exit 2 as expected: `site add` with both `--attach` and `--create`, `db create` and `onboard` with no `--name`, `edge teardown --edge azion` with no state.
- `auth cloudflare status` with a token in the environment exits 2, kind `refused`. The message says a Wrangler profile and Cloudflare environment credentials are both set. No profile was set (#3514; #3585 is a closed duplicate). The Free lane measured the same on both Free accounts (#3514).
- `preflight wfp setup` with no `--zone-name` exits 1, kind `provider`. The case expected 2 (#3586).

Last-row failures: `x-auth-status`, `x-r-pf-wfp-nozone`.

### Cloudflare Workers Free

Vantage: member laptop seat. Two Free test accounts (rows with the prefix `A-` and the prefix `B-`). Plain b-dosql sites on SQLite.

| Id | Edge | Plan | Command | Expected exit | Exit | Envelope ok | Read-back | Vantage | Status |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A-auth-status | cloudflare | free | `pagefeather auth cloudflare status --json` | 0 | 2 | true | none | member laptop seat | fail |
| B-auth-status | cloudflare | free | `pagefeather auth cloudflare status --json` | 0 | 2 | true | none | member laptop seat | fail |
| A-preflight-add | cloudflare | free | `pagefeather preflight worker add ls1220-f1 --json` | 0 | 0 | true | none | member laptop seat | pass |
| B-preflight-add | cloudflare | free | `pagefeather preflight worker add ls1220-f3 --json` | 0 | 0 | true | none | member laptop seat | pass |
| A-site-add-f1 | cloudflare | free | `pagefeather site add ls1220-f1 --edge cloudflare --db sqlite --json` | 0 | 0 | true | pass | member laptop seat | pass |
| A-site-list | cloudflare | free | `pagefeather site list --edge cloudflare --json` | 0 | 0 | true | none | member laptop seat | pass |
| A-site-status-f1 | cloudflare | free | `pagefeather site status ls1220-f1 --edge cloudflare --json` | 0 | 0 | true | none | member laptop seat | pass |
| A-site-check-f1 | cloudflare | free | `pagefeather site check ls1220-f1 --edge cloudflare --json` | 0 | 0 | true | none | member laptop seat | pass |
| A-site-update-f1 | cloudflare | free | `pagefeather site update ls1220-f1 --edge cloudflare --json` | 0 | 0 | true | pass | member laptop seat | pass |
| A-site-backup-f1 | cloudflare | free | `pagefeather site backup ls1220-f1 --edge cloudflare --out ~/scratch/ls1220-free/work/A/f1-backup --writes-paused --token-file ~/scratch/ls1220-free/work/A/ls1220-f1.token --json` | 0 | 0 | true | none | member laptop seat | pass |
| A-site-restore-same-f1 | cloudflare | free | `pagefeather site restore ls1220-f1 --edge cloudflare --from ~/scratch/ls1220-free/work/A/f1-backup --keep-source --token-file ~/scratch/ls1220-free/work/A/f1-restore-same.token --json` | 2 | 2 | true | none | member laptop seat | pass |
| A-site-restore-new-f1r | cloudflare | free | `pagefeather site restore ls1220-f1r --edge cloudflare --from ~/scratch/ls1220-free/work/A/f1-backup --keep-source --token-file ~/scratch/ls1220-free/work/A/ls1220-f1r.token --json` | 0 | 0 | true | pass | member laptop seat | pass |
| A-site-jobs-check-f1 | cloudflare | free | `pagefeather site jobs check ls1220-f1 --edge cloudflare --json` | 2 | 2 | true | none | member laptop seat | pass |
| A-site-jobs-start-f1 | cloudflare | free | `pagefeather site jobs start ls1220-f1 --edge cloudflare --json` | 2 | 2 | true | none | member laptop seat | pass |
| A-site-jobs-stop-f1 | cloudflare | free | `pagefeather site jobs stop ls1220-f1 --edge cloudflare --json` | 2 | 2 | true | none | member laptop seat | pass |
| A-site-hostname-add-f1 | cloudflare | free | `pagefeather site hostname ls1220-f1 add --edge cloudflare --domain ls1220-example.invalid --mode delegated --json` | 2 | 2 | true | none | member laptop seat | pass |
| A-site-status-nosuch | cloudflare | free | `pagefeather site status ls1220-nosuch --edge cloudflare --json` | 1,2 | 2 | true | none | member laptop seat | pass |
| A-site-add-f2 | cloudflare | free | `pagefeather site add ls1220-f2 --edge cloudflare --db sqlite --json` | 0 | 0 | true | pass | member laptop seat | pass |
| A-site-add-mysql-free | cloudflare | free | `pagefeather site add ls1220-f5 --edge cloudflare --db mysql --attach ls1220-nosuch-hyperdrive --json` | 2 | 2 | true | none | member laptop seat | pass |
| B-site-add-f3 | cloudflare | free | `pagefeather site add ls1220-f3 --edge cloudflare --db sqlite --json` | 0 | 0 | true | pass | member laptop seat | pass |
| B-site-status-f3 | cloudflare | free | `pagefeather site status ls1220-f3 --edge cloudflare --json` | 0 | 0 | true | none | member laptop seat | pass |
| B-site-list | cloudflare | free | `pagefeather site list --edge cloudflare --json` | 0 | 0 | true | none | member laptop seat | pass |
| B-site-add-mysql-free | cloudflare | free | `pagefeather site add ls1220-f6 --edge cloudflare --db mysql --attach ls1220-nosuch-hyperdrive --json` | 2 | 2 | true | none | member laptop seat | pass |
| A-site-add-mysql-free-shaped | cloudflare | free | `pagefeather site add ls1220-f7 --edge cloudflare --db mysql --attach 01234567 --placement none --json` | 2 | 2 | true | none | member laptop seat | pass |
| B-site-add-mysql-free-shaped | cloudflare | free | `pagefeather site add ls1220-f8 --edge cloudflare --db mysql --attach 01234567 --placement none --json` | 2 | 2 | true | none | member laptop seat | pass |
| B-site-add-f4-oc-kv | cloudflare | free | `pagefeather site add ls1220-f4 --edge cloudflare --db sqlite --js[REDACTED]` | 0,2 | 0 | true | fail | member laptop seat | fail |
| A-site-rollback-f1 | cloudflare | free | `pagefeather site rollback ls1220-f1 --edge cloudflare --version f8c4dbdf-e658-4a3a-91a2-863d6e5b0ce3 --keep-data --json` | 0 | 0 | true | pass | member laptop seat | pass |
| A-site-remove-f1-keep | cloudflare | free | `pagefeather site remove ls1220-f1 --edge cloudflare --keep-data --json` | 0 | 2 | true | none | member laptop seat | fail |
| A-site-remove-f2-delete | cloudflare | free | `pagefeather site remove ls1220-f2 --edge cloudflare --delete-data --confirm ls1220-f2 --json` | 0 | 0 | true | none | member laptop seat | pass |
| A-site-remove-f1r-delete | cloudflare | free | `pagefeather site remove ls1220-f1r --edge cloudflare --delete-data --confirm ls1220-f1r --json` | 0 | 0 | true | none | member laptop seat | pass |
| B-site-remove-f4-delete | cloudflare | free | `pagefeather site remove ls1220-f4 --edge cloudflare --delete-data --confirm ls1220-f4 --json` | 0 | 0 | true | none | member laptop seat | pass |
| B-site-status-f4-after-remove | cloudflare | free | `pagefeather site status ls1220-f4 --edge cloudflare --json` | 1,2 | 2 | true | none | member laptop seat | pass |
| A-site-status-f1-before-remove | cloudflare | free | `pagefeather site status ls1220-f1 --edge cloudflare --json` | 0 | 0 | true | none | member laptop seat | pass |
| B-site-status-f3-again | cloudflare | free | `pagefeather site status ls1220-f3 --edge cloudflare --json` | 0 | 0 | true | none | member laptop seat | pass |
| A-site-remove-f1-keep-sqlite-refused | cloudflare | free | `pagefeather site remove ls1220-f1 --edge cloudflare --keep-data --json` | 2 | 2 | true | none | member laptop seat | pass |
| A-site-remove-f1-delete | cloudflare | free | `pagefeather site remove ls1220-f1 --edge cloudflare --delete-data --confirm ls1220-f1 --json` | 0 | 0 | true | none | member laptop seat | pass |
| A-site-status-f1-after-remove | cloudflare | free | `pagefeather site status ls1220-f1 --edge cloudflare --json` | 1,2 | 2 | true | none | member laptop seat | pass |
| B-site-remove-f3-delete | cloudflare | free | `pagefeather site remove ls1220-f3 --edge cloudflare --delete-data --confirm ls1220-f3 --json` | 0 | 0 | true | none | member laptop seat | pass |

#### Not run (reason)

| Id | Edge | Plan | Verb | Reason |
| --- | --- | --- | --- | --- |
| X-wrong-confirm | cloudflare | free | site remove | the driver refuses a --confirm that differs from the site (N2), so it cannot express this case; run by hand outside the driver: exit 2, 'Nothing was changed.' |
| X-object-cache-flag | cloudflare | free | site add | the 0.7.1 CLI has no --object-cache flag and the driver grammar refuses unknown flags; by hand: exit 1 kind provider with a usage dump; the opt-in is the env OBJECT_CACHE_L2=on (see B-site-add-f4-oc-k |
| X-upstash-cloudflare | cloudflare | free | site add | no Upstash spelling exists for the cloudflare edge in 0.7.1 (#3478); by hand: --upstash and --terraform-upstash exit 1 kind provider (unknown flag) |
| X-partial-exit3 | cloudflare | free | site add | no honest way to make a partly-done add on Free from outside: it would need an injected provider failure mid-add; not run |


Measured:

- `site add --db sqlite`, `list`, `status`, `check`, `update`, `backup`, `restore` into a new name, `rollback` and `remove --delete-data --confirm` exit 0. The rows that asked for a read-back read it (`state: present`).
- `site restore` into the name that already exists exits 2. The message names `site add`, not `site restore` (#3529).
- `site jobs check|start|stop` and `site hostname add --mode delegated` on the cloudflare edge exit 2.
- `site status` of an absent site exits 2 and the message says the command wrote no reason (#3517).
- `site add --db mysql` on Free exits 2 (a refusal, as intended). The advice in the message names `site add --kind wp`, which is not a `site` flag (#3516).
- `site remove --keep-data` on a b-dosql site exits 2: removing the Worker would delete the content. The first case expected 0 (a wrong expectation); the later row `A-site-remove-f1-keep-sqlite-refused` expects 2 and passes.
- `B-site-add-f4-oc-kv` (the KV object-cache opt-in by environment, `OBJECT_CACHE_L2=on`) exits 0, but its read-back failed: the read-back `site status ls1220-f4` exited non-zero while it printed `state: present`. That is a CLI finding (#3624, open). The driver kept no exit code, stderr or driver sha for the read-back (#3625, open). The cell is recorded as a fail.
- `auth cloudflare status` with a token in the environment exits 2 on both accounts (#3514).

Last-row failures: `A-auth-status`, `B-auth-status`, `B-site-add-f4-oc-kv`, `A-site-remove-f1-keep`.

### Cloudflare Workers Paid on prod

Vantage: member laptop seat. Prod account, throwaway `ls1220-` names, per-run tokens. "PlanetScale" rows here mean PlanetScale through Cloudflare billing and Hyperdrive on Workers Paid. They do not measure PlanetScale on its own (#3527).

| Id | Edge | Plan | Command | Expected exit | Exit | Envelope ok | Read-back | Vantage | Status |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| p1-preflight | cloudflare | paid | `pagefeather site add ls1220-p1 --edge cloudflare --db sqlite --preflight --json` | 0 | 0 | true | pass | member laptop seat | pass |
| p1-add | cloudflare | paid | `pagefeather site add ls1220-p1 --edge cloudflare --db sqlite --token-file ~/scratch/ls1220-paid/work/p1.token --admin-file ~/scratch/ls1220-paid/work/p1.admin.json --json` | 0 | 0 | true | pass | member laptop seat | pass |
| p1-list | cloudflare | paid | `pagefeather site list --edge cloudflare --json` | 0 | 0 | true | none | member laptop seat | pass |
| p1-status | cloudflare | paid | `pagefeather site status ls1220-p1 --edge cloudflare --json` | 0 | 0 | true | none | member laptop seat | pass |
| p1-check | cloudflare | paid | `pagefeather site check ls1220-p1 --edge cloudflare --json` | 0 | 0 | true | none | member laptop seat | pass |
| p1-update | cloudflare | paid | `pagefeather site update ls1220-p1 --edge cloudflare --json` | 0 | 0 | true | pass | member laptop seat | pass |
| p1-backup | cloudflare | paid | `pagefeather site backup ls1220-p1 --edge cloudflare --out ~/scratch/ls1220-paid/work/p1-backup --writes-paused --token-file ~/scratch/ls1220-paid/work/p1.token --json` | 0 | 0 | true | none | member laptop seat | pass |
| p1r-restore | cloudflare | paid | `pagefeather site restore ls1220-p1r --edge cloudflare --from ~/scratch/ls1220-paid/work/p1-backup --keep-source --token-file ~/scratch/ls1220-paid/work/ls1220-p1r.token --json` | 0 | 0 | true | pass | member laptop seat | pass |
| p2-add-l2off | cloudflare | paid | `pagefeather site add ls1220-p2 --edge cloudflare --db sqlite --token-file ~/scratch/ls1220-paid/work/ls1220-p2.token --admin-file ~/scratch/ls1220-paid/work/ls1220-p2.admin.json --json` | 0 | 0 | true | pass | member laptop seat | pass |
| db-create-preflight | cloudflare | paid | `pagefeather db create planetscale --name ls1220-p3 --preflight --json` | 0 | 1 | true | none | member laptop seat | fail |
| db-create-dryrun | cloudflare | paid | `pagefeather db create planetscale --name ls1220-p3 --dry-run --json` | 0 | 0 | true | none | member laptop seat | pass |
| db-attach-external-dryrun | cloudflare | paid | `pagefeather db attach external --name ls1220-p3 --dry-run --json` | 0 | 0 | true | none | member laptop seat | pass |
| onboard-check | cloudflare | paid | `pagefeather onboard planetscale --name ls1220-p5 --check --json` | 0 | 1 | true | none | member laptop seat | fail |
| onboard-dryrun | cloudflare | paid | `pagefeather onboard planetscale --name ls1220-p5 --dry-run --json` | 0 | 0 | true | none | member laptop seat | pass |
| refuse-site-keepdata-nodel | cloudflare | paid | `pagefeather site remove ls1220-p1 --edge cloudflare --keep-data --confirm ls1220-p1 --json` | 2 | 2 | true | none | member laptop seat | pass |
| refuse-db-noname | cloudflare | paid | `pagefeather db create planetscale --dry-run --json` | 2 | 2 | true | none | member laptop seat | pass |
| refuse-preflight-bare | cloudflare | paid | `pagefeather preflight --json` | 2 | 2 | true | none | member laptop seat | pass |
| db-create-preflight2 | cloudflare | paid | `pagefeather db create planetscale --name ls1220-p3 --preflight --json` | 0 | 0 | true | none | member laptop seat | pass |
| onboard-check2 | cloudflare | paid | `pagefeather onboard planetscale --name ls1220-p5 --check --json` | 0 | 0 | true | none | member laptop seat | pass |
| db-create-real-p3 | cloudflare | paid | `pagefeather db create planetscale --name ls1220-p3 --out ~/scratch/ls1220-paid/work/p3-db.out --json` | 0 | 1 | true | none | member laptop seat | fail |
| p1-rollback | cloudflare | paid | `pagefeather site rollback ls1220-p1 --edge cloudflare --version 0190fe29-d64e-48d3-9926-d64ae3a19ebd --keep-data --json` | 0 | 0 | true | pass | member laptop seat | pass |
| p1-remove-keepdata-sqlite | cloudflare | paid | `pagefeather site remove ls1220-p1 --edge cloudflare --keep-data --json` | 2 | 2 | true | pass | member laptop seat | pass |
| p1-remove | cloudflare | paid | `pagefeather site remove ls1220-p1 --edge cloudflare --delete-data --confirm ls1220-p1 --json` | 0 | 3 | true | not_run | member laptop seat | fail |
| p1r-remove | cloudflare | paid | `pagefeather site remove ls1220-p1r --edge cloudflare --delete-data --confirm ls1220-p1r --json` | 0 | 3 | true | not_run | member laptop seat | fail |
| db-create-real-p3 | cloudflare | paid | `pagefeather db create planetscale --name ls1220-p3 --out ~/scratch/ls1220-paid/work/p3-db.out --json` | 0 | 1 | true | none | member laptop seat | fail |
| db-create-real-p3 | cloudflare | paid | `pagefeather db create planetscale --name ls1220-p3 --out ~/scratch/ls1220-paid/work/p3-db.out --json` | 0 | 0 | true | none | member laptop seat | pass |
| p3-site-add-attach | cloudflare | paid | `pagefeather site add [REDACTED] --edge cloudflare --db mysql --attach 014acbfc --token-file ~/scratch/ls1220-paid/work/[REDACTED].token --admin-file ~/scratch/ls1220-paid/work/[REDACTED].admin.json --json` | 0 | 2 | true | not_run | member laptop seat | fail |
| p3-site-check | cloudflare | paid | `pagefeather site check [REDACTED] --edge cloudflare --json` | 0 | 2 | true | none | member laptop seat | fail |
| p3-remove | cloudflare | paid | `pagefeather site remove [REDACTED] --edge cloudflare --delete-data --confirm [REDACTED] --json` | 0 | 2 | true | not_run | member laptop seat | fail |
| p3-site-add-attach | cloudflare | paid | `pagefeather site add ls1220-p3 --edge cloudflare --db mysql --attach 014acbfc --placement aws:us-east-1 --token-file ~/scratch/ls1220-paid/work/ls1220-p3.token --admin-file ~/scratch/ls1220-paid/work/ls1220-p3.admin.json --json` | 0 | 1 | true | not_run | member laptop seat | fail |
| p3-site-check | cloudflare | paid | `pagefeather site check ls1220-p3 --edge cloudflare --json` | 0 | 0 | true | none | member laptop seat | pass |
| p3-remove | cloudflare | paid | `pagefeather site remove [REDACTED] --edge cloudflare --delete-data --confirm [REDACTED] --json` | 0 | 2 | true | not_run | member laptop seat | fail |
| p3-remove-keepdata | cloudflare | paid | `pagefeather site remove ls1220-p3 --edge cloudflare --keep-data --json` | 0 | 3 | true | not_run | member laptop seat | fail |
| p4-site-add-create-ps | cloudflare | paid | `pagefeather site add ls1220-p4 --edge cloudflare --db mysql --create planetscale --placement aws:us-east-1 --token-file ~/scratch/ls1220-paid/work/ls1220-p4.token --admin-file ~/scratch/ls1220-paid/work/ls1220-p4.admin.json --json` | 0 | 0 | true | pass | member laptop seat | pass |
| p4-remove-keepdata | cloudflare | paid | `pagefeather site remove ls1220-p4 --edge cloudflare --keep-data --json` | 0 | 3 | true | not_run | member laptop seat | fail |
| onboard-real-p5 | cloudflare | paid | `pagefeather onboard planetscale --name ls1220-p5 --out ~/scratch/ls1220-paid/work/p5-db.out --json` | 0 | 0 | true | none | member laptop seat | pass |
| p2-remove | cloudflare | paid | `pagefeather site remove ls1220-p2 --edge cloudflare --delete-data --confirm ls1220-p2 --json` | 0 | 3 | true | not_run | member laptop seat | fail |

#### Not run (reason)

| Id | Edge | Plan | Verb | Reason |
| --- | --- | --- | --- | --- |
| upstash-redis-object-cache | cloudflare | paid | site add | no CLI spelling for an Upstash Redis object cache in 0.7.1 (pagefeather#3478) |
| db-attach-external-real | cloudflare | paid | db attach | needs a throwaway external MySQL; the prod MySQL and Azure are off limits and the test-org PlanetScale database is reached through db create |
| refuse-wrong-confirm | cloudflare | paid | site remove | a wrong --confirm is not expressible under the driver rules (pagefeather#3519) |


Measured:

- SQLite sites: `preflight`, `add`, `list`, `status`, `check`, `update`, `backup`, `restore` into a new name and `rollback` exit 0 (read-backs pass). `site remove --keep-data` on a SQLite site exits 2 (refused).
- `site remove --delete-data --confirm` exits 3, kind `partial`, on `ls1220-p1`, `ls1220-p1r` and `ls1220-p2`: it leaves the media R2 bucket and the KV namespace behind, because another script could not be read (#3534). `site remove --keep-data` exits 3 the same way on the two PlanetScale sites (`ls1220-p3`, `ls1220-p4`).
- `db create planetscale --preflight` and `onboard planetscale --check` exited 1 with no reason on the first try and exit 0 on the re-run (rows with the suffix `2`). The CLI did not say why.
- `db create planetscale` (real) exited 1 twice on a missing certificates scope (`listMtlsCertificates`), though the preflight passed, and exited 0 on the third try (#3535).
- `site add --db mysql --attach` exited 2 first (no `--placement`; a wrong case), then exited 1 with `--placement` (#3539). `site check` of that site then exits 0 (#3539). `site add --db mysql --create planetscale` exits 0.
- `site remove --delete-data` on an approach A site exits 2: the CLI does not delete the Hyperdrive config and the database it made (#3538).
- `onboard planetscale` (real) exits 0.
- Dry runs (`db create`, `db attach external`, `onboard`) exit 0. Refusals (`db create` with no name, `preflight` bare) exit 2.
- The case `refuse-site-keepdata-nodel` ran `--keep-data` with `--confirm` (exit 2). A `site remove` with neither data flag was not run (#3552).

Last-row failures: `db-create-preflight`, `onboard-check`, `p1-remove`, `p1r-remove`, `p3-site-add-attach`, `p3-remove`, `p3-remove-keepdata`, `p4-remove-keepdata`, `p2-remove`.

### Workers for Platforms on prod

Vantage: lead laptop. Reads and refusals only. No write ran (see Scope).

| Id | Edge | Plan | Command | Expected exit | Exit | Envelope ok | Read-back | Vantage | Status |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| f-list | cloudflare-wfp | paid | `pagefeather site list --edge cloudflare-wfp --json` | 0 | 0 | false | none | lead laptop | fail |
| f-status-none | cloudflare-wfp | paid | `pagefeather site status ls1220-f1 --edge cloudflare-wfp --json` | 1 | 2 | true | none | lead laptop | fail |
| f-check-none | cloudflare-wfp | paid | `pagefeather site check ls1220-f1 --edge cloudflare-wfp --json` | 1 | 2 | true | none | lead laptop | fail |
| f-host-status-none | cloudflare-wfp | paid | `pagefeather site hostname ls1220-f1 status --edge cloudflare-wfp --read-only --json` | 1 | 2 | true | none | lead laptop | fail |
| f-pf-add-ro | cloudflare-wfp | paid | `pagefeather site add ls1220-f1 --edge cloudflare-wfp --preflight --json` | 1 | 0 | true | none | lead laptop | fail |
| f-pf-wfp-site-add | cloudflare-wfp | paid | `pagefeather preflight wfp site add ls1220-f1 --json` | 1 | 2 | true | none | lead laptop | fail |
| f-host-status-none | cloudflare-wfp | paid | `pagefeather site hostname ls1220-f1 status --edge cloudflare-wfp --read-only --json` | 2 | 2 | true | none | lead laptop | pass |
| f-pf-add-ro | cloudflare-wfp | paid | `pagefeather site add ls1220-f1 --edge cloudflare-wfp --preflight --json` | 0 | 0 | true | none | lead laptop | pass |
| f-pf-wfp-site-add | cloudflare-wfp | paid | `pagefeather preflight wfp site add ls1220-f1 --json` | 2 | 2 | true | none | lead laptop | pass |
| f-host-status-kv | cloudflare-wfp | paid | `pagefeather site hostname ls1220-f1 status --edge cloudflare-wfp --read-only --json` | 1 | 2 | true | none | lead laptop | fail |
| f-pf-wfp-site-add-wp | cloudflare-wfp | paid | `pagefeather preflight wfp site add ls1220-f1 --kind wp --json` | 0 | 0 | true | none | lead laptop | pass |
| f-host-status-kv | cloudflare-wfp | paid | `pagefeather site hostname ls1220-f1 status --edge cloudflare-wfp --read-only --json` | 2 | 2 | true | none | lead laptop | pass |
| f-pf-wfp-setup | cloudflare-wfp | paid | `pagefeather preflight wfp setup --zone-name <the prod SaaS zone> --json` | 0 | 0 | true | none | lead laptop | pass |
| f-edge-td-dry | cloudflare-wfp | paid | `pagefeather edge teardown --edge cloudflare-wfp --zone-name <the prod SaaS zone> --json` | 0 | 2 | true | none | lead laptop | fail |
| f-edge-setup-pf | cloudflare-wfp | paid | `pagefeather edge setup --edge cloudflare-wfp --preflight --zone-name <the prod SaaS zone> --json` | 0 | 0 | true | none | lead laptop | pass |
| f-edge-td-dry | cloudflare-wfp | paid | `pagefeather edge teardown --edge cloudflare-wfp --zone-name <the prod SaaS zone> --json` | 2 | 2 | true | none | lead laptop | pass |

#### Not run (reason)

| Id | Edge | Plan | Verb | Reason |
| --- | --- | --- | --- | --- |
| f-add | cloudflare-wfp | paid | add | prod WfP writes add a custom hostname on the SaaS zone, which needs a CR issue (AGENTS.md); this sprint ran WfP reads and refusals only, with a read-only per-run token |
| f-update | cloudflare-wfp | paid | update | prod WfP writes add a custom hostname on the SaaS zone, which needs a CR issue (AGENTS.md); this sprint ran WfP reads and refusals only, with a read-only per-run token |
| f-remove | cloudflare-wfp | paid | remove | prod WfP writes add a custom hostname on the SaaS zone, which needs a CR issue (AGENTS.md); this sprint ran WfP reads and refusals only, with a read-only per-run token |
| f-host-add | cloudflare-wfp | paid | hostname add | prod WfP writes add a custom hostname on the SaaS zone, which needs a CR issue (AGENTS.md); this sprint ran WfP reads and refusals only, with a read-only per-run token |
| f-edge-setup | cloudflare-wfp | paid | setup | the driver refuses edge setup and edge teardown --yes on prod (N3); the shared SaaS pieces are live for wp-wfp |


Measured:

- `site list --edge cloudflare-wfp --json` exits 0 but stdout is not one JSON object: a bare array comes before the envelope (#3588).
- `site status` and `site check` exit 2, kind `unsupported`, "does not support site status|check"; the help does not say so (#3589). The cases expected 1.
- `preflight wfp site add` exits 2 with no `--kind` and exits 0 with `--kind wp`. `site add --edge cloudflare-wfp --preflight` exits 0.
- `site hostname <site> status --read-only` exits 2: first without `WFP_KV_ID`, then with it (the registry entry of the site is absent, as expected for a site that was never added).
- `preflight wfp setup --zone-name`, `edge setup --preflight --zone-name` exit 0. `edge teardown --zone-name` (no `--yes`) exits 2 and asks for `WFP_SAAS_FALLBACK`. These ran only after the driver accepted `--zone-name` on those commands (#3587, closed). Five ids of the first runs had expected exits that were wrong (1 or 0); the later rows of the same ids carry the corrected expectation and pass.

Last-row failures: `f-list`, `f-status-none`, `f-check-none`.

### Azion

Vantage: member laptop seat. Azion test account and a Cloudflare test account (the Azion gateway Worker lives there). SQLite only.

| Id | Edge | Plan | Command | Expected exit | Exit | Envelope ok | Read-back | Vantage | Status |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| az-setup-z1 | azion | free | `pagefeather edge setup --edge azion --state ~/scratch/ls1220-azion/runs/ls1220-z1 --source ~/dev/pagefeather-ls1220azsrc --wordpress-archive ~/scratch/ls1220-azion/assets/wordpress.zip --json` | 0 | 0 | true | none | member laptop seat | pass |
| az-add-z1 | azion | free | `pagefeather site add ls1220-z1 --edge azion --state ~/scratch/ls1220-azion/runs/ls1220-z1 --source ~/dev/pagefeather-ls1220azsrc --azion-token-file ~/scratch/ls1220-azion/creds/azion.token --cloudflare-token-file ~/scratch/ls1220-azion/creds/cf-testmackaye.token --json` | 0 | 0 | true | pass | member laptop seat | pass |
| az-list | azion | free | `pagefeather site list --edge azion --json` | 0 | 0 | true | none | member laptop seat | pass |
| az-status-z1 | azion | free | `pagefeather site status ls1220-z1 --edge azion --source ~/dev/pagefeather-ls1220azsrc --json` | 0 | 0 | true | none | member laptop seat | pass |
| az-check-z1 | azion | free | `pagefeather site check ls1220-z1 --edge azion --source ~/dev/pagefeather-ls1220azsrc --json` | 0 | - | false | none | member laptop seat | fail |
| az-backup-out | azion | free | `pagefeather site backup ls1220-z1 --edge azion --source ~/dev/pagefeather-ls1220azsrc --out ~/scratch/ls1220-azion/backups/z1.sqlite --json` | 0 | 1 | true | none | member laptop seat | fail |
| az-backup-dir | azion | free | `pagefeather site backup ls1220-z1 --edge azion --source ~/dev/pagefeather-ls1220azsrc --archive-dir ~/scratch/ls1220-azion/archive --json` | 0 | 1 | true | none | member laptop seat | fail |
| az-check-fresh | azion | free | `pagefeather site check ls1220-z1 --edge azion --source ~/dev/pagefeather-ls1220azsrc --archive-dir ~/scratch/ls1220-azion/archive --backup-max-age-hours 24 --json` | 0 | 1 | true | none | member laptop seat | fail |
| az-build-z1 | azion | free | `pagefeather azion build ~/scratch/ls1220-azion/runs/ls1220-z1 --source ~/dev/pagefeather-ls1220azsrc --wordpress-archive ~/scratch/ls1220-azion/assets/wordpress.zip --out ~/scratch/ls1220-azion/bundles/next.mjs --json` | 0 | 1 | true | none | member laptop seat | fail |
| az-update-z1 | azion | free | `pagefeather site update ls1220-z1 --edge azion --source ~/dev/pagefeather-ls1220azsrc --azion-token-file ~/scratch/ls1220-azion/creds/azion.token --cloudflare-token-file ~/scratch/ls1220-azion/creds/cf-testmackaye.token --bundle ~/scratch/ls1220-azion/bundles/next.mjs --json` | 0 | 1 | true | not_run | member laptop seat | fail |
| az-rollback-z1 | azion | free | `pagefeather site rollback ls1220-z1 --edge azion --source ~/dev/pagefeather-ls1220azsrc --azion-token-file ~/scratch/ls1220-azion/creds/azion.token --json` | 0 | 1 | true | not_run | member laptop seat | fail |
| az-check-z1 | azion | free | `pagefeather site check ls1220-z1 --edge azion --source ~/dev/pagefeather-ls1220azsrc --json` | 0 | 0 | true | none | member laptop seat | pass |
| az-backup-out | azion | free | `pagefeather site backup ls1220-z1 --edge azion --source ~/dev/pagefeather-ls1220azsrc --out ~/scratch/ls1220-azion/backups/z1.sqlite --json` | 0 | 0 | true | none | member laptop seat | pass |
| az-backup-dir | azion | free | `pagefeather site backup ls1220-z1 --edge azion --source ~/dev/pagefeather-ls1220azsrc --archive-dir ~/scratch/ls1220-azion/archive --json` | 0 | 0 | true | none | member laptop seat | pass |
| az-check-fresh | azion | free | `pagefeather site check ls1220-z1 --edge azion --source ~/dev/pagefeather-ls1220azsrc --archive-dir ~/scratch/ls1220-azion/archive --backup-max-age-hours 24 --json` | 0 | 0 | true | none | member laptop seat | pass |
| az-build-z1 | azion | free | `pagefeather azion build ~/scratch/ls1220-azion/runs/ls1220-z1 --source ~/dev/pagefeather-ls1220azsrc --wordpress-archive ~/scratch/ls1220-azion/assets/wordpress.zip --out ~/scratch/ls1220-azion/bundles/next.mjs --json` | 0 | 0 | true | none | member laptop seat | pass |
| az-update-z1 | azion | free | `pagefeather site update ls1220-z1 --edge azion --source ~/dev/pagefeather-ls1220azsrc --azion-token-file ~/scratch/ls1220-azion/creds/azion.token --cloudflare-token-file ~/scratch/ls1220-azion/creds/cf-testmackaye.token --bundle ~/scratch/ls1220-azion/bundles/next.mjs --json` | 0 | 0 | true | pass | member laptop seat | pass |
| az-rollback-z1 | azion | free | `pagefeather site rollback ls1220-z1 --edge azion --source ~/dev/pagefeather-ls1220azsrc --azion-token-file ~/scratch/ls1220-azion/creds/azion.token --json` | 0 | 1 | true | not_run | member laptop seat | fail |
| az-build2-z1 | azion | free | `pagefeather azion build ~/scratch/ls1220-azion/runs/ls1220-z1 --source ~/dev/pagefeather-ls1220azsrc --wordpress-archive ~/scratch/ls1220-azion/assets/wordpress2.zip --out ~/scratch/ls1220-azion/bundles/next2.mjs --json` | 0 | 0 | true | none | member laptop seat | pass |
| az-update2-z1 | azion | free | `pagefeather site update ls1220-z1 --edge azion --source ~/dev/pagefeather-ls1220azsrc --azion-token-file ~/scratch/ls1220-azion/creds/azion.token --cloudflare-token-file ~/scratch/ls1220-azion/creds/cf-testmackaye.token --bundle ~/scratch/ls1220-azion/bundles/next2.mjs --json` | 0 | 0 | true | pass | member laptop seat | pass |
| az-rollback-z1 | azion | free | `pagefeather site rollback ls1220-z1 --edge azion --source ~/dev/pagefeather-ls1220azsrc --azion-token-file ~/scratch/ls1220-azion/creds/azion.token --json` | 0 | 0 | true | pass | member laptop seat | pass |
| az-r-remove-nokeep | azion | free | `pagefeather site remove ls1220-z1 --edge azion --source ~/dev/pagefeather-ls1220azsrc --azion-token-file ~/scratch/ls1220-azion/creds/azion.token --cloudflare-token-file ~/scratch/ls1220-azion/creds/cf-testmackaye.token --json` | 2 | 2 | true | none | member laptop seat | pass |
| az-r-remove-deldata | azion | free | `pagefeather site remove ls1220-z1 --edge azion --delete-data --source ~/dev/pagefeather-ls1220azsrc --azion-token-file ~/scratch/ls1220-azion/creds/azion.token --cloudflare-token-file ~/scratch/ls1220-azion/creds/cf-testmackaye.token --json` | 2 | 2 | true | none | member laptop seat | pass |
| az-r-update-notok | azion | free | `pagefeather site update ls1220-z1 --edge azion --source ~/dev/pagefeather-ls1220azsrc --json` | 2 | 2 | true | none | member laptop seat | pass |
| az-r-rollback-notok | azion | free | `pagefeather site rollback ls1220-z1 --edge azion --source ~/dev/pagefeather-ls1220azsrc --json` | 2 | 2 | true | none | member laptop seat | pass |
| az-r-backup-noout | azion | free | `pagefeather site backup ls1220-z1 --edge azion --source ~/dev/pagefeather-ls1220azsrc --json` | 2 | 2 | true | none | member laptop seat | pass |
| az-r-check-halfarch | azion | free | `pagefeather site check ls1220-z1 --edge azion --source ~/dev/pagefeather-ls1220azsrc --archive-dir ~/scratch/ls1220-azion/archive --json` | 2 | 2 | true | none | member laptop seat | pass |
| az-r-hostname-status | azion | free | `pagefeather site hostname ls1220-z1 status --edge azion --read-only --json` | 2 | 2 | true | none | member laptop seat | pass |
| az-r-hostname-add | azion | free | `pagefeather site hostname ls1220-z1 add --edge azion --state ~/scratch/ls1220-azion/runs/ls1220-z1 --json` | 2 | 2 | true | none | member laptop seat | pass |
| az-r-jobs-check | azion | free | `pagefeather site jobs check ls1220-z1 --edge azion --state ~/scratch/ls1220-azion/runs/ls1220-z1 --json` | 2 | 2 | true | none | member laptop seat | pass |
| az-restore-z2 | azion | free | `pagefeather site restore ls1220-z2 --edge azion --state ~/scratch/ls1220-azion/runs/ls1220-z2 --source ~/dev/pagefeather-ls1220azsrc --wordpress-archive ~/scratch/ls1220-azion/assets/wordpress.zip --snapshot ~/scratch/ls1220-azion/backups/z1.sqlite --login-file ~/scratch/ls1220-azion/runs/ls1220-z1/seed-config.json --json` | 0 | 0 | true | none | member laptop seat | pass |
| az-add-z2 | azion | free | `pagefeather site add ls1220-z2 --edge azion --state ~/scratch/ls1220-azion/runs/ls1220-z2 --source ~/dev/pagefeather-ls1220azsrc --azion-token-file ~/scratch/ls1220-azion/creds/azion.token --cloudflare-token-file ~/scratch/ls1220-azion/creds/cf-testmackaye.token --json` | 0 | 0 | true | none | member laptop seat | pass |
| az-status-z2 | azion | free | `pagefeather site status ls1220-z2 --edge azion --source ~/dev/pagefeather-ls1220azsrc --json` | 0 | 0 | true | none | member laptop seat | pass |
| az-check-z2 | azion | free | `pagefeather site check ls1220-z2 --edge azion --source ~/dev/pagefeather-ls1220azsrc --json` | 0 | 0 | true | none | member laptop seat | pass |
| az-remove-z2 | azion | free | `pagefeather site remove ls1220-z2 --edge azion --keep-data --source ~/dev/pagefeather-ls1220azsrc --azion-token-file ~/scratch/ls1220-azion/creds/azion.token --cloudflare-token-file ~/scratch/ls1220-azion/creds/cf-testmackaye.token --json` | 0 | 0 | true | none | member laptop seat | pass |
| az-remove-z1 | azion | free | `pagefeather site remove ls1220-z1 --edge azion --keep-data --source ~/dev/pagefeather-ls1220azsrc --azion-token-file ~/scratch/ls1220-azion/creds/azion.token --cloudflare-token-file ~/scratch/ls1220-azion/creds/cf-testmackaye.token --json` | 0 | 0 | true | none | member laptop seat | pass |
| az-list-end | azion | free | `pagefeather site list --edge azion --json` | 0 | 0 | true | none | member laptop seat | pass |

#### Not run (reason)

| Id | Edge | Plan | Verb | Reason |
| --- | --- | --- | --- | --- |


Measured:

- `edge setup`, `site add`, `list`, `status`, `check`, `backup` (file and archive directory), `check` with a fresh archive, `azion build`, `site update`, `site rollback`, `site restore` (a second site), and `site remove --keep-data` exit 0 in the last row of each id. The read-back after the second `update` shows a new revision, and the read-back after `rollback` shows the revision of before the second update.
- The first `site check` timed out. The driver stopped only the `npx` child; the rest of the tree kept running, and the next rows exited 1 with "Another operation is using this staging directory" (#3568). The same ids passed on later rows.
- `site rollback` exited 1 with "No previous verified staging release is recorded" until two updates existed. This is the expected refusal for that state.
- Refusals exit 2: `remove` with no data flag and with `--delete-data`, `update`, `rollback`, `backup` and `check` with a missing or half-given flag, `hostname` and `jobs` on azion. The message of these refusals is the `azion setup` usage, not the missing flag (#3580).
- `site remove --keep-data` removes the gateway Worker, and the application, function and workload counts read 0. Two Workers and two Durable Object namespaces per site stay on the Cloudflare account, and no CLI verb deletes them (#3579).

Last-row failures: none.

### Bunny

Vantage: member laptop seat. The table shows only the last row of each id across the lane; the earlier exits are in the Measured list. Bunny, Upstash and QStash test accounts. SQLite only. Upstash Redis object cache through the Terraform root; QStash in eu-central-1.

| Id | Edge | Plan | Command | Expected exit | Exit | Envelope ok | Read-back | Vantage | Status |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| c1-help-bunny | bunny | bunny | `pagefeather bunny --help` | 0 | 0 | n/a | none | member laptop seat | pass |
| c1-help-site | bunny | bunny | `pagefeather site --help --edge bunny` | 0 | 0 | n/a | none | member laptop seat | pass |
| r-add-no-assets | bunny | bunny | `pagefeather site add ls1220-b5 --edge bunny --state ~/scratch/ls1220-bunny/work/ls1220-b5 --db sqlite --source ~/dev/pagefeather-ls1220bnsrc --bunny-key-file ~/scratch/ls1220-bunny/creds/bunny.key --json` | 2 | 2 | true | none | member laptop seat | pass |
| r-add-no-key | bunny | bunny | `pagefeather site add ls1220-b7 --edge bunny --state ~/scratch/ls1220-bunny/work/ls1220-b7 --db sqlite --assets ~/scratch/ls1220-bunny/work/assets --source ~/dev/pagefeather-ls1220bnsrc --json` | 2 | 2 | true | none | member laptop seat | pass |
| r-check-no-key | bunny | bunny | `pagefeather site check ls1220-b1 --edge bunny --state ~/scratch/ls1220-bunny/work/ls1220-b1 --json` | 2 | 2 | true | none | member laptop seat | pass |
| r-region-us-east-1 | bunny | bunny | `pagefeather site add ls1220-b2 --edge bunny --state ~/scratch/ls1220-bunny/work/ls1220-b2 --db sqlite --assets ~/scratch/ls1220-bunny/work/assets --source ~/dev/pagefeather-ls1220bnsrc --bunny-key-file ~/scratch/ls1220-bunny/creds/bunny.key --terraform-upstash ~/scratch/ls1220-bunny/creds/upstash --qstash-token-file ~/scratch/ls1220-bunny/creds/qstash-eu.token --qstash-region us-east-1 --json` | 2 | 3 | true | none | member laptop seat | fail |
| r-region-ap-south-1 | bunny | bunny | `pagefeather site add ls1220-b3 --edge bunny --state ~/scratch/ls1220-bunny/work/ls1220-b3 --db sqlite --assets ~/scratch/ls1220-bunny/work/assets --source ~/dev/pagefeather-ls1220bnsrc --bunny-key-file ~/scratch/ls1220-bunny/creds/bunny.key --terraform-upstash ~/scratch/ls1220-bunny/creds/upstash --qstash-token-file ~/scratch/ls1220-bunny/creds/qstash-eu.token --qstash-region ap-south-1 --json` | 2 | 2 | true | none | member laptop seat | pass |
| cleanup-b2 | bunny | bunny | `pagefeather site remove ls1220-b2 --edge bunny --state ~/scratch/ls1220-bunny/work/ls1220-b2 --source ~/dev/pagefeather-ls1220bnsrc --bunny-key-file ~/scratch/ls1220-bunny/creds/bunny.key --qstash-token-file ~/scratch/ls1220-bunny/creds/qstash-eu.token --delete-data --confirm pf-edge-f07c3e3b --json` | 0 | 0 | true | none | member laptop seat | pass |
| c2-add | bunny | bunny | `pagefeather site add ls1220-b1 --edge bunny --state ~/scratch/ls1220-bunny/work/ls1220-b1 --source ~/dev/pagefeather-ls1220bnsrc --db sqlite --assets ~/scratch/ls1220-bunny/work/assets --bunny-key-file ~/scratch/ls1220-bunny/creds/bunny.key --terraform-upstash ~/scratch/ls1220-bunny/creds/upstash --qstash-token-file ~/scratch/ls1220-bunny/creds/qstash-eu.token --qstash-region eu-central-1 --json` | 0 | 3 | true | none | member laptop seat | fail |
| c2-add-resume | bunny | bunny | `pagefeather site add ls1220-b1 --edge bunny --state ~/scratch/ls1220-bunny/work/ls1220-b1 --source ~/dev/pagefeather-ls1220bnsrc --db sqlite --assets ~/scratch/ls1220-bunny/work/assets --bunny-key-file ~/scratch/ls1220-bunny/creds/bunny.key --terraform-upstash ~/scratch/ls1220-bunny/creds/upstash --qstash-token-file ~/scratch/ls1220-bunny/creds/qstash-eu.token --qstash-region eu-central-1 --resume --json` | 0 | 0 | true | none | member laptop seat | pass |
| c2-hostname | bunny | bunny | `pagefeather site hostname ls1220-b1 status --edge bunny --state ~/scratch/ls1220-bunny/work/ls1220-b1 --read-only --json` | 2 | 2 | true | none | member laptop seat | pass |
| c2-list | bunny | bunny | `pagefeather site list --edge bunny --state ~/scratch/ls1220-bunny/work/ls1220-b1 --json` | 0 | 0 | true | none | member laptop seat | pass |
| c2-status | bunny | bunny | `pagefeather site status ls1220-b1 --edge bunny --state ~/scratch/ls1220-bunny/work/ls1220-b1 --source ~/dev/pagefeather-ls1220bnsrc --bunny-key-file ~/scratch/ls1220-bunny/creds/bunny.key --json` | 2 | 2 | true | none | member laptop seat | pass |
| c2-check | bunny | bunny | `pagefeather site check ls1220-b1 --edge bunny --state ~/scratch/ls1220-bunny/work/ls1220-b1 --source ~/dev/pagefeather-ls1220bnsrc --bunny-key-file ~/scratch/ls1220-bunny/creds/bunny.key --qstash-token-file ~/scratch/ls1220-bunny/creds/qstash-eu.token --json` | 0 | 0 | true | none | member laptop seat | pass |
| c2-jobs-check | bunny | bunny | `pagefeather site jobs check ls1220-b1 --edge bunny --state ~/scratch/ls1220-bunny/work/ls1220-b1 --json` | 0 | 0 | true | none | member laptop seat | pass |
| c2-backup-out | bunny | bunny | `pagefeather site backup ls1220-b1 --edge bunny --state ~/scratch/ls1220-bunny/work/ls1220-b1 --source ~/dev/pagefeather-ls1220bnsrc --bunny-key-file ~/scratch/ls1220-bunny/creds/bunny.key --out ~/scratch/ls1220-bunny/work/b1-backup.tar --json` | 0 | 0 | true | none | member laptop seat | pass |
| c2-backup-archive | bunny | bunny | `pagefeather site backup ls1220-b1 --edge bunny --state ~/scratch/ls1220-bunny/work/ls1220-b1 --source ~/dev/pagefeather-ls1220bnsrc --bunny-key-file ~/scratch/ls1220-bunny/creds/bunny.key --archive-dir ~/scratch/ls1220-bunny/work/archive --json` | 0 | 0 | true | none | member laptop seat | pass |
| c2-update-same | bunny | bunny | `pagefeather site update ls1220-b1 --edge bunny --state ~/scratch/ls1220-bunny/work/ls1220-b1 --source ~/dev/pagefeather-ls1220bnsrc --bunny-key-file ~/scratch/ls1220-bunny/creds/bunny.key --assets ~/scratch/ls1220-bunny/work/assets --json` | 0 | 0 | true | none | member laptop seat | pass |
| c2-update-new | bunny | bunny | `pagefeather site update ls1220-b1 --edge bunny --state ~/scratch/ls1220-bunny/work/ls1220-b1 --source ~/dev/pagefeather-ls1220bnsrc --bunny-key-file ~/scratch/ls1220-bunny/creds/bunny.key --assets ~/scratch/ls1220-bunny/work/assets2 --json` | 0 | 0 | true | none | member laptop seat | pass |
| c2-rollback | bunny | bunny | `pagefeather site rollback ls1220-b1 --edge bunny --state ~/scratch/ls1220-bunny/work/ls1220-b1 --source ~/dev/pagefeather-ls1220bnsrc --bunny-key-file ~/scratch/ls1220-bunny/creds/bunny.key --json` | 0 | 0 | true | none | member laptop seat | pass |
| c5-remove-bare | bunny | bunny | `pagefeather site remove ls1220-b1 --edge bunny --state ~/scratch/ls1220-bunny/work/ls1220-b1 --source ~/dev/pagefeather-ls1220bnsrc --bunny-key-file ~/scratch/ls1220-bunny/creds/bunny.key --qstash-token-file ~/scratch/ls1220-bunny/creds/qstash-eu.token --json` | 2 | 2 | true | none | member laptop seat | pass |
| c5-remove-keep | bunny | bunny | `pagefeather site remove ls1220-b1 --edge bunny --state ~/scratch/ls1220-bunny/work/ls1220-b1 --source ~/dev/pagefeather-ls1220bnsrc --bunny-key-file ~/scratch/ls1220-bunny/creds/bunny.key --qstash-token-file ~/scratch/ls1220-bunny/creds/qstash-eu.token --keep-data --json` | 0 | 0 | true | none | member laptop seat | pass |
| c5-remove-delete | bunny | bunny | `pagefeather site remove ls1220-b1 --edge bunny --state ~/scratch/ls1220-bunny/work/ls1220-b1 --source ~/dev/pagefeather-ls1220bnsrc --bunny-key-file ~/scratch/ls1220-bunny/creds/bunny.key --qstash-token-file ~/scratch/ls1220-bunny/creds/qstash-eu.token --delete-data --confirm pf-edge-205f57cc --json` | 0 | 0 | true | none | member laptop seat | pass |

#### Not run (reason)

| Id | Edge | Plan | Verb | Reason |
| --- | --- | --- | --- | --- |
| r-bad-kind | bunny | bunny | bunny add | the driver refuses a bunny add with a kind that is not sqlite (N5), so a bad kind cannot be sent |
| r-add-mysql-no-attach | bunny | bunny | site add | the driver refuses a bunny add that is MySQL without a planetscale-test config (N5); no MySQL on bunny this sprint |


Measured:

- `--help` for the bunny command and for `site --edge bunny` exit 0.
- `site add` with no assets or no key exits 2 before any write. `site check` with no key exits 2. A QStash region the token cannot reach (`us-east-1`) was expected to exit 2 with nothing written; the exits of `r-region-us-east-1` were 1, 1, then 3 (the first two tries exited 1 for a leftover directory and a bundle build fault, both setup faults), and the last exited 3, kind `partial`, after the Bunny resources existed (#3603). `ap-south-1` exits 2 on all three tries.
- `c2-add` exited 3 on a storage zone name that Bunny still held after an earlier remove; `--resume` then exited 0. The resume can rename the site away from its Terraform root (#3605).
- `site list` takes no flag (exit 2, kind `usage`), `site status` is unsupported on bunny (exit 2), `site hostname` is unsupported (exit 2), and `site jobs check` needs the ledger, `QSTASH_TOKEN` and `BUNNY_PROBE_TOKEN` (exit 2). The cases were then sent in the form the CLI takes, and `list`, `check`, `jobs check`, `backup` (file and archive directory), `update`, `rollback` and `remove --keep-data` exit 0. The first `check` exited 1 (the jobs check failed) before the jobs existed.
- `site remove` with no data flag exits 2. `site remove --delete-data --confirm <run name>` exits 0 and the Bunny and QStash resources read 0 afterwards. The Upstash object cache keys stay until their TTL, and they have no site prefix (#3609).
- Refusal spellings of other verbs print the `bunny add` usage (#3480).

Last-row failures: `r-region-us-east-1`, `c2-add`.

### Wasmer

Vantage: member laptop seat. Wasmer test account, managed MySQL. The table shows the second pass; a first-pass row is kept only where the id is not in the second pass.

| Id | Edge | Plan | Command | Expected exit | Exit | Envelope ok | Read-back | Vantage | Status |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| c1-help-wasmer | wasmer | wasmer | `pagefeather wasmer --help` | 0 | 0 | n/a | none | member laptop seat | pass |
| c1-help-site | wasmer | wasmer | `pagefeather site --help --edge wasmer` | 0 | 0 | n/a | none | member laptop seat | pass |
| r-add-no-email | wasmer | wasmer | `pagefeather site add ls1220-w9 --edge wasmer --state ~/scratch/ls1220-wasmer/work2/runs/ls1220-w9 --db mysql --create wasmer --owner skyphusion --name ls1220-w9 --json` | 2 | 2 | true | none | member laptop seat | pass |
| r-add-sqlite | wasmer | wasmer | `pagefeather site add ls1220-w8 --edge wasmer --state ~/scratch/ls1220-wasmer/work2/runs/ls1220-w8 --db sqlite --owner skyphusion --name ls1220-w8 --admin-email <admin email> --json` | 2 | 2 | true | none | member laptop seat | pass |
| c2-add | wasmer | wasmer | `pagefeather site add ls1220-w1 --edge wasmer --state ~/scratch/ls1220-wasmer/work2/runs/ls1220-w1 --db mysql --create wasmer --owner skyphusion --name ls1220-w1 --admin-email <admin email> --json` | 0 | 0 | true | none | member laptop seat | pass |
| c3-add-w2 | wasmer | wasmer | `pagefeather site add ls1220-w2 --edge wasmer --state ~/scratch/ls1220-wasmer/work2/runs/ls1220-w2 --db mysql --create wasmer --owner skyphusion --name ls1220-w2 --admin-email <admin email> --json` | 0 | 0 | true | none | member laptop seat | pass |
| c2-list | wasmer | wasmer | `pagefeather site list --edge wasmer --state ~/scratch/ls1220-wasmer/work2/runs/ls1220-w1 --json` | 0 | 0 | true | none | member laptop seat | pass |
| c2-check | wasmer | wasmer | `pagefeather site check ls1220-w1 --edge wasmer --state ~/scratch/ls1220-wasmer/work2/runs/ls1220-w1 --json` | 0 | 0 | true | none | member laptop seat | pass |
| c2-check-diagnose | wasmer | wasmer | `pagefeather site check ls1220-w1 --edge wasmer --state ~/scratch/ls1220-wasmer/work2/runs/ls1220-w1 --diagnose --json` | 0 | 0 | true | none | member laptop seat | pass |
| c2-rollback | wasmer | wasmer | `pagefeather site rollback ls1220-w1 --edge wasmer --state ~/scratch/ls1220-wasmer/work2/runs/ls1220-w1 --json` | 0 | 1 | true | none | member laptop seat | fail |
| c2-backup | wasmer | wasmer | `pagefeather site backup ls1220-w1 --edge wasmer --state ~/scratch/ls1220-wasmer/work2/runs/ls1220-w1 --out ~/scratch/ls1220-wasmer/work2/w1-backup.tar.gz --json` | 0 | 0 | true | none | member laptop seat | pass |
| r-remove-bare | wasmer | wasmer | `pagefeather site remove ls1220-w1 --edge wasmer --state ~/scratch/ls1220-wasmer/work2/runs/ls1220-w1 --json` | 2 | 2 | true | none | member laptop seat | pass |
| r-remove-keep-no-confirm | wasmer | wasmer | `pagefeather site remove ls1220-w1 --edge wasmer --state ~/scratch/ls1220-wasmer/work2/runs/ls1220-w1 --keep-data --json` | 2 | 2 | true | none | member laptop seat | pass |
| r-remove-wrong-confirm | wasmer | wasmer | `pagefeather site remove ls1220-w1 --edge wasmer --state ~/scratch/ls1220-wasmer/work2/runs/ls1220-w1 --keep-data --confirm skyphusion/ls1220-wrong-confirm --json` | 2 | 1 | true | none | member laptop seat | fail |
| r-remove-keep-managed | wasmer | wasmer | `pagefeather site remove ls1220-w1 --edge wasmer --state ~/scratch/ls1220-wasmer/work2/runs/ls1220-w1 --keep-data --confirm skyphusion/ls1220-w1 --json` | 2 | 1 | true | none | member laptop seat | fail |
| c3-restore-w2 | wasmer | wasmer | `pagefeather site restore ls1220-w2 --edge wasmer --state ~/scratch/ls1220-wasmer/work2/runs/ls1220-w2 --from ~/scratch/ls1220-wasmer/work2/w1-backup.tar.gz --from-origin https://ls1220-w1.wasmer.app --json` | 0 | 1 | true | none | member laptop seat | fail |
| c3-resume-w2 | wasmer | wasmer | `pagefeather wasmer resume ~/scratch/ls1220-wasmer/work2/runs/ls1220-w2` | 0 | 0 | n/a | none | member laptop seat | pass |
| c3-check-w2 | wasmer | wasmer | `pagefeather site check ls1220-w2 --edge wasmer --state ~/scratch/ls1220-wasmer/work2/runs/ls1220-w2 --json` | 0 | 0 | true | none | member laptop seat | pass |
| c5-remove-delete-w2 | wasmer | wasmer | `pagefeather site remove ls1220-w2 --edge wasmer --state ~/scratch/ls1220-wasmer/work2/runs/ls1220-w2 --delete-data --confirm skyphusion/ls1220-w2 --json` | 0 | 0 | true | none | member laptop seat | pass |
| c5-remove-delete-w1 | wasmer | wasmer | `pagefeather site remove ls1220-w1 --edge wasmer --state ~/scratch/ls1220-wasmer/work2/runs/ls1220-w1 --delete-data --confirm skyphusion/ls1220-w1 --json` | 0 | 0 | true | none | member laptop seat | pass |

#### Not run (reason)

| Id | Edge | Plan | Verb | Reason |
| --- | --- | --- | --- | --- |
| c2-backup-out | wasmer | wasmer | wasmer backup | the driver tables do not list this Wasmer verb: wasmer update, rollback, backup, restore and resume are not in the command table, and the site form of update, rollback and backup is delete-class and n |
| c2-update | wasmer | wasmer | site update | a candidate run needs add --prepare-only, and the driver refuses --prepare-only off the bunny edge (a Bunny flag needs the bunny edge) |
| c3-stage-w2 | wasmer | wasmer | wasmer resume | the staged restore flow needs add --prepare-only, which the driver refuses off the bunny edge; w2 was added in full instead (c3-add-w2) |
| r-update-no-candidate | wasmer | wasmer | site update | the driver refuses a Wasmer update without its required argument at parse time (cases file refused), and the refusal_probe marker does not cover it |
| r-backup-no-out | wasmer | wasmer | site backup | the driver refuses a Wasmer backup without its required argument at parse time (cases file refused), and the refusal_probe marker does not cover it |
| r-remove-delete-no-confirm | wasmer | wasmer | site remove | a refusal probe remove never takes --delete-data (README #3606), so a delete with no --confirm cannot be sent; --keep-data with no --confirm is run as r-remove-keep-no-confirm |


Measured:

- `site add --db mysql --create wasmer` (two apps), `list`, `check`, `check --diagnose`, `backup`, `wasmer resume`, `site check` and `site remove --delete-data --confirm <owner>/<app>` exit 0.
- Refusals exit 2: an add with no admin email, an add with `--db sqlite`, a remove with no flag and a remove with `--keep-data` and no `--confirm`.
- A remove with a wrong `--confirm` and a remove with a right `--confirm` and `--keep-data` both exit 1, kind `provider`, "Use --discard-database for managed MySQL or --keep-data for external MySQL". The wrong-confirm check was not reached in either row (#3607).
- `site rollback` exits 1 ("no previous verified Wasmer release"): the update candidate could not be made, because the driver refused `--prepare-only` on Wasmer (#3621). For the same reason `site restore` exited 1 ("restore into a fresh prepared or stage-only deployment") and was followed by `wasmer resume`.
- A refusal of `site update` prints the `wasmer add` usage (#3480).

Last-row failures: `c2-rollback`, `r-remove-wrong-confirm`, `r-remove-keep-managed`, `c3-restore-w2`.

### FastEdge

All seven cells are `not_run`.

| Id | Edge | Plan | Command | Expected exit | Exit | Envelope ok | Read-back | Vantage | Status |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |

#### Not run (reason)

| Id | Edge | Plan | Verb | Reason |
| --- | --- | --- | --- | --- |
| fe-add | fastedge | research | add | needs --bridge-config, an existing dedicated MySQL relay and database (0.7.1 help: Supply an existing dedicated relay and database); the estate runs no relay host by design, and the gcore account hold |
| fe-setup | fastedge | research | setup | needs --bridge-config, an existing dedicated MySQL relay and database (0.7.1 help: Supply an existing dedicated relay and database); the estate runs no relay host by design, and the gcore account hold |
| fe-check | fastedge | research | check | needs --bridge-config, an existing dedicated MySQL relay and database (0.7.1 help: Supply an existing dedicated relay and database); the estate runs no relay host by design, and the gcore account hold |
| fe-update | fastedge | research | update | needs --bridge-config, an existing dedicated MySQL relay and database (0.7.1 help: Supply an existing dedicated relay and database); the estate runs no relay host by design, and the gcore account hold |
| fe-rollback | fastedge | research | rollback | needs --bridge-config, an existing dedicated MySQL relay and database (0.7.1 help: Supply an existing dedicated relay and database); the estate runs no relay host by design, and the gcore account hold |
| fe-remove | fastedge | research | remove | needs --bridge-config, an existing dedicated MySQL relay and database (0.7.1 help: Supply an existing dedicated relay and database); the estate runs no relay host by design, and the gcore account hold |
| fe-teardown | fastedge | research | teardown | needs --bridge-config, an existing dedicated MySQL relay and database (0.7.1 help: Supply an existing dedicated relay and database); the estate runs no relay host by design, and the gcore account hold |


Measured: nothing. FastEdge needs `--bridge-config` and an existing dedicated MySQL relay and database. The estate runs no relay host, and the account is on hold (#3465). Refusals of FastEdge verbs print the `fastedge add` usage (#3480, measured without credentials by the lead).

### Defects

"Closed" and "open" are the state of the issue when this file was written (2026-12-20). A closed CLI issue records a fix on `main` after 0.7.1; the 0.7.1 tarball still shows the failure in the rows above.

#### 0.7.1 CLI findings

| Issue | Finding | Lane | State |
| --- | --- | --- | --- |
| #3514 | `auth cloudflare status` with a token in the environment refuses on a false "Wrangler profile" premise | Free, auth | open |
| #3585 | duplicate of #3514, closed (the auth lane measured the same: the message names a profile that was never set) | auth | closed |
| #3586 | `preflight wfp setup` with no `--zone-name` exits 1 (provider), not 2 (usage) | auth | open |
| #3624 | `site status` exits non-zero on a present Free site added with the KV object cache on | Free | open |
| #3515 | an unknown flag on `site add` or `site update` exits 1 kind provider with the worker usage | Free | open |
| #3516 | the Free refusal for `--db mysql` advises `site add --kind wp`, which is not a site flag | Free | open |
| #3517 | `site status` of an absent site says the command wrote no reason | Free | open |
| #3529 | `site restore` onto an existing name names `site add` in its refusal | Free | open |
| #3534 | `site remove --delete-data` leaves R2 and KV behind when a dispatch namespace holds scripts | Paid | closed |
| #3535 | `db create planetscale --preflight` passes, the real create fails on the mTLS certificates scope | Paid | open |
| #3538 | `site remove --delete-data` refuses approach A; no CLI way to delete the PlanetScale database and Hyperdrive it made | Paid | open |
| #3539 | `site add --db mysql` on PlanetScale fails on Workers Paid; `site check` then reads green | Paid | open |
| #3552 | `site remove` with neither data flag should refuse, as the 0.7.1 note promises (not run) | Paid | open |
| #3579 | `azion remove` leaves Workers and Durable Objects no CLI verb deletes | Azion | open |
| #3580 | azion `site` refusals print the `azion setup` usage, not the missing flag | Azion | open |
| #3588 | `site list --edge cloudflare-wfp --json` prints a bare array before the envelope | WfP | open |
| #3589 | `site status` and `site check` are unsupported on cloudflare-wfp, and the help does not say so | WfP | open |
| #3603 | a QStash region the token cannot reach is refused after the Bunny resources exist (exit 3, not 2) | Bunny | open |
| #3605 | a resume after a held storage zone name renames the site away from its Terraform root | Bunny | open |
| #3609 | Upstash object cache keys have no per-site prefix and `remove --delete-data` leaves them | Bunny | open |
| #3607 | wasmer `remove --keep-data` on a managed MySQL site exits 1 and names the old flag | Wasmer | open |
| #3478 | no CLI spelling for the Upstash Redis object cache on cloudflare, cloudflare-wfp, azion, fastedge, wasmer | all | open |
| #3480 | bunny, fastedge, azion and wasmer refusals print the add or setup usage, not the asked verb | Bunny, Azion, Wasmer, FastEdge | open |
| #3527 | scope: PlanetScale is not its own provider; it runs through Cloudflare billing and Hyperdrive | Paid | open |

#### Driver findings (live matrix)

| Issue | Finding | Lane | State |
| --- | --- | --- | --- |
| #3625 | the driver keeps no exit code, stderr or driver sha for a read-back | Free | open |
| #3568 | a case timeout leaves the child process tree running | Azion | open |
| #3582 | the azion entry rule misses two azion labels on one file, a case spelling, a hard link and a copy | Azion | open |
| #3587 | the driver refused `--zone-name` on the wfp reads that need it | WfP | closed |
| #3594 | run the cloudflare-wfp write cells under a CR-cleared SaaS zone (follow-up) | WfP | open |
| #3584 | the driver could not run a bunny write | Bunny | closed |
| #3598 | a bunny delete trusts a run ledger this run did not write | Bunny | open |
| #3599 | account-free cases accepted Cloudflare-only verbs, flags and CF_ names | Bunny | closed |
| #3606 | the driver could not send `site add --edge wasmer --create wasmer` | Wasmer | closed |
| #3614 | the Wasmer run directory was not bound to the site; `expect_exit 2.0`; loopback `--from-origin` | Wasmer | closed |
| #3616 | Wasmer run directory rule, four small gaps | Wasmer | open |
| #3621 | the driver refuses `--prepare-only` on a Wasmer add, so the update candidate and the staged restore cannot run | Wasmer | open |
| #3465 | the FastEdge lane issue | FastEdge | closed |
| #3518 | the driver scrubs short non-secret env values (the `[REDACTED]` cells above) | Free, Paid | open |
| #3519 | a wrong `--confirm` refusal case the driver can run | Free, Paid | open |

### Scope

- These claims hold for what was run: the published `pagefeather` 0.7.1, the rows above, one run per cell (a re-run is shown as its own row), one vantage per lane, one region per account. They are not rates.
- The PlanetScale rows are "PlanetScale through Cloudflare billing and Hyperdrive on Workers Paid". They do not measure PlanetScale on its own (#3527).
- Not measured: the Workers for Platforms write cells (`site add`, `update`, `rollback`, `backup`, `remove`, `hostname add`, `edge setup`, `edge teardown --yes`; see #3594), every FastEdge cell, and every cell in a "Not run (reason)" list above. A not-run cell is not a pass.
- Upstash: the Redis object cache was measured on Bunny only (#3609). The other five edges (cloudflare, cloudflare-wfp, azion, fastedge, wasmer) have no CLI spelling for it in 0.7.1 (#3478). The KV object cache was measured on Free only (#3624).
- Not measured on Free and Paid: the Upstash Redis object cache (no CLI spelling, #3478), a wrong `--confirm` (#3519), and a `site remove` with neither data flag (#3552).
- The 0.7.1 failures are recorded as measured, not as fixed. A closed issue means a fix on `main`, not a change to the published 0.7.1 tarball.

### Teardown

Read back by the lead on 2026-12-20, after the run.

- Every account was read back to its baseline with a names-only inventory diff (lead, 2026-12-20).
- Every ls1220 token was revoked, and the read-back of each answers 1003 (not found).
- The Upstash Redis database was destroyed (0 databases). QStash eu-central-1: 0 schedules, and its token was rolled.
- Bunny: 0 resources. Wasmer: 0 ls1220 apps.
