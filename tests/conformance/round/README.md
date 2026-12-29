# tests/conformance/round

The planning code of the conformance START workflow (#2761, epic #2758 item 4). Python 3 standard library only, run with `python3 -I`. No network, no credential, no cloud call.

Run `python3 -I tests/conformance/round/start_test.py` in a full checkout
(#3861). An export of only `tests/conformance` and `tests/ci` omits
`tools/box/box.py` and the deploy scripts the offline preflight checks.
A failed preflight can leave the fake KV registry empty.

| File | What it does |
| --- | --- |
| `kinds.py` | The 9 kinds as a fixed list, their permission names, the five Azure hosts, token life rules (MUST 22) and the box caps (MUST 26). `Refused` carries a fixed code. |
| `plan.py` | `make_plan(tag, sha, mode, kinds)` and `validate_plan(plan)`. Inputs are matched in code (MUST 5). `PLAN_TAG PLAN_SHA PLAN_MODE [PLAN_KINDS] python3 -I plan.py --out DIR` is the command line (environment only). |
| `sha.py` | The sha gate as pure functions (MUST 3): 40 hex, `is_merged`, `above_floor`, `check_sha`. `FLOOR_SHA` is pinned to the #3670 squash on main (d273d4ba; the first commit where Browser Run reports enough device memory for the WordPress 7.2 media pipeline, #3661); a sha not above it refuses `SHA_NOT_ABOVE_FLOOR`, and the placeholder floor refuses `FLOOR_UNPINNED`. |
| `record.py` | The signed run record START writes and COLLECT reads (MUST 15, 16, 18, 19, 26): HMAC-SHA256 over canonical JSON with `RUN_RECORD_HMAC_KEY`, schema and unknown-key refusal, `check_advance` (the write-ahead rules), one write path and one read path over exclusive-create history objects (run binding, chain check, no gap, no hidden newest object), the R2 key layout (`run/` apart from `box/<stem>/`, `assert_box_key`) and the exclusive round lock. |
| `marker.py` | The open-round marker for the monitor outside GitHub Actions (MUST 28, #4764): create before the lock, delete in the one function that releases the lock |
| `store.py` | The R2 record store (SigV4 by hand, `run/` keys only, exclusive create by `If-None-Match: *`, listing paged). |
| `fw.py` | The Azure MySQL firewall rule of one box: a global IPv4 only, one rule named by the stem, read back; GitHub OIDC to an ARM token. |
| `logsafe.py` | What START may print (MUST 25): mask forms, 8-character ids, a refusal is a step and a code. |
| `rundoc.py` | The signed round baseline at `run/<run_id>/baseline.json`. |
| `baseline.py` | START reads the account baseline from the API; fixed refusal codes (`D1_ZERO_TABLES`, `BASELINE_STEM_NAME`, `HYPERDRIVE_GUARD`...). |
| `start.py` | The START CLI: `gate`, `start`, `cleanup`. Pins, plan, lock, write-ahead record, baseline, preflight, mint, create, firewall, release. `start_one_box` serves COLLECT's one re-run. |
| `build_kinds.py` | Permission names to group ids; a name the listing does not hold exactly once is a refusal and nothing is written. |
| `check_kinds.py` | Token life against the arm budget, Browser Run Write, Azure kind against `mysql_host`. |
| `render.py` | The job text of every planned job through `preflight.build_text` (in a child process, because importing preflight blocks the network), plus a sha256 per job and a receipt check. |
| `collect.py` | `run_collect(store, ops, now)`: one COLLECT pass (verify, deadline, revoke before fetch, scan, classify, teardown, one re-run, close). `classify.py` scoring and ends; `repeat_read.py` reads and signs the repeat results of a box and `verdict.py` makes the verdict by test name from them (#4732); `cstate.py` COLLECT's signed state; `outbox.py` the signed copy of what a closing pass must still deliver (#4760); `results.py` rows, artifact schema and the results PR; `collect_io.py`, `r2.py`, `app_auth.py` the outside world (a record GET is tried at most 3 times, only on no answer, 429 or 5xx, and one pass adds at most about 180 s of retries, #3843; LIST, PUT and DELETE are sent once); `collect_main.py` the two job entry points; `rfakes.py` the round fakes. Failure classes: runbook section 12. |
| `teardown.py` | COLLECT's owned-delete rule (#2762): a Vultr DELETE only after the label read by id just before is `pfbox-<stem>` of a stem in the verified record; an Azure rule only when its name is the stem on one of the five fixed hosts of the stem's lane; a box token by id with its name `<stem>-cf`. Every item is read back; one not proven gone is KEPT. Leftovers are found by LISTING with the grammar. `fakes.py` is the fake the tests drive it with. |

Stem grammar: `^cq[a-z0-9]{4}[pw]-b[0-9]{2}$` (for example `cq7k2mp-b01`).

Token life is the arm budget (the `box-job.sh` formula) plus 3600 s, at most 24 h. A round gives each suite arm 14400 s. The canary gives 1800 s, the smallest value `box-job.sh` accepts (line 628), and keeps every arm of every job.

Limits, stated: the fixed host set and caps are copies of `broker/parallel.py` values, not read from it (the broker is being refactored in parallel); a drift between them is not tested here. The rendered text of a job is about 117 KB, under the broker `MAX_JOB_BYTES` (262144); the preflight, not this package, checks that.

Tests: `plan_test.py`, `sha_test.py`, `record_test.py`, `teardown_test.py`, `classify_test.py`, `collect_test.py`, `results_test.py`, `main_test.py`, `workflow_collect_test.py`, `rotation_test.py`, `rotation_mutants_test.py`, `store_test.py`, `fw_test.py`, `logsafe_test.py`, `workflow_test.py` and `start_test.py` (START end to end against fakes, with the real offline preflight), wired in `.github/workflows/ci.yml` next to `preflight-test.py`.

## Reading latency data (#3062)

Run `python3 -I tests/conformance/round/main_test.py` for the archive
reader. A released `latency.txt` can contain up to 4096 bytes. A larger
released file gives only the `latency.big` marker. An unreleased file
gives neither entry. The test blocks extraction in both refusal cases.
Run `python3 -I tests/conformance/round/collect_io_mutants_test.py`
to check that bypassing the release list or the size limit fails the test.

## The box log reader (`boxlog.py`, pf#3325)

`python3 -I tests/conformance/round/boxlog.py read --stem <stem> [--last N] [--since <unix>] [--run <runid>]` prints the lines a box shipped to `pf-box-log`, read through the Workers Observability query API. The token is `CF_OBS_READ_TOKEN_LEAD` in the environment (never argv), checked against its pin before the first call. It is the lead-only reader `lead-boxlog-read` (TM-BS1219 N12, epic #3327) and has its own name in `secret_pins.json`: `CF_OBS_READ_TOKEN` is the CI token (COLLECT), a separate token, and the two never share a pin list (pf#3413). Its pin is the one entry of `CF_OBS_READ_TOKEN_LEAD`; a lead token with no pin is refused `PIN_NOT_DEFINED` (fail closed).

- Exit codes: 0 lines, 2 usage, 3 no lines, 4 API error (HTTP status and a fixed code, never the body), 5 refused (token pin, stem or run), 6 `--public` from the command line (a command line cannot prove a round state).
- Every line is data written by a box. It prints behind `box> ` under a fixed header, and it is never an input to a verdict (TM-BS1219 N3).
- Public output is `boxlog.public_render`, called by COLLECT with a proof built from the verified record (closed, stem torn down, sha on main). There is no `--closed` flag any more (pf#3364). `ops.sha_on_main` is unwired in the cloud job (shallow checkout, no GitHub token), so no public output exists yet.
- COLLECT (`collect._stream_fill`, pf#3325 part 2) uses a streamed line for one thing: the end `line` of a box that ended with none, marked with fixed words. It reads only after the box token is proven revoked and the log key reads 404 in the same pass; the KV-404 check needs `CF_BOXLOG_KV_TOKEN`, wired by #3362; until then it is unproven and the stream is withheld (`STREAM_WITHHELD`). It never decides a verdict.
- Limits: 20 s timeout, 4 MiB answer, 2000 rows, 7 days of window. A row that does not match the strict schema (exactly `k`, `stem`, `run`, `seq`, `line`; `line_ok`) is dropped and counted.
- The field names the Worker logs (`k`, `stem`, `run`, `seq`, `line`) and their place in the query answer (`source`) are proven by live reads of the four boxes of canary `cqm5vm` (2026-12-20, pf#3326), one of them after the box was destroyed. The constants are at the top of `boxlog.py`. How the lead uses the reader in a round is in `docs/runbooks/conformance.md`, "Reading a box's own lines".

## The rotation release input (pagefeather#3604)

`rotation.py` reads `rotations/<run_id>.json` and its `.sig` (an `ssh-keygen -Y sign -n pf-conformance-rotation` signature by a key in `rotation_signers`) and hands the broker the verified bytes as the plan input `rotation.json`; `broker.apply_token_rotation` then accepts the one `{old_id, new_id}` pair of the `tokens` kind only against the live account. `rotation_guard.py` refuses a resident-token rotation while `run/LOCK` exists. The procedure and its limits are in `docs/runbooks/conformance.md`, "Rotating a resident conformance token". Tests: `rotation_test.py`, `broker/tests/test_3604.py`; the mutants run in CI only (`rotation_mutants_test.py`).

### Repeat a signature test (#3859)

Run `python3 -I tests/conformance/round/rotation_test.py`. The helper
removes the previous signature before signing the same test path again.
It closes standard input to the signer. The control changes the payload
and checks that only the new signature verifies the new bytes.
The keys and files belong to the temporary test directory.

### When START knows the box IP (#2845)

Keep the current token scope. START cannot bind a token to a verified box
address at mint time. In `start_one_box` it mints and records the token,
then creates the instance. The runner address belongs to the runner.
A plan value would be a claim about a box that does not yet exist.

For an Azure job, START gets the instance ID after creation. It reads
the instance by ID, checks its label against the box stem and validates
the returned address. It opens the database firewall for that one address
before releasing credentials. That rule does not restrict the API token.
Token policy, expiry and revocation still apply. A leaked token could be
used from another address until it expires or is revoked.

To add an IP condition, first separate box allocation from token minting.
Verify the egress address used for API calls and preserve cleanup on a
failed mint. Do not use the runner IP. Run
`python3 -I tests/conformance/round/start_test.py` to check the present
order with local services.
