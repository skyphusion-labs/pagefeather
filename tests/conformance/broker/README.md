# The parallel conformance broker (mr1214)

## Run boundaries (#2835)

The caller supplies the owning run stem separately from the object key.
The signer checks the lane and the full `box/<stem>/` prefix. It rejects
dot segments. A sibling run in the same lane cannot share this prefix.

Both scan paths take token values and IDs from all boxes held by this
process. Each box is read under its own lock. This is a snapshot per box.
A later COLLECT process cannot recover values that START already erased.
For class (b), the sweep logs the scope, resource kind and count. A sweep
without a run stem uses the lane prefix. It omits names and credentials.

Issue #2545, epic #2548. Since #2760 the START and COLLECT workflows import it (see the next section); it is not part of the product. It runs the conformance boxes of one **lane** at a time, several boxes at once, on a Cloudflare account that
also holds the live stack. Its controls are ernst's threat model TM-MR1214 (#2548, comment 7716275667). Each MUST that this file carries has a unit test with a red case.

Base: the rc1212 broker v4 as ernst passed it in R6 (`broker4.py`, sha256 `f20e3a2e6f8efef5acb912eb0ee8b52057babc0d339ab55834e19f6be2867f30`). This directory is a rewrite of that file
for parallel boxes. What changed is listed under "Diff from the R6 base".

## The library on ubuntu-latest (#2760, epic #2758, TM-CA1216 MUST 4, 17, 25)

Since #2760 the broker is a LIBRARY, not a laptop process. The seat hand-over (`seat`, `take_job`, `hand_over`, `seat_note`), the `fcntl` lane lock, the long-lived run loop, `--lanes`, the
lead directory and `lanes.json` are gone. No `sudo`, no `stat -f`, no laptop path (a test greps for each). Two GitHub Actions workflows import it: START (#2761) and COLLECT (#2762).

* Config is fixed: `config.py` holds the plan, region and the account prefix (the test account only). `parallel.py` defines the lanes and caps. The account ids, the results bucket, the zone, the Azure hosts and the region are repo constants too (MUST 31.4):
  no decision value comes from the environment, and a constant not yet set (None) refuses by name. The round tag (`cq` plus 4 of `[a-z0-9]`, made by START) is an argument, never read from a run record. Owned stem grammar: `^cq[a-z0-9]{4}[pw]-b[0-9]{2}$`.
* Secrets and plan data are passed in as the `inputs` dict of `configure_round(lane, tag, inputs, run_root, env)`: `mint.tok sweep.tok vultr.key box.env kinds.json perm_allow.json baseline.json
  assign.json mode.json receipt`, plus `azure-admin-<server>.env` per host. The workflow maps its secrets to these keys; the library reads no file of a lead.
* Steps (each pure, each with its refusals): `verify_job`, `mint_box_token`, `create_box`, `release_creds`, `revoke_box_token` (list by exact name, delete by verified id, then list again), `fetch_outputs` (requires proof in this process that the token name is absent), `scan_outputs`, `sweep_by_grammar`, `owned_delete`, `owned_vultr_delete` (label must be `pfbox-<stem>`), `owned_azure_rule_delete` (rule name must equal the stem),
  `destroy_box`. `run_job` composes them in one process.
* Secrets are checked against pinned hashes (MUST 31): `pins.load_secret(NAME)` is the one entry point that reads a secret from the environment. The pin is
  `sha256("pf-conformance-pin-v1" NUL NAME NUL value)` in `tests/conformance/round/secret_pins.json` ({NAME: [pin, ...]}, at most 2 per name, current and next of ONE secret; a second token gets its own name). A missing, empty or unpinned value is refused with a
  fixed code and the NAME. `python3 -I pins.py NAME < value` prints a pin.
* Logs cut every id to 8 characters (`clip_ids`) and never print an API response.

The sections below describe the rc1212/mr1214 design the library grew from. Where they name `lanes.json`, `--lanes`, the seat or the lead directory, the library section above governs.

## Files

| File | What |
|---|---|
| `broker.py` | The broker library. CLI: `--selftest`, `--scan P --tag cqXXXX --lane LETTER --receipt PATH`. |
| `config.py` | The fixed config: plan, region, lanes, caps, the account prefix, the tag grammar. |
| `parallel.py` | The pure control library: the lane file schema, the owned-name function, the delete gate, the locks, the halt file, the caps, the receipt check. Importable, no network. |
| `make_lead_baselines.py` | Builds the account baselines from the lead's read files. `python3 -I make_lead_baselines.py TAG IN_DIR OUT_DIR` (lanes from `config.py`). |
| `run_tests.py` | Runs every unit test; prints the count; exits 1 on a failure, a skip or a count below the floor. |
| `tests/` | The unit tests (offline; every id is fake) and `tests/shape/`, synthetic API shapes. |

## Run the tests

```
python3 -I tests/conformance/broker/run_tests.py
python3 -I tests/conformance/broker/broker.py --selftest
```

Both run in CI (`.github/workflows/ci.yml`, step "Conformance content and runner, offline"). They use no account, no network and no credential. `python3 -I` keeps the script directory off
`sys.path`, so `broker.py` adds its own directory, and `run_tests.py` sets the paths itself.

## The lane file (`lanes.json`, MUST 2, 8, 10)

Historical (before #2760): the lead kept it outside the repo and passed it with `--lanes`. Now `config.py` builds the object in process (`lanes_obj`) and nothing is read from a lead directory. The broker takes no lane, account, path or bucket from anywhere else. `parallel.parse_lanes` is strict: unknown keys, a
wrong type, a prefix that does not match its lane letter, a prefix that is a prefix of another, a lane or declared user on the results account, or a lane on an account not listed, is refused.

```json
{
  "schema": 1,
  "run_root": "/abs/run-root",
  "seat": "seatuser",
  "paths": {"lead_dir": "/abs/lead", "seat_dir": "/abs/seat", "vultr_key_file": "/abs/vultr.key"},
  "accounts": {"11111111111111111111111111111111": {"token_shape": "account", "zone_id": "33333333333333333333333333333333"}},
  "results": {"account": "22222222222222222222222222222222", "buckets": {"p": "mr1214p-results", "w": "mr1214w-results"}},
  "lanes": {
    "p": {"account": "11111111111111111111111111111111", "prefix": "mr1214p-", "max_boxes": 12, "parallel": 3, "zone": true},
    "w": {"account": "11111111111111111111111111111111", "prefix": "mr1214w-", "max_boxes": 12, "parallel": 3, "zone": false}
  },
  "declared": {"l": {"account": "11111111111111111111111111111111", "prefix": "mr1214l-", "parallel": 1, "owner": "#2549"}}
}
```

The ids above are fake. The account of a lane is data: two lanes may share an account (the lead ruled that lanes P, W and #2549 share one on 2026-12-14). `parallel.py` refuses a lane on
the production account (`FORBIDDEN_ACCOUNT_PREFIXES`) until a written decision lifts it. `zone: true` is the one lane whose boxes may use the zone (serial zone kinds only).

Historical, before #2760. Lead files (`lead_dir`): `baseline_<account8>.json` per account (shared by every lane on it); per lane, `lane-<letter>/{mint.tok, sweep.tok, kinds.json, perm_allow.json}`, and
`azure-admin-<server>.env` for an azure kind (one per sprint server of the lane; the broker refuses the retired `azure-admin.env` input even if the per-server input is present). Each lane also has its own `run_root/lane-<letter>` state dir.

## What the broker does (summary)

* One process per lane (flock on `run_root/locks`, MUST 2). Boxes run on threads, up to the lane's `parallel`; a lane makes at most `max_boxes` boxes.
* The box stem is the plan's: `<lane prefix>bNN`, taken by an exclusive create, single-use (MUST 3). Every name a box makes starts with its stem (`parallel.owned`): `S*`, `site-S*`,
  `wp-S*`, `wp-wfp-S*`, `wp-wfp-probe-S*`, `pf-sa-S*`, with the hyphens kept or removed (`cq7k2mpb07a` is box `cq7k2mp-b07`'s). A longer run id is not the box's: `b07` does not own `b070`.
* The box environment names (`NAMESPACE`, `WFP_OUTBOUND`, `WFP_SITEMAP_TITLE`, `WFP_PROBE`, `WFP_STATE_BUCKET`) are the broker's and a job cannot change them (MUST 4). The product already reads
  them (`deploy/wfp/lib.sh`); no product change is needed.
* The sweep after a box judges four classes (MUST 6): a owned (swept), b declared-other (a sibling box, another lane, #2549: reported, never judged), c baseline (never deleted; a change or a
  missing item is not clean), d unknown (left; not clean). `check_delete` (MUST 5) refuses a name that is not owned, or is in the baseline, or is a results bucket or a singleton, or a token
  of the broker's own; and for a kind deleted by id it reads the name by id again right before the DELETE. A baseline that holds a name of any mr1214 shape refuses the start.
* A resident bucket is judged by presence in the bucket list and by an object count that FELL (pagefeather#3097): a count at or above the baseline passes, and a rise is listed in `accepted` (the log line holds only the words `r2-count-rose`). LIMIT: the count does not see an overwrite in place, one delete plus one add, or a plant in a bucket a live site writes; scope, not a count, is the control for those.
* A lane-wide sweep runs only when no box of the lane is live (MUST 3).
* `pf-purge-budget` (one per account, no prefix) is accepted present or absent and never deleted (MUST 12).
* A halt writes `run_root/halt/<account8>.json`; every lane on the account reads it before every mint; it deletes every live box's tokens first, then destroys the boxes (MUST 7).
* An `exclusive` kind (the c1 row) runs only while no other lane lock on the account is held, and other lanes refuse to mint while its marker exists (MUST 9). The marker is written first,
  then the other locks and markers are read, and a refusal removes it, so two lanes that begin at once never both pass. #2549 holds no lane lock and the broker cannot see it run, so a c1 row
  also needs the lead's record `lane-<letter>/c1-idle.json`. Set `account` to the account ID and `idle` to the list of every declared user of the account.
  Set `recorded_utc` to an observation at most 30 minutes old and `hold_until_utc` to a time that covers the full token lifetime.
  Use `YYYY-MM-DDTHH:MM:SSZ` for both times. The broker checks the record before it starts the row and again before it mints the token.
* The parallel caps on an account (the declared users included) fit in the FREE Hyperdrive configs: 25 minus the configs the lead's baseline holds (checked at the preflight, MUST 9).
* Results sit on the results account, which is in no lane and holds no box token (MUST 8). A presign is limited to `box/<lane prefix>*` of the lane's own bucket.
* Box tokens are account tokens named `<stem>-cf`, 3 h at most, up to 24 h only for a kind that states `life_reason` (MUST 14); a token is gone only when its own verify reads 401.
* The database host is one of six exact hosts (the five `parallel.SPRINT_AZURE_HOSTS` and `parallel.LEGACY_LATENCY_HOST`), bound per job and per lane (`mr1214p-mysql-N` for lane p only, `mr1214w-mysql-N` for lane w only, `rc1212-mysql` for the latency lane l only); the live server name is refused in every form (MUST 17, 20c).
* At the start, every job of the lane whose kind is azure must have a host in the receipt, and a host on a job of another kind is refused. An azure kind in `kinds.json` with no azure job this round refuses the start (drop the kind or add the job).
* `--scan P --lanes PATH --lane LETTER --receipt PATH` expects the `azure-admin-<server>.env` of every host the receipt binds to a box of the lane: a missing file is a MISSING line and exit 2.
* No Free-account logic, no tfstate guard, no PlanetScale (the helper functions are still in `broker.py` as dead code, parked on #1805).

## The preflight receipt (MUST 21)

`tests/conformance/preflight.sh` (#2546, rollins) writes a receipt only on a full pass: `{"receipt": {...}, "digest", "checks", "failed": 0, "caps", "created_utc", "result": "pass"}`.
`digest` is the sha256 of the canonical JSON (`sort_keys`, separators `,` and `:`) of `receipt`. The broker refuses to start unless `parallel.verify_receipt` passes:

* the wrapper says pass, zero failures, and the digest is the digest of its `receipt`; the keys are exactly `parallel.RECEIPT_KEYS`; `receipt_format` is 3;
* every job has a sha256, a box and a kind; no two jobs have one box; every box is a stem of a lane in `lanes.json`;
* every lane the receipt names is in `lanes.json` with the same account and prefix, and this broker's lane is one of them; `lanes_sha256` and `caps_sha256` are the hashes of the receipt's own
  `lanes` and `caps`;
* `caps.lanes.<letter>.{max_boxes, parallel}` equal what `lanes.json` installs; the highest box number (or the box count) plus `retries` is within `max_boxes`; `parallel.check_caps` passes
  (the parallel caps on the account, the declared users included, are at most 25, the free Hyperdrive limit);
* `rules_sha256`, `preflight_sha256` and `box_job_sha256` are the hashes of `tests/conformance/preflight/broker_adapter.py`, `tests/conformance/preflight.py` and
  `tests/conformance/box-job.sh` as they are now. A file that is not there refuses;
* `broker_sha256` names every `*.py` of `tests/conformance/broker/` (`broker.py`, `config.py`, `make_lead_baselines.py`, `parallel.py`, `pins.py`, `run_tests.py`) with its sha256, and the set and each hash are the files as they
  are now; `lanes_file_sha256` is the sha256 of the bytes of the `lanes.json` the broker parsed (read once, hashed and parsed from the same bytes); `kinds_sha256.<letter>` is the sha256
  of the lead's `lane-<letter>/kinds.json` (ernst #2559 finding 7). A changed broker file, lanes file or kinds file after the preflight refuses the start.

`kinds.json` is checked against `kinds_sha256` again each time the main loop reads it and right before each box's mint: a change while the broker runs halts the lane.

Each job is checked again when it is taken: the file must be a job of the receipt (the attempt id is the job name) and its sha256 must be the receipt's. A changed job is refused. The box
of a job is the receipt's `boxes[job]`; a job of another lane is skipped.

The receipt's `kinds` map records each job's `SITE_KIND`. The assignment
selects a row in the lead's `kinds.json`. Several rows can use the same
site kind. The `kinds_sha256` check covers the file bytes. It does not
tell the broker whether a job can use Azure.

For each Azure assignment in this lane, startup checks the receipt's
`SITE_KIND` and requires a host (#2841). Only `a` and `approach-a` pass.
The broker refuses both SQLite tiers and unknown tiers before minting.
A plain assignment cannot carry a host.

Format 3 has no separate provider field. In `preflight.py`, `host_problems`
requires a host for `MYSQL_PROVIDER=azure` and refuses one for other
providers. Run `python3 -I tests/conformance/broker/run_tests.py` to
check the two allowed tiers and the three refusals.

The broker checks only the shape of `fixtures_sha256` because it has no
fixture inventory. It does not check `round`.

The preflight (#2552) writes this format since #2562: it reads the lead's `lanes.json` with `read_lanes`, takes the lane letters, full account ids, prefixes and caps from it, and runs `verify_receipt` itself before it writes the receipt (`preflight.py`, check `broker-accepts-receipt`).

## Module API (for the preflight, #2546)

`parallel.py` is pure; import it with `sys.path`. The calls the preflight needs:

```
parallel.parse_lanes(obj) / load_lanes(path)               the strict lane file; raises Refused
parallel.owned(stem, name) -> bool                          THE owned-name function (hyphens kept or removed)
parallel.lane_owned(prefix, name) / prefix_shaped(...) / round_shaped(name)
parallel.box_env(stem) -> dict; check_box_env(stem, env)    the names the broker sets; a job's env is checked against them
parallel.live_server_ref(text) -> bool; host_ok(host)       the live server in any form; the exact sprint host
parallel.check_life(life_s, reason=None)                    3 h, or up to 24 h with a reason
parallel.check_caps(lanes, lane, planned, retries) -> dict  the caps of MUST 9
parallel.verify_receipt(wrapper, lanes, lane, file_bytes)   the broker's start check
parallel.make_receipt(rcpt_dict) -> wrapper                 the wrapper bytes, for tests
```

`broker.py` has the same rules for the checks that need account state (`check_scopes`, `validate_creds`, `compare`, `check_token_body`).

## Diff from the R6 base

`diff -u broker4.py broker.py` is large (about 40 percent of the lines changed); the review reads these themes instead. The R6 gates that are kept are marked in `broker.py` by their
TM-RC1212 and TM-v3 numbers.

* Added: `parallel.py`; per-box state (`_PerBox`, thread-local), a threaded `main`, `--lanes --lane --receipt`; the owned-name function and the delete gate; the four classes; the halt file;
  the exclusive row; the receipt; per-box Vultr filters; the results bucket per lane; the 3 h token life.
* Removed: the hard-coded account ids and laptop paths; the Free-account user token mint and its two token lists; the tfstate guard; `instance.json`; PlanetScale (the calls; some helpers
  remain); the single run lock; `is_sprint_name` (the grammar of a box stem is `cq<4>[a-z]-bNN`, and a delete gate takes only the lanes `p` and `w`; the tag of the closed sprint `mr1214` is no stem, and only the shape check of a baseline still knows it).
* Changed: the Azure host rule from a pattern to the one exact host; the sweep from the whole account to one box; token names to `<stem>-cf`; the selftest (607 controls) and the mutation list.

## Run the baseline tests alone (#3104)

From `tests/conformance/broker/tests`, run
`python3 -m unittest test_baselines`. The refusal case uses
`unittest.mock.patch.dict` to replace the constants for that test.
The module imports its own mock support so the check also works when
it runs first. This test uses local fixtures only.

## Known limits

* Tests stand in for Cloudflare, Vultr and R2 with fakes. A fake proves the decision path, not the live API. For live canary evidence, see the [round results](../../../docs/results.md) for `cq5a23` and `cq61u7`.
* The names of a box depend on the product reading `NAMESPACE`, `WFP_OUTBOUND`, `WFP_SITEMAP_TITLE`, `WFP_PROBE` and `WFP_STATE_BUCKET` and on `box-job.sh` building names that start with the
  stem. The broker checks the names it sees in the account after the fact (class b and d), not the names a job would have made.
* The lead's read tokens and the baseline files are lead data; `make_lead_baselines.py` can only refuse a shape it can see.
* The dead PlanetScale helpers, and some rc1212 doc strings, are parked on #1805.

### Check the Azure inputs (#2840)

Run `python3 -I tests/conformance/broker/run_tests.py` from the repo root.
At 4ae2849e the receipt has format 3. It binds the hosts to jobs.
The assigned kind comes from `assign.json`. The broker reads credentials
from the inputs passed to it. It does not scan a lane directory.

In `tests/test_preflight.py`, the valid server and input allow startup.
The negative controls remove either server input, omit a required host,
give a paid box a server from lane w, or add the retired shared input.
The last case passed startup at 4ae2849e. The broker now refuses it before minting.
These tests use local fixtures and make no claim about a live server.
