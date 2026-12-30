# Runbook: the conformance run on every tier

This runbook tells you how to run the official WordPress and WooCommerce test suites against every tier in the README conformance table, and how to publish the result.

There are two ways to run them:

- **The round (the normal way, sprint ca1216, epic #2758).** You dispatch one workflow. Two GitHub Actions workflows do the rest on GitHub-hosted runners. No script on a laptop, no broker process, no seat and no queue is part of a round. Read "The round" below, then sections 11 to 13.
- **A hand run on one box (sections 1 to 10).** For a one-off proof that the round does not cover, for example the stock tier. It uses `tools/box/box.py` and a ledger. A round needs none of it.

If a step is wrong, fix this file in the same PR as the run.

First written for sprint cf1209 (epic #2068, 2026-12-09). The v0.3.0 baseline it replaces is #1558 (stock) and #1682 (Pagefeather).

Status: sections 1 to 10 are complete for sprint cf1209. Its results are the `#2068` rows in `docs/results.md`. The [round results](../results.md) include canaries `cq5a23` on main `3d4f4236` (2026-12-20) and `cq61u7` on `d273d4ba` (2026-12-21). Each result covers the named build, tier and test arms. A canary does not qualify a release.

## The round: dispatch, collect, read the result

### What happens

1. You dispatch `conformance-start` once (`.github/workflows/conformance-start.yml`).
2. START checks the inputs and every secret, writes the open-round marker (#4764), takes the round lock, writes a signed run record to R2, reads the account baseline, runs the offline preflight, and then for each box mints a token, creates the box, opens one firewall rule and releases the box's credentials. It then dispatches COLLECT. Details and refusal codes: section 13.
3. COLLECT (`.github/workflows/conformance-collect.yml`) runs pass after pass until the round is closed. For each box that has ended, it deletes the box token and reads 404, then fetches the output, scans it, scores it and tears the box down. It then hands the rows to a second job that opens the results PR. Details and failure classes: section 12.
4. The results PR waits for the normal merge gate. COLLECT never approves, enables auto-merge or merges.

You give the workflows no credential. Every secret is an environment secret in GitHub (section 11). A box holds no Vultr key, so it cannot end itself: COLLECT ends it (`tests/conformance/round/collect.py`).

### Dispatch START

```
gh workflow run conformance-start.yml --ref main -f sha=<40 hex> -f mode=canary [-f kinds=<comma list>]
```

Dispatch from `main`. The `conformance` environment accepts the `main` branch only. Never dispatch while a round is open (`ROUND_OPEN`).

| Input | Values | Meaning |
| --- | --- | --- |
| `sha` | 40 lowercase hex | The commit under test. It is data: START and COLLECT run the code of `main`, and the sha is cloned on the box only. A commit on the first-parent line of `main` and above `FLOOR_SHA` (`tests/conformance/round/sha.py`) runs at once. A commit above the floor that is not on `main` waits in job `approve` for a reviewer of the `conformance-unmerged` environment. Any other sha is refused by job `gate`. |
| `mode` | `canary`, `round` | `canary` caps each suite arm (`wp`, `wc`, `wc-api`) at 9000 s, 1.34 times the longest arm measured on a full round (wc on w-kind-a, 6694 s; the numbers and their source are in `kinds.py`, `MEASURED_ARM_S`, pagefeather#3320); the upgrade and import arms keep their own bounds. `round` gives each suite arm 14400 s (`ARM_SECS` in `tests/conformance/round/kinds.py`). The form offers exactly these two (a test pins them to the modes `plan.py` accepts, #3049); any other value is `MODE_BAD`. |
| `kinds` | empty, or a comma list | Empty means all nine. A subset keeps the fixed order and the same box names. The nine are `p-approach-a`, `p-paid-dosql`, `p-upgrade-a`, `p-upgrade-paid-dosql`, `w-kind-a`, `w-b-dosql`, `w-site-import`, `w-upgrade-kind-a` and `w-upgrade-b-dosql` (`FIXED` in `kinds.py`). The two b-dosql conformance kinds run the `wp` arm only (section 1). |

### What the account must hold before a round

The test accounts are disposable (Conrad, 2026-12-18). Anything else on them may be wiped. A round needs these residents on the job account, and no others:

- `pf-purge-budget`, the account purge budget Worker. When it is absent, deploy it from `deploy/purge-budget/wrangler.template.toml`. A box job reads it and refuses to make a stack when it does not read as present (`box-job.sh`). A box never creates it, and COLLECT never deletes it.
- The R2 fixture object `wp-test-fixtures/sample-store/20261112-e84daed3e686.sql.gz`. It cannot be made again: its source, `wpref-mysql`, is retired. Never delete the bucket `wp-test-fixtures`.
- The five sprint servers `mr1214p-mysql-1`, `mr1214p-mysql-2`, `mr1214w-mysql-1`, `mr1214w-mysql-2` and `mr1214w-mysql-3`. Make them from `deploy/azure-mysql` (see its README, "A second, separate server").

### Where to read the result

- START: the `conformance-start` run. A refusal shows as a step and a code in the `START (pins first, then every cloud call)` step, and job `notify` opens an issue titled `conformance START refused: <CODE>`. A `gate` failure shows in job `gate`.
- COLLECT: the `conformance-collect` runs. Never re-run an old COLLECT run to get a new pass: a re-run checks out the commit of the old run, so it would judge an open round with an old baseline, old totals and old code. Dispatch a new run. The pass output is the artifact `collect-out` (7 days). A refusal writes a refusal artifact and opens an issue titled `conformance COLLECT refused: secret check` (section 12 lists the others).
- A box that is kept shows as one log line in the COLLECT run: `COLLECT kept <stem> <item>=<CODE> ...`. For a Cloudflare sweep that was not clean it reads `COLLECT kept <stem> cf=CF_NOT_CLEAN detail=<words>`. The words are the fixed baseline refusal words of that pass. They are not saved in the state. A word set that is not in the fixed form reads `other`.
- The rows: the results PR that job `results-pr` opens. It may change only `docs/results.md` and the README block. If an older list in `docs/results/failures/` cannot be read, job `results-pr` prints `collect: README_OLD_LIST_REFUSED <tag>` and still opens the PR, with no name counts from that list; the README check of the PR is then red until a commit on `main` repairs the file AND the README block of the PR is generated again on its branch (merge `main` into the branch, then run `python3 -I tests/ci/readme_conformance.py README.md docs/results.md`). The README check is not red when no table row uses the refused list. The list check (`failure_rows.py --check-repo`) reads every list, so it is red for that file also then (#4731). An EMPTY list file does not make the README check red: it reads as no list. The list check refuses it.
  - Small rounds and the README (#4731, #4793): a canary changes no cell of the table. When it is newer than the table and has a failed name that the pinned baseline does not list, `readme_conformance.py` writes a dated line at the start of the README block: the setup, the passed tests of the total, the count of new names and a link to the names file. The results PR of the canary then changes the README. Do not write or edit that line. It goes when the table holds a result of that setup and suite that is as new. There is no line for a canary of the same day as the table result, or with no name list that adds up to its row.
  - A box whose job failed gets the row `**STOP, box failed: <CODE>.**`, with the counts seen if the arm was counted. The README keeps the earlier result of that tier and says that a later run did not end cleanly, with the reason. The same holds for a row that says `NOT RUN` because of the deadline, the time cap or a stopped canary (#4273). A canary or nightly round changes no cell of the README table (#4731): its rows are in `docs/results.md`, and its failed names are in `docs/results/failures/`. The README comparison shows main: a round on a release stays in `docs/results.md` under its release label, and the README uses it only where no main run measured that tier and suite (#4258).
  - The build cell reads `Release vX.Y.Z` when the commit is the commit of a final release tag, else `Main` (#4218). The job reads the tag list from GitHub. If it cannot, it stops with `API_TAGS` and opens no PR: use "Re-run failed jobs" on that run. Its `collect` job was green, so this repeats `results-pr` and `verdict` and never `collect`. Do this only while the files on `main` did not change (see `BASE_MOVED`).
  - `BASE_MOVED` (#4893): `docs/results.md` or `README.md` changed on `main` after the job made its checkout. `results-pr` opens no PR, because its files would delete the newer lines. A re-run keeps the old checkout, so do not re-run. For a round with a kept copy, wait for the next COLLECT pass or dispatch a new run: it gives the copy again from the new `main`. For a round with no kept copy (`OUTBOX_WRITE`), make the results record by hand.
- When a run that closed a round lost its artifact or a job stopped, do nothing first. The closing pass keeps a signed copy of what it must deliver (`run/<run id>/outbox.json`, before the save that closes the round). Job `delivered` deletes it after a green `results-pr`. While it exists, each later pass with no open round gives it again (code `REDELIVERY`): the word, the issues and the results PR (#4760). A pass that finds a closed round that still holds the lock gives only the copy of that round. Do not dispatch more than one run to speed this up. A second delivery opens no second issue and no second results PR. The rows of a round that is delivered late go above the rows of each newer round in `docs/results.md`, so the README keeps the newer results. The PR body says so. A results PR that is still open when a newer round merges has a conflict: keep its rows above the rows of the newer round. Only issues and PRs that the App opened count; a results PR list that holds only other PRs makes `results-pr` red with `API_PR_AUTHOR`. A new open round delays it until that round closes. The cron is a fallback and can be hours late, so dispatch one `conformance-collect` run when the round is closed and no run is waiting.
  - After 5 more passes each later pass is red with `DELIVERY_GAVE_UP` and asks for the issue `conformance round <tag>: results not delivered`. It does this until a `results-pr` job ends green. Then job `delivered` moves the copy to `run/<run id>/outbox-given-up.json`, and no later pass gives it. Fix the cause of the red `results-pr` job. Then make the issues and the results record by hand from the copy. Put the rows above the rows of each newer round in `docs/results.md`. Job `delivered` holds no HMAC key, so the moved copy is not verified. Take the word from the `verdict` job of a give-up run, never from the moved copy. After the delivery by hand, delete the copy: `run/<run id>/outbox-given-up.json`, or `run/<run id>/outbox.json` when no `results-pr` job ended green.
  - `OUTBOX_WRITE`: the copy (or its count) was not written. The pass delivers as usual and is red. If `results-pr` then fails, read the word as below.
  - `OUTBOX_UNREADABLE`: a copy does not read, does not verify or does not agree with the saved word. COLLECT delivers nothing from it. Each later pass stays red until a person removes the object `run/<run id>/outbox.json`. Remove it only when the record of that round says `closed`, and its issues and results record exist or you made them by hand (read the word as below). If the object was changed, keep a copy of it and open a security report first. A list that cannot be read has no object to remove: the next pass reads it again.
  - `NEWER_UNREAD` (#4893): COLLECT cannot read which rounds are newer than the round of a kept copy. The copy is good: do not remove it. COLLECT delivers nothing from it in this pass, and the next pass reads again. If each pass is red, read the records under `run/` in the results bucket.
  - To read the word by hand: the lines `COLLECT verdict <word>` and `COLLECT verdict source ...` in the job log of the `collect` job; else the key `state.verdict` of the object `run/<run id>/collect.json` in the results bucket. That word counts only together with a closed record (the highest object under `run/<run id>/h/` says `closed`): an open round can hold the `verdict` key after a crash.
  - A round that an older COLLECT closed has no copy, so no pass gives it again.
- "Re-run all jobs" on the run that closed a round is green and proves nothing: the round is closed, so `collect` finds no round.

### Reading a refusal code

A code is a fixed word. It never holds a value, a token id, an account id or a host. A secret appears only as its NAME.

1. Find the code in the tables of section 13 (START) and section 12 (COLLECT).
2. A code that is not in a table: `git grep -n '"<CODE>"' tests/conformance/`. START codes are raised in `start.py`, `plan.py`, `sha.py`, `record.py`, `baseline.py` and `fw.py` under `tests/conformance/round/`. COLLECT codes are in `collect.py`, `classify.py`, `teardown.py`, `cstate.py`, `results.py` and `collect_main.py` in the same directory.
3. Read what state it leaves. A refusal at the steps `inputs`, `pins` or `config` made no cloud call. Any later code can leave a round open: do the open-round duty below.
4. A defect (an issue, and a row "STOP, box failed" (#4079)) is not a flaky box. A transient end gets one re-run on a spare stem, and a second is a defect (`TRANSIENT_REPEAT`).
5. Never use "Re-run job" on a `conformance-start` run. A later attempt keeps the run id, so START refuses it (`START_RERUN`) and its cleanup does nothing ([#4958](https://github.com/skyphusion-labs/pagefeather/issues/4958)). When attempt 1 died and left boxes or tokens behind, COLLECT is the path that removes them: `gh workflow run conformance-collect.yml --ref main`. It sweeps a stem that START minted or created and did not release. A new START is a new dispatch.

### Open round: the lead's duty (threat model MUST 28)

An open round is a record in R2 that is not closed. GitHub can delay or drop a scheduled run. It also disables schedules in a public repo after 60 days with no activity. A broken COLLECT file runs zero jobs. So while a round is open, the lead does this:

1. Read the deadline in the START log: the line `START done: <n> boxes released, deadline <epoch seconds>`. The deadline is the longest box token life plus 7200 s (`DEADLINE_SLACK_S` in `start.py`). On macOS: `date -u -r <epoch seconds>`.
2. Before the deadline plus one hour, check that COLLECT ran since: `gh run list --workflow conformance-collect.yml --limit 5`. COLLECT dispatches itself every 13 minutes while the round is open. The 15-minute cron is a fallback only; GitHub ran it about 10 hours late (#2850).
3. If it did not run, dispatch it: `gh workflow run conformance-collect.yml --ref main`. If it refuses, read the code (section 12), fix the cause, and dispatch again.
4. If COLLECT cannot be made to run, the box tokens still end at their end dates (24 hours at most, MUST 22). A Vultr box keeps billing until it is destroyed, so the lead reads the record, sweeps by hand and releases the lock (`ROUND_OPEN`, section 13). Then the lead deletes the open-round marker of that run (see below).

**The open-round marker** ([#4764](https://github.com/skyphusion-labs/pagefeather/issues/4764)). START writes one object for the round, `run/open/<run id>` in the bucket `pf-conformance-open` on the results account, before it takes the lock. The object holds the run id and the deadline and nothing else. The function that releases `run/LOCK` deletes the marker after the lock reads gone. A monitor outside GitHub Actions reads that bucket only, so it needs no key of the results bucket. Writers of the bucket are the lead and the holders of the results R2 key pair, which covers both buckets: START, and the jobs `collect` and `delivered` of `conformance-collect`. No box and no minted job token can reach it.

- Accepted exception (security review of 2026-12-29, pagefeather#4953): the job `collect` reads box output and also deletes the marker, because it releases the lock. It holds the results key and the record key already, so the marker gives it no new power over the round. `delivered` holds the pair too and never uses it on this bucket.

- The bucket holds one fixed object, `run/canary`. Never delete it.
- A marker that stays after its round closed gives the code `MARKER_DELETE_FAILED` (COLLECT opens an issue; START writes it in its log). It changes no result. Delete `run/open/<run id>` by hand and read it gone.
- A START that stops before it takes the lock can leave a marker with no round. It gives one false alert. Read `run/LOCK`: when the lock is not that run, delete the marker.
- `MARKER_KEPT_LOCK_UNREAD` in a START log: START could not read `run/LOCK`, so it kept its marker. Do the same as in the line above.
- START proves the conditional write of this bucket on the key `run/probe/<run id>` and deletes it. If that delete fails, the object stays outside `run/open/`, which is all the monitor lists. Delete `run/probe/<run id>` by hand.
- After a hand sweep, delete `run/LOCK` first, read it gone, then delete the marker. Never delete the marker while the lock of its run is held.

**The alert.** The check `ROUND.open` of `skyphusion-monitor` reads the bucket every 10 minutes and sends a Telegram alert. It only reads. It is red when a marker is one hour past its deadline or older than `MAX_OPEN_S`, and when it cannot measure.

- An alert for a run that is past its deadline: do the open-round duty above for that run.
- `could not measure` is not "no open round". Until it is green again, the duty above is the only watch. Read the code in the alert. A read code with `403` can be the read token at its end date: rotate it (section 11.2). `CANARY_MISSING`: put the object `run/canary` again. `MARKER_BODY_BAD` or `MARKER_KEY_BAD`: the round did not write that object; find out who did, then delete it.
- `/health` of the monitor shows `watch`: the verdict and the number of markers. It shows `1` while a round is open and `0` after COLLECT closed the round.

Limits: A check runs every 10 minutes, and it is red only after the third failed read in a row. Until then it shows the last verdict. After failed reads, a marker past its time can show up to about 30 minutes late. The alert sees only the markers. It does not read the lock or the record. If START stops writing markers, the check stays green. A holder of the write key can hide a round by a delete.

### Book and free the window

The window issue is #4039 (it is closed; comments and labels still work). The comment says who has the window and until when. The **label** `window-booked` on that issue is what the nightly reads. It never reads comment text: anyone can comment in a public repository.

    gh issue edit 4039 --repo skyphusion-labs/pagefeather --add-label window-booked      # book: with the window comment
    gh issue edit 4039 --repo skyphusion-labs/pagefeather --remove-label window-booked   # free: with the end note

The nightly asks only "is the label set", not from when to when. So set it before the first hour of the night (22:00 UTC) whose round could still hold the lock when your window starts. A forgotten label skips each night; the watch names each such night. The label must exist in the repository. If it does not, the nightly is red (`UNREADABLE label`) and starts nothing. To make it: `gh label create window-booked --repo skyphusion-labs/pagefeather --description "A conformance window is booked: the nightly skips"`.

### The nightly round

`conformance-nightly` (cron each hour, at minute 17 UTC) dispatches `conformance-start` on `main` with `mode=canary` and `kinds=p-approach-a,w-b-dosql`. START keeps its gates and its lock. A scheduled run starts a round only from 22:00 to 05:00 UTC, **one start for each night**; every other hour ends green and does nothing. A night is named by the UTC date on which its window opens: 01:00 UTC on the 28th belongs to the night of the 27th. A START that failed or was refused by the lock is still that night's start. A hand dispatch of the nightly in the window counts as the night's start too. A START that a person dispatches does not.

One night is at most 4 boxes and 108000 box seconds (160320 with the repeat runs of #4732). The normal end of a round is 28058 s after its start (a measured canary plus the time limits of the repeat runs; no nightly round is measured yet), so a start at 05:00 UTC ends before 12:48 UTC. The longest planned lock is 13 h 15 min, 18 h 42 min with the repeat runs, counted from when START takes the lock. It can end after 13:00 UTC on a night when a box hangs; a START that meets the lock is refused and harms nothing. Only a COLLECT pass after the deadline frees the lock, and a kept teardown item holds it longer.

Before a candidate round in the morning, check that the lock is free: `gh run list --workflow conformance-collect.yml --limit 5`, then read the deadline in the START log of the nightly round (the open-round duty above). Check too that the baseline owes no round and that no results PR of a full round is open ([Which rounds the baseline pins](#which-rounds-the-baseline-pins-4810)).

**Delivery delay (measured 2026-12-26).** The scheduler delivered the daily crons of this repository 5.5 to 10.7 h late, 21 of 21 runs. That is why the cron runs each hour (#4765): no single cron line can hit a window. After the arm, see one scheduled run start inside the window.

**An hourly cron is not delivered each hour.** The `*/15` cron of `conformance-collect` had gaps of 2.7 to 9.5 h, median 5.0 h (read 2026-12-26). A night can get one or two nightly runs, or none. A skip is tried again only by the next delivered run. The watch names a night that got no start. It does not see a merge that lands after the last delivered run of a night said `MAIN_NOT_MOVED`; the next night starts on it.

**The schedule is off** (`ARMED = False` in `tests/conformance/round/nightly.py`). Turn it on with a PR of its own only. That PR is the blocked merge of modified SM-24. It changes a security surface, so it needs an ernst review, and it must change the test that pins `ARMED` as `False`. Merge it only when all of these are true: the verdict by test name (#4658 part 1) is on `main`; an alert from outside GitHub Actions on a round past its deadline was seen to fire (modified SM-24, not built yet: #4764); the watch below was seen to work live; a START dispatched while a round was open was refused by START's lock; and a scheduled run was seen with `NOT_ARMED` (the hours are checked first, so this shows that GitHub delivered it inside them). Its body cites the run ids of the live checks, and gives the number of scheduled runs that were delivered inside the window in each night so far (the `NOT_ARMED` runs). In that PR, judge the result of a night by the verdict word of the round, not by the row states of the run files. After that PR merges, see one scheduled run show `start (START)`. A hand run works now: `gh workflow run conformance-nightly.yml --ref main`.

The run summary says `start` or `skip` with a code. A skip is a green run, and the job shows one step `skip: <code>`.

| Code | Meaning |
|---|---|
| `NOT_ARMED` | scheduled run while the schedule is off |
| `NOT_MAIN` | not a run on `main` |
| `OUT_OF_HOURS` | GitHub delivered the scheduled run outside 22:00 to 05:00 UTC |
| `STARTED_TONIGHT` | this night has its start |
| `WINDOW_BOOKED` | the label is set on #4039 |
| `ROUND_BUSY` | a START or COLLECT run has not ended |
| `MAIN_NOT_MOVED` | since the last nightly start with a full result (of the 10 newest), `main` changed only in result files (`docs/results.md`, `README.md`, the latency and failing-test run files) |
| `RERUN` | a re-run of a scheduled run. It keeps the old commit, so it never starts. Use a hand run |
| `UNREADABLE <what>` | a state could not be read: red run, nothing started |

A START that the round lock refuses opens or comments the one issue `conformance START refused: <code>`.

`conformance-nightly-watch` (cron 13:47 UTC) opens or comments one issue `conformance nightly: <code>`, one for each code it finds:

| Code | Meaning |
|---|---|
| `NO_NIGHTLY_RUN` | no scheduled run in 26 h |
| `NIGHTLY_RUN_RED` | a scheduled run since the oldest night looked at is red, or one has not ended after 2 h. The issue names each run, `[run <id>]` |
| `NO_START` | a night ended with no start, and its newest run (not counting `OUT_OF_HOURS`) did not say `MAIN_NOT_MOVED`. The issue gives the skip codes of the night, or `NO_RUN` |
| `NO_RESULT` | a night has its start and no canary run files of that commit hold every suite arm of both kinds as `READ` with no unreadable name and every latency row as `MEASURED`, on `main` or on an open results PR. A round is not judged while its longest planned lock can still be held |

The watch looks at the last 3 nights that ended (a night ends for the watch at 06:00 UTC). It names each night (`[night <date>]`) and each red run (`[run <id>]`) one time, also when a person closed the issue; later watch runs stay red with no new comment. Its scheduled run is silent while the nightly is off. To see it work: `gh workflow run conformance-nightly-watch.yml --ref main`. Before the first scheduled nightly run it must end red and open `conformance nightly: NO_NIGHTLY_RUN`. While the schedule is off, the nights that have ended are named as `NO_START` with `NOT_ARMED` or `OUT_OF_HOURS`. Close the issue it opens.

Limit: the watch runs on GitHub Actions, like the nightly and COLLECT. An Actions outage stops all of them. It does not replace the lead's duty above.

### Reading a round's state for a defect's cause

A refusal code tells you the class. The cause is often in the round's state: `run/<id>/collect.json` in the results bucket. The lead reads it with `pf-round-state <tag>` (fleet-chezmoi#2982). The command makes a short-lived token with only R2 read on the results bucket, and deletes it when the command ends. (An R2 token cannot be scoped to a key prefix, so it can read the whole bucket.) Read the state before you guess. The token is read only, so the command cannot change or delete the state. If it cannot read (`CSTATE_UNREADABLE`, section 12), say so; an unread state is not an empty one.

A refused box create is step `create`, code `BOX_CREATE_FAILED`. The detail is `instance-http-<status>-<word>`, then `-<outcome>` when the cleanup was not clean, then the box. `tools/box/README.md` gives the words and the outcomes. The START log line `CREATE_RETRIED box=<box> first=<code>` means that the first create of a box was refused and it was tried one more time. For the outcome `unknown`, `list-unreadable` or `instance-kept`, check Vultr for the label of the box after the teardown: an instance can appear later. The teardown keeps the firewall group of such a box. COLLECT writes down when it first saw the group, and deletes the group 30 minutes later (item code `VULTR_GROUP_YOUNG`; this does not use a retry and does not halt the account).

### Reading a box's own lines (pf-box-log, epic #3327)

A box streams its own fixed-form job-log lines to the Worker `pf-box-log`. The Worker writes them into Workers Logs on the conformance paid account `32ce15b8` (never production). The lead reads them by stem, while the box runs and after it is destroyed:

    python3 -I tests/conformance/round/boxlog.py read --stem <stem> --last 50

Put the lead reader token `lead-boxlog-read` in `CF_OBS_READ_TOKEN_LEAD` in the environment first (never on the command line). Run it from a clone at `origin/main`. Exit codes, limits and the token pin are in `tests/conformance/round/README.md`.

- **What streams:** only lines that the job writes for the stream: the step lines, `job FAILED` or `job STORE FAILED` with its reason, one heartbeat (`hb <n>`) per minute of an arm, and the counters line `boxlog: sent=<n> dropped=<n> withheld=<n> ...` when the box ends. Each line passes `contract.line_ok` (1 to 240 printable ASCII bytes, no `@`, `#`, backtick or `::`, no run of 32 or more token characters). The box withholds any line that fails, and the reader shows `[withheld: long token]`.
- **What never streams:** raw Playwright, seed, WordPress or PHP output, secrets, and test results. A line is never an input to a verdict.
- **A failed stream never fails a box.** The shipper drops lines and counts them. It never changes the job's exit code.
- **Retention:** 7 days (the Workers Logs maximum; epic #3327 "Retention", its MUST 25 of 7 days or less, not the TM-CA1216 MUST 25 on log content; the Worker says so in `tests/conformance/boxlog/worker/src/index.js`). The KV bearer of a stem ends in 24 hours at most.
- **COLLECT and the stream:** COLLECT uses a streamed line only as the end `line` of a box that ended with no line (`collect._stream_fill`). It reads only after the box token is revoked and the KV key reads 404 in the same pass, else it writes `STREAM_WITHHELD`. In a canary, `_canary_abort` gives every unfinished box the end `aborted` with a line, so no stream fill runs for those boxes.
- **Measured (2026-12-20, pf#3326):** every event of `pf-box-log` in the 7 days before 15:48Z, the stream's first day: 6 rounds (`cqtwl5`, `cq254b`, `cqm5vm`, `cqggtp`, `cq1t5b`, and `cq0c5b` while it still ran), 18 boxes, 1,423 lines, 1,036 requests, 0 events of another kind (`invocation_logs = false`). Lines per box: 33 to 205, median 51. A box sends about 30 step lines, then 1.4 to 2 lines per minute while it runs (the `hb` heartbeat plus steps): the two longest boxes sent 204 and 205 lines in 141 and 146 minutes. Lines per round: 33 (1 box) to 586 (4 boxes, `cq0c5b`, not ended). Billed size: 831 bytes per event on average, 1,028 at most, 1.18 MB in all. A cut box read back by stem 45 s after the delete (`cqm5vm`), and COLLECT filled a lost box's end line from the stream (`cq1t5b`, #3546). Method: the telemetry query API with `lead-boxlog-read` (`view: calculations`, count grouped by `stem`, and `view: events`, limit 2000, summing `$metadata.eventSize` and counting distinct `$metadata.requestId`).
- **Cost:** about $0. Workers Logs bills by GB ingested (https://developers.cloudflare.com/observability/pricing/, rates from 2026-12-01): Workers Paid includes 50 GB of ingestion and 10 GB-month of storage per billing cycle, then $0.25 per GB and $0.10 per GB-month. Requests are Workers Standard: 10 million per month included, then $0.30 per million (https://developers.cloudflare.com/workers/platform/pricing/); each POST makes 1 KV read of 10 million included (https://developers.cloudflare.com/kv/platform/pricing/). Per round, measured: at most 586 events, 0.5 MB, and fewer requests than lines (a POST carries 1 to 50 lines). Per month, worst case: the round lock lets one round run at a time, so 4 boxes (the most in any measured round; more boxes scale it linearly) streaming 2 lines per minute every minute of a 30-day month is 345,600 lines, about 0.29 GB ingested (0.07 GB-month stored) and 345,600 requests and KV reads at most. That is under 1% of the ingestion allowance and under 4% of the request and KV allowances. These allowances are shared by every Worker on `32ce15b8`, so a round's own Workers count against them too. The hard ceiling per stem is `BYTE_CEILING_24H` in `tests/conformance/boxlog/worker/README.md`.
- **Billing alert:** policy `609b71bc` on `32ce15b8` emails at $2 of usage spend in a cycle, before the $10 default. It counts all usage on the account, and Cloudflare computes it once a day, so it fires the next day.
- **Limits:** a hard kill can lose up to 5 s of lines (`FLUSH_SECONDS`). A revoked KV bearer can still post for up to 60 s (KV cache). The field names of the query answer are proven by live reads on `cqm5vm`.
- **Deploy token (pf#3562):** the job deploys with `versions upload` then `versions deploy <id>@100%`, not `wrangler deploy`, and first sets the Worker's own workers.dev state to on with no version previews (`preview_urls = false`). This lets the token be `conformance-boxlog-deploy-v4`: `Individual Workers Editor` on `pf-box-log` only, plus a `deny` of `Workers Observability Read` on the account. It ends 2027-01-18 (TM-CA1216 MUST 8). Measured with v4 itself on 2026-12-20: 200 on the settings, content, deployments and subdomain of `pf-box-log`; its script list shows `pf-box-log` only; 403 on the telemetry query (the deny: Editor alone reads the Worker's own logs, which are the box lines), on the account subdomain, on another Worker's settings and secrets, on creating a Worker and on another Worker's subdomain; 401 on KV. Limits: Editor can still open a live tail of `pf-box-log` (a deny of `Workers Tail Read` does not stop it, measured on a throwaway copy), so a holder of this token can watch box lines while a tail is open. Editor cannot create a Worker: the resource is the Worker's tag, so if `pf-box-log` is ever deleted and made again, every deploy reads `failed` (`BOXLOG_DEPLOY_FAILED:subdomain`, the same code as an expired token) until the lead mints a token for the new tag. START then prints `BOXLOG_DEPLOY_FAILED: no box gets a log stream this round` and boxes stream nothing; the round itself is not changed (N4).

### Rotating a resident conformance token (pf#3604)

A round pins the id of every token of the job account in its baseline. Rotating a resident conformance token (`conformance-boxlog-deploy`, `-kv`, `-read`, `lead-boxlog-read`, with or without a `-vN` suffix) while a round is open leaves that baseline stale: the old id is missing, the new one is `left`, and COLLECT holds the round at `CF_NOT_CLEAN` until `KEPT_PAST_LIMIT`. Round cq0c5b was held that way.

**The guard.** Before ANY mint or delete of a resident token, run, joined with `&&` to the step it guards:

```
ROUND_READ_TOKEN=<a token with Workers R2 Storage Read on the results account> python3 -I tests/conformance/round/rotation_guard.py && <the mint or delete>
```

Exit 0 means the results bucket was read whole and holds no `run/LOCK`: rotate. Exit 3 prints `ROTATION_REFUSED_LOCK_HELD`: a round is open, do not rotate; wait for it to close. Exit 4 prints `ROTATION_REFUSED_UNREADABLE`: the lock could not be read (no token, a bad answer, a partial page), which is never treated as free. The guard lives here, in this runbook step, and in `tests/conformance/round/rotation_guard.py` (tested by `rotation_test.py`, which also fails if this section stops naming it).

**If a round is already held by a rotation.** The lead makes a signed input for that run:

1. Get the policy hash of the new token from the live account token list: `python3 -I tests/conformance/round/rotation.py hash <new_id> < <the account token list answer>` (it prints the same hash the broker compares each pass). Write `tests/conformance/round/rotations/<run_id>.json` with exactly `{"kind":"tokens","new_id":"<32 hex>","new_policies_sha256":"<64 hex>","old_id":"<32 hex>","run_id":"<run_id>","v":1}`.
2. Sign the exact bytes: `ssh-keygen -Y sign -f /Users/conrad/.ssh/id_ed25519.mackaye -n pf-conformance-rotation tests/conformance/round/rotations/<run_id>.json`. This writes `<run_id>.json.sig` beside it. The key is the lead commit signing key; its public half is pinned in `tests/conformance/round/rotation_signers`.
3. Merge both files to main through a PR. The next COLLECT pass reads them.

COLLECT accepts the pair only when ALL hold, each pass, against the live account: the file is signed by a key in `rotation_signers`; it is for this run; the kind is `tokens`; the old id is in the round baseline and absent from the live token list (the method: the whole readable list has no such id); the new id is live, is not in the baseline, carries a name in the pinned list in `broker.RESIDENT_TOKEN_NAMES` (read from repo code, never from the input), and its policies hash equals `new_policies_sha256` in the signed pair (compared every pass: a policy change after the signature holds the round again). The broker also checks the run id and that `v` is the integer 1; the signed reader refuses a repeated JSON key. Any other difference still holds the round. A refused input is ignored with one fixed line (`ROTATION_UNSIGNED`, `ROTATION_BAD` or `ROTATION_RUN`) and the round holds as before. The accepted pair is logged as `token-rotation <old id8> <new id8>`.

Limits. The signed input does not compare the new token's policies with the old one's: a rotation can change permissions on purpose (pf#3562), and the lead's signature vouches for the pair and the hash of the new token's policies. One pair covers one rotation: a round held by two rotated tokens is not released by one file (pf#3612; rotate once per round, or wait for the round to close). The trust root is the main branch, not only the key: `rotation_signers` sits in this repository beside the pairs, so a PR that touches `rotation_signers` needs the same care as a pair; review it as a change of who may release a round (pf#3613). The guard is a command and an order, not an enforcement: a hand `curl` delete of a token is not bound by this repository, so the runbook order is the control. The guard reads the lock once; a round that starts a moment later is not seen.

### Limits of the round

- The fakes prove the decision path, not the shipped artifact. They cannot show the R2 conditional PUT answer, the Azure firewall calls, the GitHub OIDC exchange or the Vultr API shapes. Check the run evidence for each live dependency.
- A round holds one lock at a time (MUST 26). A queued run can replace an older pending run in the same concurrency group, so re-dispatch if a dispatch seems lost.
- No rotation date is in this repository. The end date of each token is in the lead's ledger and the CR issue of the sprint.

## 1. The tiers and the arms

Sections 1 to 10 serve both ways of running. Sections 2 to 10 are the by-hand path on one box. The round does its own ledger, tokens and teardown in code.

A **tier** is one way to run a site. An **arm** is one test suite on one tier.

| Tier | What it is | Job | `SITE_KIND` | `PF_TIER` |
| --- | --- | --- | --- | --- |
| stock | Stock wp-env in Docker at the same pins. No Pagefeather. The reference. | `tools/box/jobs/cf1209-stock/job.sh` | n/a | see section 6 |
| WfP b-dosql | `deploy/wfp/site add`, the built-in database | `tests/conformance/box-job.sh` | `b-dosql` | `WfP` |
| WfP kind a | `deploy/wfp/site add --kind a`, MySQL through Hyperdrive | `tests/conformance/box-job.sh` | `a` | `Hyperdrive` |
| approach A | `deploy/deploy.sh VARIANT=a MYSQL=external`, a standalone Worker | `tests/conformance/box-job.sh` | `approach-a` | `Hyperdrive` |

The arms are `wp` (wordpress-develop e2e), `wc` (WooCommerce e2e) and `wc-api` (WooCommerce API tests). The pins are in `tests/conformance/pins.env`. The exclude lists are in `tests/conformance/exclude/`. Expected test totals: `wp` 118, `wc` 230, `wc-api` 210 on stock and the Hyperdrive tiers and 239 on b-dosql (BL1681-ANSWER, #5068). Without exclude rows `wc-api` has 244 tests. Four rows apply on every tier (240 tests). The `[Hyperdrive]` row removes 30 more (210). The `[WfP]` and `[Paid DO]` rows remove one more (239).

**b-dosql runs the `wp` arm only in the automated round (Conrad, 2026-12-18; pagefeather#2990).** The two b-dosql conf kinds, `p-paid-dosql` and `w-b-dosql` in `tests/conformance/round/kinds.py`, plan `ARMS=wp`, so the round makes no `wc` or `wc-api` row for them and their results PR rows are the `wp` row only (never a fail cell). b-dosql is WordPress only until the write-loss defects are fixed (#1572, #1022). The upgrade kinds are unchanged. `box-job.sh` still accepts `SITE_KIND=b-dosql` and `paid-dosql` with `ARMS="wc wc-api"`. The write-loss fix is measured by a dispatched box-job run of that form on b-dosql, per #1572, before the round adds the arms back.

## 2. Accounts: where each tier may run

- Test sites run ONLY on the paid test account `32ce15b8` (WfP and Hyperdrive) or the free test account `b7fc7545` (R2 for results).
- NEVER the production account `fabcb25d`. NEVER the production site map `wp-wfp-sites` (KV `6b50a17e`, it serves ggc.sh). #2067 records a test site that landed there.
- The box job refuses any account that is not on its test list, and the production site map, before any API call (#2069, #2072).
- Do not use the Pro test zone `pftest-75dlo.site` while #2048 holds it.

Before the first write, read the account back with a short read token (section 4) and record the result in the ledger: namespaces, scripts, KV, Hyperdrive, R2, D1, tokens.

## 3. The ledger and the names

- Keep a ledger file for the sprint. Declare every name BEFORE you create it. Teardown deletes only declared names, each by exact name, each with a read-back.
- Use the sprint tag in every name (`cf1209da`, `cf1209-wfp`, ...).
- The WfP stack on a shared test account needs its own names. Set `NAMESPACE`, `WFP_OUTBOUND`, `WFP_SITEMAP_TITLE` and `WFP_STATE_BUCKET` (#2072). Never use `wp-wfp`, `wp-wfp-sites`, `wp-dispatch` or `wp-wfp-outbound`: another sprint's teardown deletes those by exact name on the same account.
- A sprint that shares the account (for example the npx exit proof) may refuse to start while any WfP namespace exists. Agree a window with it, and create your stack outside its window.
- **One account holds one round or one hand run, never both** (#4771). A separate database server is not enough: a round reads every box token, bucket and site that a hand run makes in the job account as `left`, holds at `CF_NOT_CLEAN`, opens an issue after its try limit, and cannot close until the other run is removed. A hand run makes its stacks, tokens and databases before its box, so read the lock BEFORE the first one, joined with `&&` to that step:

  ```
  ROUND_READ_TOKEN=<a token with Workers R2 Storage Read on the results account> python3 -I tests/conformance/round/rotation_guard.py && <the first step of the hand run>
  ```

  It is the reader of the token rotation step, so its refusal words start with `ROTATION_REFUSED`. Exit 0 is the only go. Mint and delete that token as section 4 says. It can read every object on the results account, so give it an expiry of 30 minutes. It must be valid when `box.py create` runs and until `box.py release` returns; if the release comes later, mint a new one for it.
- `tools/box/box.py` reads the lock again at `create` and at `release` of a conformance run (`ROUND_READ_TOKEN` in its environment). A run is a conformance run when a creds file handed to `box.py` (`BOX_CREDS_FILE`, or the file of `release`) holds the job account id (under any key), or its job, prep or untrusted script is `box-job.sh` or names that account. So every `box-job.sh` run is treated as a run in the round's account, whatever account its creds name. A held lock prints `ROUND_GUARD_REFUSED_OPEN` (exit 3). A lock that cannot be read prints `ROUND_GUARD_REFUSED_UNREADABLE` (exit 4). No lock prints `ROUND_GUARD free`. Other runs read nothing and need no token. To go on past a held lock, add `--despite-open-round "<reason>"`; past a lock that cannot be read, add `--despite-unreadable-lock "<reason>"`. Each covers its own refusal only. The flag prints `ROUND_GUARD_BYPASSED_...` and appends that line to `round-guard-bypass.log` in the box state directory.
- **On a refusal, do not only wait.** A round cannot close while the job account holds what your hand run made (stack, tokens, databases), so remove those first. A refusal at `release` means the box is already up and bills: run `box.py destroy <run>`. Then wait for the round to close.
- A round's own boxes pass: their run name is a round stem (`cqXXXXp-bNN` or `cqXXXXw-bNN`) and `BOX_RUN_MUST_CONTAIN` is that round's tag, as the broker sets them. Never give a hand run such a name. Limits: the check is against a mistake, not an enforcement; it reads the lock once, so a round that starts a moment later is not seen; it does not see a token, bucket or site made outside `box.py`; a `--creds` or `--creds-late` run with no `BOX_CREDS_FILE` and a job that names no account is seen at `release` only.

## 4. Tokens (mint, use, delete, read back)

- Mint each token for one job, with the least groups and a short expiry. Record the id, name, groups and expiry in the ledger. Never print the value.
- Account tokens on `32ce15b8`: mint with the account mint token (`POST /accounts/<id>/tokens`).
- User tokens for `b7fc7545` (R2 results bucket and its S3 key): mint with the user mint token (`POST /user/tokens`, resource `com.cloudflare.api.account.<id>`). The S3 key id is the token id; the secret is the SHA-256 of the value.
- Delete: `DELETE .../tokens/<id>` must answer 200, then `GET .../tokens/<id>` must answer 404. Record both codes. Remove the local file.

## 5. The box

- `tools/box/box.py create <run> <job>`, `status`, `fetch <run> <dir>`, `destroy <run>` (`tools/box/README.md`). A run name is never reused.
- Set `BOX_OUTPUTS` in the SAME shell for `fetch` as for `create` (`out.tgz STOP.txt?`). Without it, `fetch` gets only `box.log`.
- A status watcher must match whole lines: `done True` or `FAILED True`. The status output always holds the words `done` and `FAILED`, so a substring match fires at once.
- Bound every wait. A watcher exits on its own and notifies the lead.
- `destroy` must read back `instance_left False` and `firewall_left False`.

## 6. The stock tier

- No credentials. The box only PUTs results to presigned URLs.
- Run the suites as the non-root user `pf`, never as root. As root, WP-CLI refuses to run ("YIKES! ... running this as root") and wp-env cannot write the checkout (run 1, below).
- Give the user's uid to wordpress-develop's containers as `PHP_FPM_UID` and `PHP_FPM_GID`. If you do not, the containers cannot write `wp-config.php` in the checkout (run 2, below).
- Run wc-api with `PF_TIER=Hyperdrive`, as #1558's `runner.py --tier Hyperdrive` did, so the `[Hyperdrive]` exclude row applies. If you do not, wc-api runs 240 tests, not 210 (run 2 showed this with the older totals, 244 and 214).
- A stock wc-api baseline needs no box: run the `wp-stock-baseline` workflow with `suite` = `wc-api`. It sets `PF_TIER=Hyperdrive`. `woo_version` puts a release package of WooCommerce under the tests of `WC_SHA`, and `object_cache` = `persistent` adds a Redis drop-in. The run is red if the web server does not show the version and the cache that you asked for (#5068).
- Use Node 24 for every arm, as `box-job.sh` does. Under Node 20 (the `.nvmrc`), the wp arm's Playwright config fails with an ESM import error (run 3).
- On a wp-arm failure, the job saves the container logs in its outputs.
- A valid stock result for one arm can come from a different run than another arm. cf1209 took wc and wc-api from run 3 and wp from run 4.

## 7. The Pagefeather tiers

1. **Stack.** Run `deploy/wfp/up.sh` with `SITES=none` and the sprint's own names (`NAMESPACE`, `WFP_OUTBOUND`, `WFP_SITEMAP_TITLE`, `WFP_PROBE=wp-wfp-probe-<stack>`, `WFP_STATE_BUCKET`, `WFP_STATE=r2`, every `WFP_SAAS_*` unset). Start it only when the 1-minute load is below 8: the local file-trace probe fails on a loaded laptop. `up.sh` also deploys account-wide names that have no override: `pf-purge-budget`, `wp-cacheprobe` and `wp-cacheprobe-direct`. Declare them in the ledger, and agree them with any sprint that shares the account.
2. **Databases.** Make one PlanetScale database per MySQL site (`us-east`, PS-10, billed through Cloudflare) with a service token that can only create databases. That token gets a full grant on each database it makes. Put the Worker in the same region (`PLACEMENT=aws:us-east-1`).
   **Azure (az1212, pagefeather#2309).** To run the MySQL tiers on the shared Azure MySQL server, set `MYSQL_PROVIDER=azure` at the top of the job script text (it is not a secret; the default is `planetscale`). Any other value is refused in the preflight. Then:
   - `MYSQL_HOST` is `<server>.mysql.database.azure.com`. The preflight refuses any other host.
   - Make one database per arm, named `<SITE_TAG><x>`, and one least-privilege MySQL user per database. Each user has grants on its own database only, and the grants include `TRIGGER` (the versions cache needs triggers). The user name is 1 to 32 characters of `A-Za-z0-9_`. It must not be the database name. `pfadmin`, `azure_superuser` and `root` are refused: the admin login never goes to a box.
   - TLS is required. The `mysql` client checks the server certificate (`VERIFY_IDENTITY`).
   - For `WP_STORE=preloaded`, load the store from the laptop (see [sample-store-into-throwaway-mysql.md](../engineering/sample-store-into-throwaway-mysql.md)) before the box.
   - The job sets `HYPERDRIVE_PROVIDER=azure`. Azure has triggers, so `OBJECT_CACHE_VERSIONS` stays on. The preflight output and `conditions.txt` name the provider and say the versions cache is expected on. On PlanetScale it is off.
   - The lead drops the databases and users after the run, as with PlanetScale. The job never makes or drops them.
3. **The sample store, on its OWN site.** The wp row runs on a CLEAN WordPress: its own site (`<SITE_TAG>a`), a fresh database installed by the build, no dump, no WooCommerce data, and no other arm ever touches it (pagefeather#3512; the point of the wp suite is baseline WordPress compatibility, not latency). The real sample store lives on a fourth site, the STORE site (`<SITE_TAG>d`, `MYSQL_DATABASE_STORE`), which the box adds only for a job that names `serial`, `cache`, or `latency`. The latency arm ALWAYS measures this site, on every tier; it never measures the wp, wc or wc-api site, which are compatibility sites (pagefeather#3555). On kind a and approach A, preload the sample store into the STORE database with the `mysql` client BEFORE the box, then run the box with `WP_STORE=preloaded`. Prepare the store with the site's own origin. On kind a that origin is `https://wp-<site>.<subdomain>.workers.dev`; on approach A it is `https://<site>.<subdomain>.workers.dev`. Read back 52 tables and 2,609 products. The job's own loader on kind a races the site's cron (#1829).
4. **The run token.** Mint it with an expiry more than `BUDGET` seconds ahead (the job refuses with exit 18 when it expires within 115,200 s). Release the credentials to the box (`box.py release`) and check `head_after 404`.
5. **Public identifiers.** `box.py create` refuses a job whose text holds a credentials-file value (`SecretInUserData`). The database names equal the site names, so pass `BOX_PUBLIC_KEYS="CLOUDFLARE_ACCOUNT_ID PLACEMENT MYSQL_DATABASE_WP MYSQL_DATABASE_WC MYSQL_DATABASE_WCAPI"`. Users and passwords stay checked.
6. **Runs.** One box per tier, all arms on one box. Watch it with a bounded watcher, then `fetch` and `destroy` in the same script. Write `destroy` into that script and read back `instance_left False`; cf1209 found two boxes still running hours after their fetch.
7. **Repeats.** A run that did not reach its suite is no result. Repeat it on a new box with a new run name. Record each attempt.
8. **The serial arm and the DB wait mode (approach A only, pq1210 #2100, #2112).** `ARMS` may name `serial` (it needs `WP_STORE=preloaded`; the preflight refuses it elsewhere). It runs on the STORE site (never the clean wp site; pagefeather#3512) after the preloaded store is ready, and AFTER the wp, wc and wc-api arms (the store arms run last, so a store failure never stands in front of a suite row): `tests/conformance/serial-flow.py` logs in as the site admin, then `SERIAL_ROUNDS` rounds (default 10, 1 to 50) of the wp arm's slow flows (dashboard, Quick Draft, post list, trash, post-new, REST draft save and delete), one request at a time, 300 ms of sleep before each, no asset fetch, no redirect followed. It ships `serial.csv.txt` (`round,step,method,path,status,wall_ms`; no query, no nonce, cookie, body or password; `.txt` because the output allowlist takes `.log`, `.json` and `.txt` only). A step with an unexpected status fails the STORE part of the job (exit 26, `STORE_FAILED`; the wp, wc and wc-api rows stand) and names the step in `conditions.txt`. `DB_CLOCK_TICK` (the var name is kept; it turns on the DB wait mode: each statement's wait, a histogram and in-flight counts on the perf line, no timer and no CPU or round-trip split; unset, `on` or `off`; anything else, or any other tier, is refused before any API call) is exported to `deploy/deploy.sh` for every site the job adds, and recorded in `conditions.txt`; the deploy-side gate that reads it is #2099. The job log and `conditions.txt` give the UTC window of the serial arm and of the wp arm: join Workers Logs by those windows. The serial arm leaves its quick drafts in the trash of the throwaway site.

## 8. Merge-queue watcher

- Read queue state with GraphQL: `repository(owner:"skyphusion-labs",name:"pagefeather"){pullRequest(number:N){state isInMergeQueue mergeQueueEntry{state position}}}`.
- Read why a PR left the queue from `timelineItems(itemTypes:[REMOVED_FROM_MERGE_QUEUE_EVENT]){nodes{... on RemovedFromMergeQueueEvent{reason}}}`.
- `gh pr view --json isInMergeQueue` does not exist and errors. Never mask a poll's exit code.

## 9. Teardown

Do it in this order. Read back each step.
1. Boxes: `box.py destroy <run>` for every run in the ledger. Then list the Vultr instances and firewall groups, and check that no `pfbox-<sprint>` label is left.
2. Stack: `deploy/wfp/down.sh` with the same environment as `up.sh`. Each name must answer API 404. `down.sh` also removes the account-wide probe Workers and `pf-purge-budget`.
3. R2 buckets on the test account (the state bucket, `wp-test-fixtures`): empty each one, then `DELETE` it, then `GET` must answer 404.
4. Tokens on the test account: `DELETE`, then `GET` must answer 404. A deleted run token must get 401.
5. Tell any sprint that shares the account that your window has ended, and list what you deleted.
6. PlanetScale: `pscale database delete` with the create token. The token then loses its read, so read back with an org-level token (`database list` empty, or the names absent). Delete the service token through the API (`DELETE /v1/organizations/<org>/service-tokens/<id>`, 204, then `GET` 404); the CLI refuses this when it is logged in with a service token.
7. Free account: empty and delete the results bucket with its own R2 token, then delete that token with the user mint token.
8. Instrument branches and worktrees.
9. The final read-back: the account must equal the baseline of section 2.

## 10. From results to the docs

1. Raw data: for each run, gzip `results-<arm>.json`, `report-<arm>.json` and the run, seed and prepare logs, plus `job.log` and `conditions.txt`. Put them in `docs/results-raw/<sprint>/<tier>-<run>/`. Before copying, run `tests/conformance/scan.py gather` over every credentials file and token file of the sprint, then `scan.py check` on an unzipped copy. Plant one gathered value in a copy of one file and check that the scan goes red.
2. Classify each failing test against the earlier run (same pins): pass-to-fail, fail-to-pass, fail in both. Read the slowest request and the write-loss, memory-reset and php-fatal events in the test's window from Workers Logs. Do this BEFORE you delete the observability token.
3. Rows: one `docs/results.md` row per tier and arm, with the Id `#<epic> <tier> <arm>`. An arm with several runs uses `**median M of T over K runs (A to B)**`. A run that did not reach its suite uses `**NOT RUN, ...**`. A row that tests a cause gets an Id that does not start with the run tag, so the README does not read it.
4. README: set `run=` on the `conformance:begin` marker, then run `python3 -I tests/ci/readme_conformance.py README.md docs/results.md`. Never edit the block by hand: CI runs `--check`.
5. Update `docs/guide/limits.md` and the plain words under the README table.

## 11. Conformance credentials (ca1216, #2758 and #2759)

Threat model: #2758, comment 7786039731. Every secret lives in a GitHub ENVIRONMENT, never in a repo or org secret. The repo is public: no value, token id, account id in full or host name goes in this file. Ids stay in the lead's ledger. The lead mints, sets and reads back; a seat writes the code and this table (by-direction authority).

### 11.1 The environments

Set by `deploy/conformance/environments.sh` (run by a repo admin; `--dry-run` prints the bodies and makes no call; the script reads each environment back and exits non-zero on any difference). The payloads are tested by `deploy/tests/conformance-environments-test.sh`.

| Environment | Branch policy | Reviewers | Holds |
| --- | --- | --- | --- |
| `conformance` | custom, one policy `main` (type branch) | none | every secret in 11.2 except the App key |
| `conformance-unmerged` | none, on purpose: it gates unmerged shas, so the reviewers are the whole gate | `skyphusion`, `skyphusion-mackaye`; prevent self review | NO secret. The script reads the secret count back and refuses a non-zero one. |
| `conformance-pr` | custom, one policy `main` | none | only the GitHub App id and private key |

All three environments set `can_admins_bypass` false (lead ruling): an admin gets no skip of a rule. The script reads it back.

### 11.2 The secrets

The columns `Used by` come from the `secrets.*` references of `conformance-start.yml` and `conformance-collect.yml`. "Mint?" means the credential can make other credentials. A GitHub secret name allows letters, digits and `_` only, so the MySQL secrets use the server name in upper case with `_` for `-`.

| Name | Environment | Used by | Function | Scope | Mint? | End date rule | Lead reads it back by | Red case |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `CF_MINT_TOKEN` | `conformance` | START, COLLECT | START mints the per-box token; COLLECT deletes it by id | Account API Tokens Write, account `32ce15b8` only | YES (any permission on that account) | 30 days or less; rotate on the date | `GET /accounts/<32ce>/tokens/<id>`: policies, one account resource, `expires_on` | `GET` of an account other than `32ce15b8` with it answers 403 or 404 |
| `CF_SWEEP_TOKEN` | `conformance` | COLLECT | COLLECT deletes owned leftovers by name | delete on the resource kinds the planner owns, `32ce15b8` only; no token rights | no | 30 days or less | same `GET` by id | `POST /accounts/<32ce>/tokens` answers 403 |
| `CF_READ_TOKEN` | `conformance` | START | the account baseline read | read only, `32ce15b8` only | no | 30 days or less | same `GET` by id | any `PUT`, `POST` or `DELETE` answers 403 |
| `VULTR_API_KEY` | `conformance` | START, COLLECT | create and delete `pfbox-*` instances and firewall groups | sub-user ACL `subscriptions`, `subscriptions_view`, `provisioning`, `firewall` (see 11.4) | no | none set by Vultr; rotate at the sprint end | `GET /v2/users` as the owner: the sub-user's `acls` equal those four and nothing else | with the sub-user key, `GET /v2/billing/history`, `/v2/dns/domains` and `/v2/object-storage` answer 401 or 403 (not measured) |
| `AZ_MYSQL_ADMIN_PASSWORD_MR1214P_MYSQL_1` | `conformance` | START, COLLECT | admin login of `mr1214p-mysql-1` | that server only | no | new before the first automated run; new after each full round (ernst SHOULD 2) | `gh secret list --env conformance` shows name and date only; the `grep -qF -f` check of step 4 against each `pf-mysql-test` file, exit status only (must be exactly 1) | seeded multi-line and quoted files that hold the value give 0, a missing path gives 2 (step 4) |
| `AZ_MYSQL_ADMIN_PASSWORD_MR1214P_MYSQL_2` | `conformance` | START, COLLECT | same, `mr1214p-mysql-2` | same | no | same | same | same |
| `AZ_MYSQL_ADMIN_PASSWORD_MR1214W_MYSQL_1` | `conformance` | START, COLLECT | same, `mr1214w-mysql-1` | same | no | same | same | same |
| `AZ_MYSQL_ADMIN_PASSWORD_MR1214W_MYSQL_2` | `conformance` | START, COLLECT | same, `mr1214w-mysql-2` | same | no | same | same | same |
| `AZ_MYSQL_ADMIN_PASSWORD_MR1214W_MYSQL_3` | `conformance` | START, COLLECT | same, `mr1214w-mysql-3` | same | no | same | same | same |
| `RESULTS_R2_ACCESS_KEY_ID`, `RESULTS_R2_SECRET_ACCESS_KEY` | `conformance` | START, COLLECT (jobs `collect` and `delivered`) | the run record and box outputs; the open-round marker | object read and write on the results bucket and on `pf-conformance-open` on `b7fc7545`; nothing else | no | not set by the threat model; recommend 90 days or the sprint end | `GET /user/tokens/<id>` (the S3 key id is the token id): one policy, two bucket resources | a list of `pf-azure-mysql-tfstate` with the pair is refused (status only) |
| `RUN_RECORD_HMAC_KEY` | `conformance` | START, COLLECT | signs the run record; COLLECT verifies it | none (no cloud use) | no | per sprint | `gh secret list --env conformance` shows the name and date; the value is never read | a record with one changed byte fails verification (tested in the broker PR) |
| `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID` | `conformance` | START, COLLECT | OIDC login. Not secrets: set as secrets only so the public log masks them. No client secret exists. | firewall rules on the sprint servers (11.3) | no | none (no secret to end) | `terraform output` of `deploy/conformance-azure` equals them | an exchange from a job outside the environment fails (AADSTS70021; shown by the START PR) |
| `GH_APP_PRIVATE_KEY` | `conformance-pr` only | COLLECT job `results-pr` | open the results PR | the GitHub App on this repo only: contents, pull requests, issues write; NO `workflows`; in no bypass list; never a reviewer | mints 1 h installation tokens | rotate the key at the sprint end | the App id is a constant in code, not a secret; the App page and `gh api /repos/skyphusion-labs/pagefeather/installation` as the App: one repo, the three permissions | the App cannot push a path under `.github/workflows` (GitHub refuses without `workflows`) |
| `CONFORMANCE_OPEN_R2_ACCESS_KEY_ID`, `CONFORMANCE_OPEN_R2_SECRET_ACCESS_KEY` | none: repository `skyphusion-monitor` | the `ROUND.open` check of the monitor | reads the open-round markers and `run/canary` (#4764) | object read on `pf-conformance-open` on `b7fc7545`; nothing else | no | an end date is set on the token and written in the ledger; rotate before it (steps below) | `GET /user/tokens/<id>` (the S3 key id is the token id): one policy, read only, one bucket resource, `expires_on` set | a put of an object with the pair, and a list of the results bucket, are both refused (status only) |

**Rotating the read token of the monitor.** It is a token of the results account, so it is not one of the resident tokens that a round pins.

1. With the user mint token (section 4), make a new token: object read on `pf-conformance-open` only, with an end date.
2. `gh secret set` `CONFORMANCE_OPEN_R2_ACCESS_KEY_ID` (the token id) and `CONFORMANCE_OPEN_R2_SECRET_ACCESS_KEY` (the SHA-256 of the value) in `skyphusion-monitor`.
3. Publish a release tag of the monitor. Only a tag deploy puts the secrets on the Worker.
4. Wait 10 minutes. Read `/health`: `watch.ok` is `true` and `watch.failedReads` is `0`.
5. Delete the old token and read 404.

No Cloudflare token on `fabcb25d` is in any secret. No secret in any environment holds a `pf-mysql-test` login.

### 11.3 Azure (OIDC, no secret)

`deploy/conformance-azure/` makes: an app registration with no password and no certificate; ONE federated credential (issuer `https://token.actions.githubusercontent.com`, subject exactly `repo:skyphusion-labs@292604280/pagefeather@1444877808:environment:conformance`, audience `api://AzureADTokenExchange`); a service principal; a custom role with only `flexibleServers/read` and `firewallRules/read|write|delete`; one role assignment per sprint server, by exact id. The variables refuse a subscription or group scope, anything under `rg-pf-mysql-test` or `wpref-rg`, and any server named `pf-mysql-test` (or with the `pf-mysql-` prefix). `deploy/conformance-azure/tests/tf-test.sh` shows each refusal red. The credential runs only in a job that names the environment `conformance`, and that environment accepts `main` only.

The repo sets `use_immutable_subject` to `true` (read it back with `gh api repos/skyphusion-labs/pagefeather/actions/oidc/customization/sub`), and Azure will refuse every exchange (`OIDC_EXCHANGE_REFUSED`) if that setting changes without a matching update to the federated credential.

### 11.4 Vultr ACLs

Measured by the lead (GET /v2/users, 2026-12-16, lead key): the account has one user, the owner, with these ACL names: `root`, `manage_users`, `subscriptions`, `subscriptions_view`, `provisioning`, `upgrade`, `billing`, `support`, `dns`, `firewall`, `objstore`, `loadbalancer`, `vke`, `abuse`, `alerts`, `activity_logs`, `registry`. The account holds two live instances; one is the live mail host and one is Conrad's personal box. Neither is ever touched.

Plan: one sub-user with API access and these ACLs only: `subscriptions`, `subscriptions_view`, `provisioning`, `firewall`. Grant none of `root`, `manage_users`, `billing`, `dns`, `objstore`, `upgrade`, `support`, `loadbalancer`, `vke`, `abuse`, `alerts`, `activity_logs`, `registry`.

What the API can and cannot split:
- It splits by area (the ACL names above). That is measured by the lead.
- `subscriptions` is the ACL that allows destroying an instance. So this key can still destroy ANY instance on the account, the live mail host included. Vultr has no per-instance scope (from the Vultr docs; I did not measure a refusal, and I could not read the API spec: the spec URLs answered 403 on 2026-12-16).
- Not measured: whether a sub-user key is limited to its ACLs on every endpoint (the lead reads this back: the red cases in 11.2). Not measured: whether `provisioning` without `subscriptions_view` is enough to create a box (the plan keeps both).
- An IP allow list cannot be the control: runner addresses change.
- Conrad ruled 2026-12-16: "we're not going to create a second vultr account". So ernst SHOULD 1 is closed. The control for the mail host is the code check of MUST 9 and 17: a Vultr delete is sent only after the label of that instance, read by id just before the delete, is `pfbox-<stem>` for a stem in a verified run record. The broker PR tests it red: a delete by a resident's id is refused.

### 11.5 Lead steps (run in this order; every step ends in a read-back)

Run each in your own shell. One way to set every secret (ernst #2771): `umask 077`, write the value with `printf %s` (no line end) to a mode 600 file in your scratch, `gh secret set NAME --env <env> --repo $R < file`, pin it from the SAME file (step 11), then `rm` the file. Never print a value; never put one on a command line. `gh secret set` cuts a trailing line end from stdin, so GitHub stores the value with none: the pin is always over the value with NO line end. `R=skyphusion-labs/pagefeather`. Check each pipe with `${PIPESTATUS[@]}`, not `$?`. A step that mints or writes in the cloud needs its CR issue first.

1. **Environments.** `deploy/conformance/environments.sh --dry-run`, read the bodies, then `deploy/conformance/environments.sh` as an admin. Expect three `OK` lines and exit 0. Red case: dispatch a workflow that names `conformance` from a scratch branch; GitHub refuses it (do this once). Measured by the lead 2026-12-16 (supersedes the ernst note 1 red case, which expected 403): a maintain login CAN replace or delete an environment secret (it cannot read one). The control is not GitHub's permission but the pin of step 11 (MUST 31): START and COLLECT refuse a value that does not match its pin.
2. **Cloudflare tokens (account `32ce15b8` only).** With the account mint token (section 4), for each of the three: look up the permission group ids by name (`GET /accounts/$ACC/tokens/permission_groups`), then `POST /accounts/$ACC/tokens` with a name by function (`pf-conformance-mint`, `pf-conformance-sweep`, `pf-conformance-read`), one policy whose resource is `com.cloudflare.api.account.$ACC`, and `expires_on` 30 days or less ahead (`date -u -v+30d +%Y-%m-%dT%H:%M:%SZ` on macOS). Write `jq -j .result.value` of each answer (`-j`: no line end) to its own mode 600 file, then set `CF_MINT_TOKEN`, `CF_SWEEP_TOKEN` and `CF_READ_TOKEN` from those files by the one way above. Put each token id (not value) in the ledger. Read back: `GET /accounts/$ACC/tokens/<id>` shows status active, the policies, one account resource, `expires_on`. Red: the sweep token answers 403 on `POST /accounts/$ACC/tokens`. The groups for the sweep token are fixed with the COLLECT PR (#2762), which owns the list of resource kinds.
3. **Vultr.** In the Vultr console or `POST /v2/users` (owner key): make a sub-user with `api_enabled` true and `acls` exactly `["subscriptions","subscriptions_view","provisioning","firewall"]`. Read back `GET /v2/users` as the owner: those four, nothing else. Set its API key by the one way above (`VULTR_API_KEY`: write the key from the console to the mode 600 file with `printf %s`, set, pin, remove). Red: the sub-user key answers 401 or 403 on billing, DNS and object storage.
4. **MySQL admin passwords (5).** For each sprint server: make a value of 40 or more letters and digits (`LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom | head -c 48`) into a mode 600 file `new` in your scratch. Set the server's admin password from it through the azure-mysql module's write-only `TF_VAR_admin_password` (an environment variable, set as `TF_VAR_admin_password=$(cat new)` on the apply command), never as an argument of `az mysql flexible-server update --admin-password`: a command line shows in `ps`. Then `gh secret set AZ_MYSQL_ADMIN_PASSWORD_<NAME> --env conformance --repo $R < new`. Check that no `pf-mysql-test` credential file holds the value, in any form: for each such file `live`, `grep -qF -f new live; rc=$?` and require `rc` exactly 1. `new` holds one line with no line end, so `-f new` is one fixed pattern and the value is never on a command line. 0 means the value is in the file (a multi-line file, a quoted value or an `export` line all count): STOP. 2 means the file could not be read: STOP, never read it as clean. Red runs first, with a dummy value (measured 2026-12-16 on macOS grep, dummy value only): a three-line file `PF_HOST=..`, `PF_USER=..`, `PF_PW=<dummy>` gives rc 0; `PF_PW="<dummy>"` gives 0; `export PF_PW=<dummy>` gives 0; a file with another value gives 1; a path that does not exist gives 2. Run these on seeded files in your scratch before the real check, then remove them and `new`. Read back: `gh secret list --env conformance` shows the five names.
5. **R2 key pair (account `b7fc7545`).** With the user mint token (section 4): one token whose only policy is object read and write on two buckets, the results bucket and `pf-conformance-open` (one resource each, `com.cloudflare.edge.r2.bucket.<account>_default_<bucket>`). `pf-conformance-open` holds the fixed object `run/canary`. The S3 access key id is the token id; the secret is the SHA-256 of the value. Set `RESULTS_R2_ACCESS_KEY_ID` and `RESULTS_R2_SECRET_ACCESS_KEY` from those two. Read back: `GET /user/tokens/<id>`. Red: list `pf-azure-mysql-tfstate` with the pair (status only); it must be refused.
6. **Run record key.** `openssl rand -hex 32 | tr -d '\n' > <mode 600 file>`, then set `RUN_RECORD_HMAC_KEY` from it by the one way above. Read back: the name and date in `gh secret list --env conformance`.
7. **Azure principal.** Under a CR issue: set `deploy/conformance-azure/backend.hcl` and a var file from `ca1216.tfvars.example`, `terraform init -backend-config=backend.hcl`, `terraform plan`, read it (one app, one federated credential, one role, one assignment per sprint server), `terraform apply`. If Azure refuses the role (a resource id as an assignable scope is not measured; it fails closed and nothing is made), the fallback keeps MUST 13: set `assignable_scopes` to the sprint resource groups in `main.tf`; the assignments stay one per server id. Set `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID` from `terraform output -raw client_id`, `tenant_id`, `subscription_id` with `gh secret set --env conformance`. Read back: the app has no password and no key credential; the Graph list of the app's federated credentials (`GET /applications/<object id>/federatedIdentityCredentials`) holds exactly one entry with the subject above (it also shows a flexible one or one added by hand); the owners of the app and of the service principal (`GET /applications/<id>/owners`, `GET /servicePrincipals/<id>/owners`) are only the lead and the Terraform principal, written in the ledger (an owner can add a secret to the app); `az role assignment list --all --assignee <client id>` shows only sprint server scopes. Red (read-only, from the owner login): POST `<pf-mysql-test server id>/providers/Microsoft.Authorization/checkAccess` for the principal and the action `Microsoft.DBforMySQL/flexibleServers/firewallRules/write` must answer `NotAllowed` (not measured by me). The real `AuthorizationFailed` on a firewall write and the AADSTS70021 refusal of a job outside the environment are shown by the START PR (#2761).
8. **GitHub App.** Create it on the repo only, with contents, pull requests and issues write and no other permission, installed on this repo only; check it is in no ruleset bypass list and is not a reviewer. The App id is a constant in the repo code (it is public and small, so it is not a secret and not a variable): put it in the START and COLLECT PRs, not in GitHub. Set only `GH_APP_PRIVATE_KEY` with `gh secret set --env conformance-pr --repo $R`. Read back: `conformance-pr` lists exactly that one name; `conformance` lists none of them.
9. **The `pf-mysql-test` baseline (MUST 30e, TM-MR1214 MUST 18).** No workflow step reads it. You read it, with your own Azure login and `curl`, before the first automated run, after it, and at clean-up, and save each read: server id, state, firewall rule names (none names a sprint), database list, and one HTTP status of `ggc.sh` (`curl -s -o /dev/null -w '%{http_code}' https://ggc.sh`). All three reads must be equal. Any difference stops the sprint.
10. **Dates.** No end date is in this repository. Write each Cloudflare token's end date in the ledger and name it in the CR issue. Rotate each by that date: mint the new one, `gh secret set` over the old, read back, delete the old by id and read 404.
11. **Secret pins (MUST 31, ernst addendum tm-ca1216-a1).** A maintain login can replace or delete a secret, so every secret has a pin in reviewed repo code and START and COLLECT check it in the process that uses the value, before any network call. The pin is NEVER a bare sha256 of the value (for a Cloudflare token a bare sha256 IS its R2 secret access key). It is `sha256("pf-conformance-pin-v1" NUL NAME NUL value)` in hex, over the exact bytes with no line end. For each secret in 11.2 (all are 128 bits or more: tokens, keys, the MySQL passwords, GUIDs; the App id is not one and is a constant), compute it from the value on stdin, from the value file of the one way above, never as an argument:
    `python3 -I -c 'import sys,hashlib;n=sys.argv[1].encode();v=sys.stdin.buffer.read();print(hashlib.sha256(b"pf-conformance-pin-v1\0"+n+b"\0"+v).hexdigest())' NAME < valuefile`
    where `valuefile` is the mode 600 file with no line end. The pin is ALWAYS over the value with no line end, because `gh secret set` cuts one. Red run: the pin of the same dummy value written with `printf '%s\n'` differs from the pin of the value written with `printf %s` (measured 2026-12-16; run it once with a dummy). One dispatch with a wrong pin refuses with `PIN_MISMATCH` and the secret name; watch it refuse once. `GH_APP_PRIVATE_KEY` is many lines: its pin is over the PEM text WITHOUT its last line end. The same helper is in the repo: `python3 -I tests/conformance/broker/pins.py NAME < valuefile`. Use it. Only the NAME is on the command line. Record the digests in `tests/conformance/round/secret_pins.json`; its format is `{NAME: [pin, ...]}` with at most 2 pins per name. Two pins per name are allowed, current and next of the SAME secret; a different token (the lead stream reader) gets its own name. Rotation order: a PR with both pins, merge it; set the secret; read a green run; a PR removes the old pin. No decision value comes from GitHub: account ids, the R2 endpoint and bucket, hosts, region and the App id are constants in the repo, and the workflows use no `vars.*`. A mismatch or an absent secret means no cloud call and an issue that names the secret (never the value or the hash).

## 12. COLLECT: what the workflow does and each failure class (#2762, #2763)

START dispatches `.github/workflows/conformance-collect.yml` on `main`. If a pass verifies an open round and leaves it open without error, job `again` waits 13 minutes and dispatches COLLECT on `main` with `GITHUB_TOKEN`. The wait leaves `conformance-round` free. A closed or missing round, refusal or error ends the dispatch chain. Manual dispatch still works. The 15-minute cron is a fallback. GitHub ran COLLECT only once in about 10 hours, and daily cron runs were about 10.5 hours late (#2850).

With no open round COLLECT exits in seconds. Job `collect` (environment `conformance`) runs `tests/conformance/round/collect_main.py cloud`. Job `results-pr` (environment `conformance-pr`, no cloud secret) runs `... pr` on the artifact `collect-out` (7 days) and opens the issues and the PR through the GitHub App. It never approves, enables auto-merge or merges. Job `delivered` (environment `conformance`, the two R2 keys only) runs only after a green `results-pr`. It runs `... delivered`, which deletes the kept copy of the round (#4760). Each secret-holding job holds the shared group `conformance-round` with `cancel-in-progress: false`. A START waiting in `approve` for an unmerged sha leaves the group free for COLLECT teardown.

Order per box: past the round deadline the box, rule and token are removed without reading the box (row "deadline"); else the box token is deleted by id and read 404 BEFORE any output is fetched; fetch; scan (values and pattern families, with the positive control); classify and score; teardown with read-back (the Azure rule read-back polls inside the pass: ARM deletes a rule asynchronously, so up to 6 reads 5 s apart, 25 s in all, `teardown.AZURE_GONE_READS` and `AZURE_GONE_GAP`; only a 404 is gone, and a rule still there after the last read is kept as `AZURE_NOT_GONE` for the next pass; the 25 s is the close-path window, not a measured delete time, so widen it if `AZURE_NOT_GONE` still shows). A box START never finished is swept by name. A transient end gets ONE re-run on a spare stem. The round closes only when every stem is torn down and a final listing by the stem grammar finds nothing of ours.

Secrets: each is checked against its pin in `tests/conformance/round/secret_pins.json` (pin = sha256 of `pf-conformance-pin-v1`, NUL, NAME, NUL, value; `python3 -I tests/conformance/broker/pins.py NAME < value`) before any network call. A mismatch or an absent secret writes a refusal artifact (code and NAME), opens an issue that says a round may be open, and makes no cloud call. `GH_APP_ID` is public and is the constant `GH_APP_ID` in `collect_main.py` (a PR sets it); it is not a secret (supersedes the `GH_APP_ID` row of 11.2, ernst MUST 31.5). The App key pin is checked in the `results-pr` job.

The lead's duty while a round is open (MUST 28, no outside alert yet): see "Open round: the lead's duty" at the top of this file.

**The failing test names (#3215, Part of #3169).** COLLECT keeps the names of the tests that failed, in the results PR, as `docs/results/failures/<cq tag>.md` (the reader, the file form and the name rule are `tests/ci/failure_rows.py`; the box side is `tests/conformance/round/failures.py`). Before this, the names were deleted with the box outputs at teardown and only the counts survived.
- **Source.** `report-wp.json`, `report-wc.json` and `report-wc-api.json` of the RELEASED, scanned output only. A held or scan-hit box, a deadline box and a report the scan held back read nothing: the section says `SCAN_HOLD`, `DEADLINE` or `NO_REPORT`. A report over 2 MiB, one named twice or one that is not the report shape is `PARSE`. A bad report costs the names of one arm and never the suite row.
- **Name rule (escape, never drop).** Every failing test keeps its name: `<file> > <suite> > ... > <title>`, each part escaped on its own and joined with ` > `, inside a code span. Letters, digits, space and `. _ / - : > ( ) , ' [ ]` stay as they are. Every other character is written as `\xNN` (code point below 256, for example `@` is `\x40`, a backtick `\x60`, `#` `\x23`, a newline `\x0a`, a backslash `\x5c`), `\uNNNN` (for example `\u2192`, `\u2014`, a zero-width `\u200b`, an RTL override `\u202e`) or `\UNNNNNNNN`, in lowercase hex. The second colon of a run is `\x3a`, so `::` never appears. The escape is reversible and canonical (`tests/ci/failure_rows.py` `decode_name` and `encode_name`; the CI reader rejects a raw `@`, `#`, backtick, newline or non-ASCII byte, and an escape of a safe character). The file therefore never holds a raw mention, issue reference, backtick, command or non-ASCII byte. To read a name, decode the escapes. Limits: `unreadable` counts only a name longer than 600 escaped characters, a report entry whose parts are not strings, a repeat of a name already written (the same spec in two projects, or a second failing test of one spec), and any name past 400 per arm. A report over 2 MiB is `PARSE`.
- **The count equation.** For every released arm, `names written + unreadable` must equal the arm's unexpected count in `conditions.txt`. A repeat of a name, or a second failing test of one spec, counts under `unreadable`. COLLECT checks this before the results PR: a mismatch adds code `FAILURES_INCOMPLETE` and opens one issue (title `conformance round <tag>: failing test names incomplete`, numbers only, never a name). The results PR job checks it again from the artifact, before any API call, and refuses with the same code: **no PR is opened and the job goes red**, so the rows of that round are not published either. The round is already closed; the artifact `collect-out` (7 days) and the issue are the way back. This is the price of "no partial file ever reaches a PR".
- **Path rule.** The PR may create at most one failing-test file, and only at `docs/results/failures/<tag>.md` for the tag of this round (checked with the regex AND the tag, before any API call, like the latency file). It is create-only (no `sha`), and `docs`, `docs/results` and `docs/results/failures` must be trees or absent at the head of the base. Any other extra path is `PATH_NOT_ALLOWED`. The file is built in the PR job from the validated names; the artifact never carries file text.
- **CI.** `python3 -I tests/ci/failure_rows.py --check-repo .` (step "Failing-test run files are strict and carried over") parses every file, then holds `docs/results.md` to them: a round whose rows say unexpected > 0 must have its file, a section for each row, and `names + unreadable` equal to the row's count. Rounds from before this landed are `KNOWN_GAPS` in that file and are printed by tag on every run (today `cq23hy`, whose 39 names were lost). Never add a new tag there.
- **README.** The generated block links the newest round's file ("Which tests failed") and each other list that it counts names from. A line for a canary with a new name links its list too (#4793).

**The failure summaries (#4176).** The same results PR creates one more file, `docs/results/failure-summaries/<cq tag>.md`: the masked evidence of each failed test, or the state word that says why an arm has none (the reader and the file form are `tests/ci/failure_summary_rows.py`; the writer on the box is `tests/conformance/summary_box.py`; the collect side is `tests/conformance/round/summary.py`).
- **Source.** `summary-<arm>.json` of the released, scanned output, read with the same rules as the repeat rows, masked again with the values the job holds, and written to one signed object per box before the teardown. A section whose state is not `READ` holds no text.
- **Never a gate.** A missing, refused or late summary changes no arm result, verdict or close of the round. A failed write of the object adds code `SUMMARY_WRITE`. A read that fails two times adds `SUMMARY_READ` and the arms of that box read `REFUSED`. If the artifact check refuses the summary rows, every row is written as `REFUSED` with code `SUMMARY_OUT`. An issue that GitHub leaves with no assignee prints `ISSUE_NOT_ASSIGNED` in the PR job log.
- **Path rule.** As for the names file: the exact file of this round tag, create-only, and only together with the rows that render it byte for byte.
- **Recording word (#4781).** A new names file has `form 2` in its header, and each section says `recording on`, `off` or `unknown`. A new-form file with no word is refused. Older files are read as before.

**A red results PR after `main` moves.** The App opens the results PR from its own branch, not a crew branch. When `main` gets a fix after the PR opened, the PR can go red. It then needs the new `main`. Do not rebase it by hand with a lead push (see below). A lead push to the branch voids the lead's own approval (the last pusher cannot approve), so use one of two ways:

1. **A crew seat updates it.** The seat rebases in its own clone, signs off, and pushes:

   ```bash
   gh pr checkout <n>
   git fetch origin main
   git rebase --signoff origin/main
   git push --force-with-lease
   ```

   Then the lead reads the new head, approves it, and runs `pr-requeue <repo> <n> --no-rebase`. `--no-rebase` keeps the new head, so the approval stays valid.
2. **The lead rebases with a seat as reviewer.** The lead runs the same four commands and asks a seat to approve the new head, because the lead pushed last. Then the lead runs `pr-requeue <repo> <n> --no-rebase`.

Do not use `update-branch` with `update_method=rebase`, or a rebase without `--signoff`. A rebase writes each App commit again in the name of a person. The `dco` check then needs the sign-off of that person (#5024), and `update-branch` cannot add one.

Why: GitHub counts the last push. The approver must be someone other than the last pusher. So whoever pushes last cannot give the approval that merges it. Worked for results PR #3167 onto fix #3173 (2026-12-19).

| Class (#2763) | Detected by | Code | Handling |
|---|---|---|---|
| PF_SHA missing | `plan.py` | `PF_SHA_MISSING` | START refuses (START PR) |
| D1 baseline reads 0 tables | START baseline | (START) | START refuses |
| node v18 on the box | `classify.py` text and exit 11 | `NODE_V18`, `NODE_INSTALL` | defect: issue, and a row "STOP, box failed" (#4079) |
| v0.5.0 grants 404 | `classify.py`, nothing measured | `GRANTS_404` | transient: one re-run |
| arm cut | `classify.arm_cut_only`, fail closed: a missed total, duration within 120 s of ARM_SECS, at least one test run, `arm <a>_run_exit:124 end` in job.log, exactly one `job FAILED:` line whose items are all cut items, no non-zero seed or prepare exit, no KEPT, STILL UP, LEFT BEHIND, NOT removed or not shown gone | `ARM_CUT` | row "NOT RUN, arm cut" for that arm |
| early transient death | exit codes 10, 12, 13, 14, 15, 24, 25 with no arm measured | `APT_LOCK`, `TF_DOWNLOAD`, `CLONE`, `TOKEN_VERIFY`, `FIXTURE_PRESIGN`, `AZURE_HOST_WAIT`, `BOX_STACK` | one re-run on a spare stem; a second is `TRANSIENT_REPEAT`; no spare `NO_SPARE_STEM`; no time `RERUN_NO_TIME`; not wired `RERUN_NOT_WIRED` (defects) |
| other defect | exit 19, 20, 21, 22, 23, 26 or measured failure | `PREFLIGHT_REFUSED`, `SITE_STILL_UP`, `JOB_FAILED`, `STORE_FAILED` (26: only the store site arms failed, the suite rows stand), `BOX_JOB`, `MEASURED_FAILURE`, `UNCLASSIFIED` | issue with the cause, and a row "STOP, box failed" (#4079) |
| failing test names do not add up | `results.failures_incomplete` (COLLECT) and `open_pr` (PR job) | `FAILURES_INCOMPLETE` | no results PR; one issue with counts only; the artifact holds the round. See "The failing test names" above |
| KEPT or LEFT BEHIND | `teardown.py` read-back and the final listing | `kept:<CODE>`, `LEFTOVERS` | retried each run; past 3 tries the round holds and one issue names the items (`KEPT_PAST_LIMIT`) |
| scan hit | broker `scan_outputs` | `SCAN_HIT` | the outputs are NOT held: teardown purges the box prefix in R2 like any box (the files may hold the very value that hit, and a round closes only when nothing of ours is left). The issue lists each family and its count (names and counts only); to find the file and line, re-run the box. |
| token not proven 404 | `teardown.revoke` | `REVOKE_NOT_PROVEN` | nothing fetched; box KEPT |
| a FAILED box that COLLECT could not read | `collect._end_box`: the box status read `FAILED`, then the fetch, scan, classify or names step raised (pagefeather#3391) | `FAILED_UNREAD` | defect: issue, and a row "STOP, box failed" (#4079); the box is KEPT and never read again; in a canary it is a first defect and aborts the round. Limit: a FAILED box is not always a defect (`ARM_CUT` and the transient codes come from FAILED boxes too), so one reader failure on such a box stops the canary with no rerun |
| Cloudflare sweep not clean (for example D1 unreadable) | broker sweep read | `CF_NOT_CLEAN`, with `detail=<words>` on the kept line | KEPT |
| deadline passed | `collect.run_collect` | `DEADLINE` | teardown without reading the box; row "deadline" |
| START killed mid-run | stems in planned/minted/created | `START_KILLED` | sweep by name; issue |
| box lost | `collect.run_collect`: a released box with no `done` or `FAILED` status object whose Vultr instance reads a clean 404 on two reads 5 s apart (a 200, a wrong label or a read error ends nothing; the stream is never read for this) | `BOX_LOST` | nothing read from the box (MUST 27); end saved, then the normal teardown; a canary aborts in the same pass; defect: issue, and a row "STOP, box failed" (#4079) |
| bad record or state | `record.py`, `cstate.py` | `RECORD_MAC`, `RECORD_REPLAY`, `MULTI_OPEN`, ... | reported, never acted on |
| lock release failed after close | lock read, delete or read-back failed | `LOCK_RELEASE_FAILED` | keeps the closing pass's rows and opens an issue with the step and code. A later pass releases a lock still owned by the closed round and verifies it is gone. It emits zero rows, or the kept copy of the closing pass when job `delivered` did not delete it (#4760). Until a release works, each later pass also gives the saved verdict word to its `verdict` job. |
| marker delete failed after close | the lock is gone, the marker is not | `MARKER_DELETE_FAILED` | an issue with the run id; no result changes; delete `run/open/<run id>` by hand (section on the open round) |

Scoring is a port written from `box-job.sh` (what it writes to `conditions.txt` and when it calls a total a MISMATCH): the lead diffed it against the kit (`canary.py`, lead 19's rule) and its three missing guards and the exit 124 evidence are in. The kit counts tests from `run-<arm>.log`; COLLECT reads the report stats instead (at least one expected, unexpected or flaky test).

Limits: fixtures test the decision path. Check the result for the actual build and arms used. The collect state is signed but has no history keys, so an old signed state put back is not detected (the record's replay check is).

Codes of the COLLECT pass itself (ernst #2778 review; every one is a fixed word, never an API text):

- `OPS_ERROR`: one call for one box raised (an unreadable list, a transport error). That item is KEPT (`kept:OPS_ERROR`), the other boxes are still torn down in the same pass, the next pass tries again. It never stops the pass, also past the deadline. It is COLLECT's own failure, so a canary does not abort on it, with one exception: when the box status read `FAILED` and the read of its outputs raised, the box end is `FAILED_UNREAD` (pagefeather#3391), not `OPS_ERROR`, and a canary aborts on it. The pass still logs `OPS_ERROR`. Its limit: an `ARM_CUT` or transient box also reads FAILED, so a reader failure on such a box stops the canary without its rerun.
- `RERUN_NOT_WIRED`, `RERUN_START_FAILED`: the one re-run could not start; the transient end becomes a defect with that code and the pass goes on.
- `CSTATE_UNREADABLE`: `run/<id>/collect.json` answered anything but 200 or 404. COLLECT refuses and saves nothing; only a 404 means no state yet.
- A pass that raises ends with status `stopped`: the run is red, the issue is titled `conformance COLLECT stopped: <CODE>` (one open issue per code), and job `again` still dispatches the next pass (pagefeather#3259). A refusal on loading the record or state (`record_bad`) still ends the chain.
- `CSTATE_BOX_<CHECK>` (pagefeather#3256): the collect state of one box failed its own check, so nothing was saved. The code names the check (`STEM`, `KEYS`, `END_KEYS`, `END_LATENCY`, `END_FAILURES`, `END_END`, `END_CODE`, `END_LINE`, `END_RC`, `END_ARMS`, `END_ROW`, `KEPT_TRIES`, `RERUNS`, `ISSUE_OPENED`, `RERUN_OF`); the log line `COLLECT STOPPED <code> box <stem>` and the issue name the box. Both are fixed words and a stem, never box data. `END_LINE` was `safe_line` cutting on a space (cqm3n5).
- `TOKEN_LIST_UNREADABLE`: the Cloudflare token list was not complete (a page not 200, no paging info, or past the page cap). The token item is KEPT; "no token of that name" is read only after every page.
- `API_ISSUE_SEARCH`: the open-issue search failed; the PR job goes red and posts nothing. An open issue with the same title is never opened again. The title is the dedup key, so a new code under a fixed title (for example `conformance COLLECT refused a run record or state`) is not posted while the old issue stays open: close it to see the next code. A final listing that stays unreadable or holds a kept item past the deadline opens `conformance round holds: final listing KEPT` and the run goes red.
- A kind with no suite arm gets the `done, the box job exited 0` row only for a `done` end whose exit code was read as 0; every other end is an issue.
- Spare stems never used end `torn_down` (the record has no `failed` state).

### The verdict by test name (#4658, #3662)

The pass that closes a round makes one verdict from the baseline `tests/ci/name_baseline.json` of its own checkout (`tests/conformance/round/verdict.py`). No input, box file or commit under test can change the baseline that is read.

| Verdict | Meaning |
|---|---|
| `pass` | At least one suite arm is planned, every planned suite arm is proven (report read, no unread name, name count as counted, the test total of COLLECT's own `main`, at least one test that passed, and no skipped test that nothing explains), every planned job ended done, and no failed name blocks. |
| `new failures` | A failed name blocks. The table below says when. |
| `not measured` | No name blocks, but no suite arm was planned, a suite arm is not proven, or a job did not end done. |

The box runs each first failure again, 5 times (#4732). The rule by name:

| First failure | Blocks when |
|---|---|
| Known or by design | never |
| New, WordPress or REST API | always |
| New, WooCommerce browser | 1 or more of the 5 repeats fail, or there is no count |
| Unstable (listed in the baseline) | all 5 repeats fail, or there is no count |

The report gives `N of 5 repeats passed` for each first failure with a count. When N is less than 5 it also says `same error`, `another error`, `no repeat error` or `no first error` ([the words](../engineering/conformance.md)). The 5 repeats run on one used site, so 5 failures can be one lasting state counted 5 times. For a new or unstable name with no count it gives `not repeated: <word>`. Do not clear such a name by hand. Read the word:

| Word | Meaning | Action |
|---|---|---|
| `no-file` | the box shipped no repeats file for the arm | read the repeat step in the job log of the box |
| `scan-hold` | the broker scan did not release the file, or the whole box | read the scan hits of the run |
| `refused` | the file broke its schema, had a name or itself two times, or needed too much redaction work | open an issue with the run id |
| `too-large` | the file is over 1 MiB | open an issue with the run id |
| `deadline` | the box was read after the round deadline | find why the box was late; start a new round |
| `unread` | COLLECT could not read its own signed repeats object at close; `REPEATS_WRITE` in the codes of a pass means the write failed | check R2; start a new round |
| `short` | a time limit cut the runs of this name | read the duration of the test; open an issue if it repeats |
| `not-started` | the time for all repeats ended before this name | read how many names failed in the arm |
| `over-name-cap` | more than 20 names of the arm needed repeats | fix the failures of the arm first |
| `no-location` | the report gave no file and line for the name | open an issue with the run id |
| `hint` | the baseline on the box calls the name known, and the baseline of `main` does not | compare the two baseline files |
| `ambiguous` | two tests or two entries have this name | give each test its own title |
| `bad-recording` | the repeat report does not state recording off | open an issue with the run id |
| `no-report` | a repeat command left no report that could be read | read the repeat step in the job log of the box |
| `no-entry` | the file has no entry for this name | open an issue with the run id |
| `bad-count` | the entry does not have 5 runs and 0 to 5 passes | open an issue with the run id |

When the committed summary file is over its size cap, some sections of it have no repeat lines, so for those it cannot show why a name reads `same error` or `another error`. Each arm of a verdict now has an `errors` list, so a `results-pr` job of this code refuses a verdict that an older COLLECT made.

The report also gives the recording setting of each suite arm run: `on`, `off`, or `unknown` when the box line is absent, has another shape or gives two words.

**The recording of a suite arm stays on** ([#4715](https://github.com/skyphusion-labs/pagefeather/issues/4715)). `RECORDING` defaults to `on`, so each arm keeps the trace, screenshot and video settings of its upstream suite. Do not change the default.

- Why: the recording was measured off against on, with a rule written before the runs. The rule blocked the switch: one WooCommerce test (`should see shop catalog with all its products`) failed in both p-approach-a runs with the recording off and in no run with it on. That is a known fault of the upstream test, not of Pagefeather, and the recording hides it ([#4808](https://github.com/skyphusion-labs/pagefeather/issues/4808)). The number of failures showed no gain; the arms were about 18 percent (WordPress) and 13 percent (WooCommerce) shorter on p-approach-a.
- The strict result of the measurement is NOT MEASURED, because one box did not end cleanly. The recording can also make a test hit its time limit. See [the record](../results/runs/4715-recording-measurement.md) for the table and the limits.
- **Do not compare a score with the recording off with a score with it on.** In the measurement, some tests failed with only one of the two settings. Read `recording` in `conditions.txt` or in the report before you compare two runs.

A skipped test does not count toward a `pass` (pagefeather#4759). The report lists each skipped name that is not in the baseline for that arm and kind, with the failure of its group. A failure explains a skip only when its name **blocks** (#4885), both are in the same file and suite, and the test has no `skip` or `fixme` annotation. This is what a serial group does. A title with ` > ` in it can make two suites read alike by name. A skip is not explained when a failed name of another suite reads as its file and suite (#5004). An arm with a skip that nothing explains and the baseline does not hold is `SKIPPED`. An arm where the names read are not as many as the skipped count is `SKIP_COUNT`. Both make the verdict `not measured`, or `new failures` when a name blocks. So the tests after a `known` or `by-design` failure leave the arm `SKIPPED` until the failure is fixed, or `tests/ci/name_baseline.json` holds them: `"not_run": {"wc": [{"name": ..., "kinds": [...], "issue": N}]}`. An entry needs an issue number and a listed failure in the same file and suite, it forgives no failure, and it is added in a PR of its own, like each entry. The run files in `docs/results/failures/` do not hold skipped names.

A `pass` speaks only for what was planned, so the report says it in its first line, for example `pass (canary, 1 of 9 kinds)`. A round that pins a commit whose test total is not the total of `main` (for example an older release) is `not measured`.

Read the result in the `verdict` job, the last job of the run that closed the round. It is red for `new failures`, for `not measured` and when there is no readable word, and green for `pass` and for a pass that closed no round. A later pass that finds a closed round which still holds its lock is red for its saved word in the same way. A line with no readable word ends with the result of the `collect` job. It holds no secret and no permission. The `collect` job stays green for a red word, so "Re-run failed jobs" after a failed `results-pr` never repeats `collect`.

For `new failures` and `not measured`, COLLECT opens the issue `conformance round <tag>: test names verdict <word>`, and the results PR holds the same text: the baseline sha256, the COLLECT commit, and the names by class (40 at most, then a count). A missing latency arm is listed there and changes no verdict. The job log holds the word and its source line, and no test name. The save that closes the round also keeps the word, the baseline sha256, the COLLECT commit and the mode in the signed collect state (`run/<run id>/collect.json`), with no test name. After the lock is released, read them in the job log of the `collect` job of the run that closed the round, on the line `COLLECT verdict source baseline=... commit=... mode=...`, which follows the word and holds what was read back from that state.

The report has a notice in its second paragraph in three cases. The baseline of that checkout owes a full round (the notice names the rounds). No round of the list ran the pins of that checkout (just after a pin move). COLLECT cannot judge this (a run file, or the commit of a round, cannot be read). The verdict word does not change. The `verdict` job prints a warning line in the same cases, also on a green `pass`. A later pass that only finds the closed round prints that it is not known. The log of the `collect` job names the owed round tags. Do not judge a release candidate from a report or a run with one of these lines: pin the round, then start a new round.

If the baseline or the commit of the checkout cannot be read, the round stays open and keeps its lock, with the code `BASELINE_UNREAD` or `COMMIT_UNREAD`, and the `collect` job is red. COLLECT reads both only after the teardown of each box, so no cloud resource stays alive. The hold ends with a commit on `main` that makes the baseline file and the commit readable: the next pass closes the round. Nobody deletes the lock by hand.

#### Which rounds the baseline pins (#4810)

Nobody chooses the pinned rounds. They are every committed full round at the pinned suite commits. `name_baseline.py --check` finds them from the run files in `docs/results/failures/` and refuses any other list.

A run file is a **full round** when both of these are true. The data of the file decides.

1. It has a section for each of `wp`, `wc` and `wc-api` on both MySQL kinds, `p-approach-a` and `w-kind-a`. These are the two kinds that run all three suites.
2. One of those six sections or more has a report (`READ`).

It is at the pinned suite commits when `pins.env` at the `main` commit of its header has the same `WP_VERSION`, `WP_DEVELOP_SHA` and `WC_SHA` as `pins.env` in the tree.

The check prints one `name_baseline: rounds:` line. It says if the list was judged at the pins of the tree or, just after a pin move, at the pins of the newest full round.

| Case | What the rule does |
| --- | --- |
| mode `canary` or `round` | Not read. A canary has a shorter time limit for each arm. A canary with all the sections counts. #4810 says "not a canary"; this rule differs. |
| A round of one MySQL kind, or of one arm, or the nightly round | Not full. It is not pinned and cannot be. |
| A full round where some arms have no report | Full. Only the arms with a report count as evidence. |
| A full round where no arm has a report | Not full. |
| An older WordPress version or older suite commits | Does not count and cannot be pinned, when a full round at the pins of the tree exists. |
| Recording on or off | Not read. A run file holds the first failures of the counted run, not the repeats, and it does not state the setting. |

##### A round that is owed, and how to pin it

The results PR of a full round brings the run file, so it does not also pin it. A full round that is not listed is **owed**.

| Diff | An owed round |
| --- | --- |
| The scheduled run of `ci` on `main`, a hand dispatch of `ci`, and `--check` with no base commit | red |
| A diff that changes `tests/ci/name_baseline.json` or `tests/conformance/pins.env`, also when it adds a run file | red |
| A diff that moves the pins, for a round that counts only because of this move | not red; the check prints `name_baseline: owed: <tags>` |
| A diff that only adds new files under `docs/results/failures/` (the results PR of any round, also a nightly round), with the other result files of the round | not red; the check prints `name_baseline: owed: <tags>` |
| Each other diff | not red; the check prints `name_baseline: owed: <tags>` |

So the results of a round can always be recorded. A listed round that was never right (`ROUND_NOT_FULL`) is red in every diff.

A committed run file is the whole evidence of its names. Each diff with a base commit that changes, removes or renames a file under `docs/results/failures/` (also its mode or type) is red (`ROUND_CHANGED`), owed or not. A change of the run file format is a change of `name_baseline.py` in the same PR.

To pin, run one command on a branch of `main`, then read the diff and open the PR:

    python3 -I tests/ci/name_baseline.py --write .

It writes `pinned_rounds` and the entries from the run files, and it writes the conformance block of `README.md` again when an entry changed. It prints each name whose class changes; `new` means that the list does not hold the name. It prints a `kinds` line for each listed name that gains or loses a site kind: a kind more makes the name weaker there. It never makes up an issue number. For a name that an older committed `name_baseline.json` listed, it takes the issue number from the newest commit that lists the name, and prints the number, the commit and the old class. Read that issue: when it is closed or wrong, give the right one with `--issue`. A shallow checkout has less history. For a name that is new to the list it stops with `NEEDS_ISSUE`, names each one and writes nothing. Open or find the issue, then run it again with `--issue <number> '<name>'`, one time for each name. It does not change `suite_shas`, `wordpress_version` or a doc line of a by-design entry, and it cannot make a by-design entry: those are edits by hand.

**Before a candidate round, no round is owed.** Do the two steps in this order.

1. Look for an open results PR: `gh pr list --state open --search 'in:title "docs(conformance): results of round"'`. The check cannot see a run file that is not merged. Merge each one that holds a full round, but not a round of a pin move that is not merged (see the order below). Also look at the results PRs that were closed without a merge since the last pin: `gh pr list --state closed --search 'is:unmerged in:title "docs(conformance): results of round"'`. No check sees them. When one holds a full round, land its run file, or write on that PR why it stays out.
2. On a checkout of `main`, run `python3 -I tests/ci/name_baseline.py --check .` with no base. It must exit 0. If it does not, pin first, then start the round. Read its `rounds:` line too: after a pin move it exits 0 with `no committed full round has the pins of the tree`, and a candidate then carries the old pins warning.

**A full round of a pin move that is not merged has one order.** Such a round is one that ran the commit of the pin move PR before its merge.

1. Merge the pin move PR.
2. Then merge the results PR of the round.
3. Then pin, with `--write`, in a PR of its own.

In the other order the results PR is on `main` first. Then the pin move is not red for that round: it prints `name_baseline: owed: <tags>`. It cannot pin the round, because `pins.env` and the entries then change in one diff (`NOT_ALONE`). Merge the pin move, then pin at once, in a PR of its own. The run on `main` is red (`ROUND_MISSING`) until the pin. The order of the three steps keeps that time short, so a diff that adds a full round at other pins than the tree prints a `::warning::` line with the tag. The check stays green: the results of a round can always be recorded.

A revert of a pin move has the same rule. The older rounds count again, and they are owed in the revert. Merge the revert, then pin.

A base commit with no readable `pins.env` gives no exception: each missing round is refused.

A pin move turns the check red (`SUITE_MOVED`) until the same PR updates `suite_shas` or `wordpress_version` in the baseline. Just after it, no full round exists at the new pins. Then the list is judged at the pins of the newest full round (the date of its header): it must still be each of those rounds, and no other. The first full round at the new pins replaces the whole list.

Limits. A diff is read from the base commit to the checkout. A checkout that does not hold a run file of its base commit shows it as removed, and is red; update the branch then. The rule does not prove who wrote a run file: a full round file that a diff adds by hand is not refused and is then owed, so review each added run file against its round. The rule does not say if the commit of a round is on `main`: a full round of an approved unmerged commit also counts. A full round with no run file is not seen; `failure_rows.py` demands the file of each round that has a failed test. `ROUND_CHANGED` needs a base commit: the scheduled run on `main` does not see a committed run file that a merge by an admin changed. A shallow checkout, as in CI, fetches the `main` commit of each full round. A fetch that fails, or a commit that the repository no longer serves, makes the check red (`ROUND_PINS`). Evidence has no age limit while the pins hold.

| Code | Meaning |
| --- | --- |
| `ROUND_MISSING` | a full round at the pinned commits is not in `pinned_rounds`. After a pin move or its revert, see the order above |
| `ROUND_NOT_FULL` | a listed round is not full, or ran other pins than the ones that count |
| `SUITE_MOVED` | `suite_shas` or `wordpress_version` of the baseline is not what `pins.env` says |
| `ROUND_PINS` | `pins.env` at the commit of a round cannot be read |
| `ROUND_FILE` | a run file cannot be read |
| `ROUND_CHANGED` | a diff changes or removes a committed run file |

To change an entry of the baseline, open a PR that changes only that file and files under `docs/`, but none under `docs/results/`: a run file comes from a results PR. The README table counts failed names against the baseline, so also run `python3 -I tests/ci/readme_conformance.py` and commit the new conformance block of `README.md`. No other line of `README.md` may change, and `docs/results.md` may not change in a PR that changes `README.md`. The CI step `name_baseline.py --alone` is red for any other diff.

## 13. START: what the workflow does and its refusal codes (#2761)

Dispatch `conformance-start` (`workflow_dispatch` only) with `sha`, `mode` and optional `kinds` (the inputs are in "Dispatch START" at the top of this file). Job `gate` checks the sha and plan and sets the tag and run id. It has no secret or environment. Job `approve` waits in the `conformance-unmerged` environment for a sha that is not on main. Job `start` uses every START secret in the `conformance` environment and is the only START job with `id-token`. Job `notify` opens an issue with the step and code names. Each secret-holding job holds the shared group `conformance-round` with `cancel-in-progress: false`. A START waiting in `approve` for an unmerged sha leaves the group free for COLLECT teardown. START runs its own code from the dispatched ref (main).

After `start` succeeds, `kick-collect` dispatches COLLECT on `main` with `GITHUB_TOKEN`. This starts the dispatch chain described in section 12. The 15-minute cron is a fallback because GitHub's scheduled runs were hours late in this repo (#2850).

Never dispatch START while a round is open. Reject or cancel a waiting unmerged START at once. GitHub keeps one pending run per concurrency group. A newer run can cancel a queued COLLECT. Re-dispatch COLLECT if this happens.

In the `conformance-start` workflow run, open the `start` job and expand the `START (pins first, then every cloud call)` step. Search its log for `FW_RULE_READY`. Each line gives the whole seconds from sending one Azure firewall rule PUT to the first HTTP 200 read of that rule, with only its lane and box index.

Order inside `start`: pins of every secret (before any cloud call), plan and render, Azure OIDC, open-round marker (#4764), round lock, write-ahead signed record of every stem (spares included), the account baseline read and signed at `run/<run_id>/baseline.json`, the real offline preflight, then per box: mint, create, firewall rule, release. A final `always()` step runs `start.py cleanup` with `START_OUTCOME` (the outcome of the START step): after a START that SUCCEEDED it does nothing (the round stays open for COLLECT); after a START that failed, was cancelled or was killed it tears down what this run made (token by name, Azure rule, Vultr box, R2 box objects) and closes the record only when every stem reads torn_down. A stem that reached `released` ends `kept` (Cloudflare leftovers need COLLECT's sweep token; START holds none), the record stays open and COLLECT sweeps it.

Refusal codes (a step and a code, never a value):

| Code | Meaning | Next step |
| --- | --- | --- |
| `PF_SHA_MISSING`, `SHA_BAD` | the `sha` input is empty, or is not 40 lowercase hex | dispatch with a full sha |
| `MODE_BAD`, `KIND_UNKNOWN`, `KIND_DUPLICATE`, `KIND_ORDER` | an input is not in its closed set (`plan.py`, `kinds.py`). The form offers `canary` and `round` only | dispatch `canary` or `round`; name each kind once, from the nine |
| `FLOOR_UNPINNED`, `SHA_NOT_MERGED`, `SHA_NOT_ABOVE_FLOOR` | the sha gate. `SHA_NOT_MERGED` is a sha that `gate` read as merged and `start` did not | lead pins `FLOOR_SHA` in `sha.py`; use a main commit |
| `PIN_ABSENT`, `PIN_MISMATCH` (detail: the secret NAME) | a secret is missing or is not the pinned value | lead re-pins from `secret_pins.json` or fixes the secret; nothing was called |
| `CONFIG_UNSET` | a `config.CONSTANTS` value or a `fw.AZURE_RESOURCE_GROUPS` row is not set | lead sets it in code |
| `OIDC_EXCHANGE_REFUSED` | Azure refused the token exchange | first check whether the federated credential subject matches the GitHub subject in section 11.3 |
| `OIDC_NO_ID_TOKEN` | GitHub returned no ID token | check that the START job uses the `conformance` environment and has `id-token: write` |
| `LOCK_NOT_SELF_PROVING` | R2 did not honor a conditional create (a probe key, or the lock key read back) | nothing was written to the record; the lock this run took is released; check the R2 key and the signer. At step `marker` no lock was taken: check the key on `pf-conformance-open` |
| `OUTCOME_BAD`, `INTERNAL_ERROR` | the cleanup got no valid START outcome; or an exception that is not a refusal (the log shows only this code) | read the run's step result; the record, not the log, says what is live |
| `ROUND_OPEN` | the lock is held | a round is open; COLLECT closes it, or the lead reads the record, sweeps, releases the lock and deletes the marker |
| `MARKER_EXISTS` | a marker of this run is in `pf-conformance-open` already | read `run/LOCK`; when this run does not hold it, delete the marker and dispatch a new run |
| `MARKER_UNREADABLE`, `MARKER_NOT_READ_BACK` | the marker write answered neither way, or the marker did not read back | nothing was locked or minted; check the bucket `pf-conformance-open` and the R2 key |
| `VULTR_LEFTOVERS`, `VULTR_OVER_CAP` | a stem-shaped Vultr box exists, or live `pfbox-` boxes are over 16 | COLLECT sweeps; residents (`postern-mail`, `my-temp`) are never counted |
| `D1_ZERO_TABLES`, `D1_UNREADABLE` | a D1 database reads 0 tables, or cannot be read (#2763) | dispatch a new START; a database that reads empty is not trusted as a baseline |
| `BASELINE_STEM_NAME`, `BASELINE_UNREADABLE`, `HYPERDRIVE_GUARD`, `R2_UNREADABLE` | the account baseline refuses | name only; fix the account, never edit the baseline |
| `CF_NOT_CLEAN` with a resident bucket line `objects N (baseline M)` | the object count of a resident bucket FELL (pagefeather#3097); a rise is not a difference and shows as `accepted` | read the report; never edit the baseline. The count does not see an overwrite or a plant |
| `BASELINE_STEM_NAME` on a Durable Object namespace owner | a stem-shaped (or mr1214-shaped) script owns a DO namespace on the test account (#3075) | COLLECT does not sweep DO namespaces: a person deletes the owner script by hand (and the namespace, if it is still listed), reads the namespace list back without it, then dispatches again |
| `FW_IP_BAD`, `FW_RG_UNSET`, `FW_READBACK_*` | the box address is not a global IPv4, or the rule did not read back as one address | `FW_RG_UNSET` is found before any cloud call. A rule that was accepted and did not read back is deleted by name and read 404 for a quiet window (6 reads 5 s apart, 25 s: 2x the measured max of 11 s, #2792); if it cannot be confirmed gone the stem stays `kept` and the record open for COLLECT |
| `START_RERUN` | the job is attempt 2 or later of its run ("Re-run job" or "Re-run all jobs") | no cloud call; dispatch a new START. For what attempt 1 left, dispatch COLLECT (see "Reading a refusal code") |
| `CREDS_NOT_RELEASED`, `BOX_NO_CREDS_READ` | the box did not read its creds | stem kept, record open, COLLECT sweeps |
| `RECORD_*`, `PLAN_RECORD_MISMATCH` | a record in R2 failed its MAC, run binding, chain or plan rebuild | never acted on; the lead reads R2 by hand |

Check these live dependencies against the round record: the R2 conditional PUT answer, the ARM firewall calls, the GitHub OIDC exchange, and Vultr API shapes.


## Known failures and their causes

| Run | Date | What failed | Cause | Fix |
| --- | --- | --- | --- | --- |
| cf1209-stock-run1 | 2026-12-09 | All three stock arms: no report (exit 22 in 12 min) | The job ran the suites as root. WP-CLI refuses root (wc, wc-api). In wp, MySQL was healthy (compose said so); WP-CLI in the cli container could not write `wp-config.php` in the root-owned checkout, and install.js then printed its "database did not accept connections within 120 seconds" retry message. That line is not a MySQL timing. | Run as `pf` (#2073 round 2) |
| cf1209-stock-run2 | 2026-12-09 | wp: `Could not create new 'wp-config.php' file` again, as `pf`. wc-api: 244 tests, not 214. wc ran: 224 of 229, the same as #1558. | wp: the containers ran PHP as uid 1000 and `pf` is uid 1001, so PHP could not write the checkout. Run 3 passed the install with `PHP_FPM_UID` set to 1001 (confirmed). wc-api: `PF_TIER` was cleared, so the `[Hyperdrive]` exclude row did not apply. | #2073 round 3 |
| cf1209-stock-run3 | 2026-12-09 | wp: Playwright config SyntaxError (ESM import). wc 224 of 229 and wc-api 211 of 214 ran and are valid. | Node 20 from `.nvmrc` | Node 24 for every arm (#2073 round 4); run 4 wp 22 of 22 |
| cf1209-d1, -k1, -a1 | 2026-12-09 | refused with exit 18 before any site | The run token expired within the job's 115,200 s budget | Mint it with a longer expiry, or widen it with `PUT` (value unchanged) |
| cf1209-k1, -a1 (create) | 2026-12-09 | `box.py create` refused: `SecretInUserData` | The database names (equal to the site names) and `PLACEMENT` are in the credentials file and in the job text | `BOX_PUBLIC_KEYS` (section 7) |
| cf1209-a2, -a2-r2, -k1-r3 | 2026-12-09 | site add exit 1: the observability settings `PATCH` answered 10002, so logs went OFF and the job removed the site | A Cloudflare Workers API degradation on the account (about 20:58Z to 21:19Z; script GET 500 on 10 of 15) | #2078 (no retry). Gate new launches on an API health check: 3 rounds of 10 reads, all ok |
| cf1209-k1-r2, -d1-r2 | 2026-12-09 | site add exit 1: a dispatcher read-back answered 500 | The same API degradation | #2078 |
| cf1209-k1-r4 | 2026-12-10 | `site remove cf1209kb` exit 1 | `terraform init` could not reach registry.terraform.io; no retry, no plugin cache | #2085. Remove the site from the laptop with the same stack env |
| cf1209-k1-r4 (wp) | 2026-12-09 | wp: SAMPLE STORE NOT LOADED, STOP | The loader's row check races the site's cron (#1829) | Preload the store and use `WP_STORE=preloaded` (section 7) |
| cf1209-k2, -az2r, -dbh1 | 2026-12-10 | site add exit 1: settings or exports could not be read back after the upload, so logs went OFF | The first settings read and the exports read-back have no retry and log no status | #2088 |
| cf1209-az2 | 2026-12-10 | wp seed: permalinks stayed plain, so the WooCommerce pages answered 404 | The seed found no nonce on options-permalink.php (GET 200, no POST followed); seen once | Repeat. File an issue if it happens again |
| cf1209-d1-r3, -dbn1, -dbc1 | 2026-12-09 | b-dosql seeds and setup answered 500 | The lazy engine's hot-profile default (#1564) | #2089 |
| cf1209-a1-r3 | 2026-12-09 | approach A wc: the global setup login timed out (10 s) | Cold isolate boots on PlanetScale (#2083) | Open |
| v0.3.0 baseline (#1682) | 2026-12-04 | not a failure: the WfP rows ran on the production account | `box-job.sh` sourced `deploy/wfp/reference.env` | #2069 (#2072) |

## A dead exclude row (#5140)

Before each suite run, `vps-run.sh` lists every test of the pinned suite with all filters off and reads every row of the
exclude list against it, also the rows of the other tiers. A row that matches no test stops the arm (exit 3). The arm is
"not measured", and the job log names the row (`arm <arm> dead exclude row: ...`). A list that does not load, or that
holds no test, is a different error. No test count and no result changes.

After a suite pin moves, correct each row that the check names: find the new file or title of the test, and keep the row
only if the test still fails on stock for a reason that is not ours.
