# The repeat that decides #4377 (#4380)

One harness, two arms: `c2280e456bcb7ff006221cc9be126195d5f612db` and one pinned commit of `main`.
Approach A on Workers for Platforms, Hyperdrive with its query cache off, MySQL. Each window is 96
readers and 4 writers for 120 s on eight products, with a 35 s client limit on the response headers.
It is a research tool: keep it out of normal deployments.

## What is in a window

| File | Role |
|---|---|
| `entry.mjs` | The Worker entry: observer outside, gate inside, the arm's runtime unchanged |
| `observer.mjs` | One line at request start, at response, and at client disconnect |
| `gate.mjs`, `ledger.php` | The only Worker routes: the product read, the ledger writes, the audit. See "Two forms of the gate" |
| `fixture.py`, `db_setup.py` | SQL for a fresh private copy of the sample store |
| `prepare-arm.sh`, `seed.py`, `check_arm.py` | The build of one arm, the proof that its runtime files are unchanged, and the files that differ between the arms |
| `wfp.py` | Render, deploy with read-back, remove. The settings are those of the failed run; a test pins them |
| `load.py`, `trial.py`, `reconcile.py`, `check_history.py` | Client, operator steps, SQL receipts |
| `forced.py` | Client timeouts on a known fault |
| `export.py`, `join.py` | Workers Logs to a file, then an outcome and a wait for each request |

## What the observer logs

Request id, time, age, open phase (`connect`, `query` or `none`) and its age, call counts, time in
finished calls, failed calls, numeric status, a random isolate id and the colo. No SQL, argument, error
text, header, address or token. It adds no `waitUntil`, timer, retry or await, and each wrapped call
returns the promise of the original call. A call with no certain request is counted as `unknownCalls`.

## Order

Before the run, name in the change request: the MySQL server, the dispatch namespace, the KV, and one
empty database and Hyperdrive config for each window. The private sample store and everything made from
it stay private and are never committed.

1. Make the infrastructure (`deploy/wfp/terraform/shared` for the namespace and KV). One new client machine,
   4 vCPU, for each window (#4384).
2. Pin the `main` commit. Use it for all three `main` windows.
3. For each arm, in a clean checkout of that commit:
   `research/repeat-4380/prepare-arm.sh <checkout> <sha> <sha of the other arm>`. Keep the JSON line it prints.
   The result must list its `runtimeFilesThatDiffer`: a difference in outcome can come from any of them.
   The observer wraps `LeanMysql.connect` and `query`, the Hyperdrive path. It does not see the connect of
   the opt-in direct MySQL path (#4316), which this run does not use.
4. Windows alternate, three for each arm: `c2280e45`, `main`, `c2280e45`, `main`, `c2280e45`, `main`.
   Each window has its own database and Hyperdrive config, and the same origin connection limit.

## Settings

The site vars, data rule, asset settings, limits, flags and date are those of the failed run (#4377). As in
that run, the asset folder holds only the `_pf` tree: `prepare-arm.sh` makes `runtime/build/trial-assets`,
and `wfp.py deploy` stops if a file in it is outside `_pf/`. Four things
are added on both arms, so name them in the result: the observer, the observability block,
`DISPATCH_PERF_LOG` and `enable_request_signal` on the dispatcher.

## Two forms of the gate

`wfp.py deploy` takes `--client-signal`. It sets `GATE_CLIENT_SIGNAL = "on"` on the site script and changes
nothing else. Name the form in the record of each window.

| | Default (no flag) | `--client-signal` |
|---|---|---|
| The runtime's request | Its own, with no client signal | Follows the client's abort signal, as a real client's request does |
| Can test | The failed run of #4377 in its own form. What the runtime does when it does not learn that a client left | What a runtime that passes `request.signal` to the PHP lock does on a disconnect |
| Cannot test | Any path of the runtime that starts from the client's signal | The form of the failed run: a result here does not compare with those windows |

The flag is needed but not enough: it only gives the runtime the signal. A runtime that does not pass
`request.signal` to the lock does the same in both forms on the request path. The arms of #4380 are such
runtimes. A test of a waiter that leaves the queue needs that part of the #1359 fix.

Neither form changes what the platform does: it can cancel the invocation of a request whose client left
in both.

## The cached page route (#4408)

`wfp.py deploy --client-signal --pages unredacted|redacted` gives the site the page cache of a real approach A
site and admits one guest page view at the gate. `unredacted` leaves query strings in the site's logs, so use
it only on this bench. `pages.py run` then reads both routes, the cached `Pages` entrypoint and the product
read, with clients that leave early, and `pages.py report` says for each route whether the call got the
signal, ran to its end and released the PHP lock. Deploy, export and remove as in "One window"; `run` takes
`client.config.json` and a MySQL option file, and `report` takes the client file and the site log export.

## One window

`W` is the window name (`c1`, `m1`, ...), `D` a new private directory for it, outside the checkout, mode 700.

```sh
# database: load the scrubbed sample store, then the fixture and the version triggers
python3 -B db_setup.py https://<dispatcher>.<subdomain>.workers.dev > $D/setup.sql   # apply with mysql
python3 -B wfp.py deploy --run $D --namespace NS --dispatcher NAME --kv ID --hyperdrive ID --subdomain SUB --window $W
python3 -B trial.py preflight $D/operator.config.json $D          # makes initial.json
# warm the eight product reads four times, then note `date +%s`
python3 -B load.py $D/client.config.json $D/client.json           # on the client machine
python3 -B trial.py audit $D/operator.config.json $D/final.json
sleep 120
python3 -B trial.py audit $D/operator.config.json $D/final-120.json
python3 -B trial.py reconcile $D/client.json $D/initial.json $D/final.json      # keep the exit code
python3 -B trial.py reconcile $D/client.json $D/initial.json $D/final-120.json  # and this one
python3 -B export.py --service site-a --from T0 --to T1 --keys $D/keys.json --out $D/site.jsonl
python3 -B export.py --service NAME --from T0 --to T1 --keys $D/keys.json --out $D/dispatcher.jsonl
python3 -B join.py --client $D/client.json --logs $D/site.jsonl --logs $D/dispatcher.jsonl --audit $D/final-120.json --out $D/joined.jsonl
python3 -B wfp.py remove --run $D ...the same arguments...
```

`reconcile` prints `result` and, in every result, the `coverage` list: `no committed write on product N`
and `no read on product N`. The first result that applies wins:

- `not audited`: a request failed, so the serial order of the window was not checked. The receipts, the stored
  products and the value of each successful read were still checked: a read may show only a committed value.
  Whether a read showed an older committed value than it should is not checked.
- `not strict`: every check passed, with marked reads from the primary (`--allow-primary`).
- `coverage incomplete`: every check passed, but no commit or no read reached a product.
- `pass`.

Only `pass` is a pass. A wrong value is an error, not one of these results.

A request whose client left can still commit, and an audit reads receipts and product rows in two statements. So:

1. The result of a window is the reconcile of `final-120.json`.
2. Keep `final.json`. If its result differs, the record of the window names each write that landed between the two
   audits.
3. A fault with `final-120.json` is a data fault, whatever `final.json` shows. A fault only with `final.json` is a
   late write only when each row that differs has its receipt in `final-120.json`. Else it is a data fault too.
4. If the receipts of the two audits differ, take one more audit 120 s later and keep it. It can add a fault and
   cannot remove one.

A write that commits after its client left is counted and named in the result.

`wfp.py deploy` stops unless both scripts read back with every request sampled, invocation logs on and
query strings redacted. `export.py` saves nothing when an event holds a token of `keys.json`, holds a
credential header that is not redacted, or has a shape it does not know. It exits 1 when it saw no event.
`deploy` stops unless the dispatcher name, the site script and the site map key are all free, and records them
in `$D/target.json`; `remove` deletes only with the same arguments. After a deploy that stopped part way, run
`remove` and use a new `$D`.
Export before `wfp.py remove`: after its 404 read-back, `remove` deletes `keys.json` and both configs.

Save before teardown, and have a second person read: the client file, the three audits, both log
exports, the join output, the `check_arm.py` line, the settings read-back, and the database metrics.
Destroy everything within 12 hours.

## Before the first window: forced client timeouts (both arms)

```sh
python3 -B forced.py --config $D/client.config.json --mysql-cnf mysql.cnf --database NAME --out $D/forced.json
# export the logs as above, then
python3 -B join.py --client $D/forced.json --logs $D/site.jsonl --logs $D/dispatcher.jsonl --out $D/forced-joined.jsonl
```

| Case | Fault | `outcome` | `waitedIn` |
|---|---|---|---|
| a | table lock 20 s, one read, client limit 10 s | `finished-late` | `query` |
| b | 24 reads, limit 1 s, all left; three bursts | `finished-late` | `queue` for the waiters, `query` for the head |
| c | lock released 1 s after a 10 s limit | `finished-late` | `query` |

The table was the prediction. The live proof of the old build on 2026-12-24 differs: all 73 requests that the
client left have the platform outcome `canceled`, an `abort` line and no `settle` line, so `outcome` is
`cancelled`, not `finished-late`. The site script stopped; it did not run to its end. The PHP lock of a
cancelled run was not released, so later requests on that isolate queued behind it, and case c was answered
503 (`shed`, `stuck`) after 1 s. See #1359. In the default form the gate hides the disconnect from the runtime;
the platform can still cancel a request whose client left. `waitedFrom` says whether an `abort` line decided (it
arrived through the dispatcher) or the settle totals and lock wait.
If no `abort` line arrives for any case, state that in the result.

For case b, `caseB` in the summary gives each burst: how many of the 24 ran on each isolate, and how many
have `waitedIn` `queue`. At least one request must. If none does in three bursts, the queue wait is a gap.

## Reading the result

`join.py` gives each request two fields.

- `outcome`: `completed`, `never-started`, `finished-late`, `cancelled`, `unknown`.
- `waitedIn`, for a request with no answer, at the client's deadline D: `queue`, `connect`, `query`,
  `other` (known time in none of the three), `unknown`.

The rule for `waitedIn`, first match:

1. An `abort` line with an open `query` or `connect` names it when it was open for 80% or more of D. A
   connect older than the runtime's 3 s limit is not named. An `abort` with no open phase is `queue` if the
   lock lines show the run waiting. Else rule 2 is applied first. Then it is `other`, or `unknown` when the
   wait is not known.
2. A wait of 80% or more of D, or a `granted` lock line later than D: `queue`. The wait is `lockWaitMs`;
   without the `perf` line, the time from the `queued` to the `granted` lock line. An `abort` line with an
   open phase that rule 1 did not name is `unknown` from here.
3. No `abort` line, the request lived D or more and `lockWaitMs` is known: `connectMs` or `queryMs` of 80%
   or more of `ageMs` names it. `lockWaitMs + connectMs + queryMs` of 20% or less is `other`. Anything
   between is `unknown`.
4. No settle line, and a `queued` lock line with no grant or release: `queue`.

Rules 3 and 4 are inferences from totals and missing lines; the result says how many rows used each
`waitedFrom`. A lost or sampled line leaves `unknown`. An id with two lines of one kind, or site lines from
two invocations, is `unknown` in both fields and counted in `ambiguousIds`: the address is public and the
lines are written before the token check. Each id has 64 random bits.

`queryCount` compares the observer's `queries` with the runtime's `dbN` for the same invocation. `queries`
is every `LeanMysql` query of the request; `dbN` is every database call PHP made. They were equal for ten
single local requests, cold and warm. They can differ by design: a retried read is two queries, a prefetched
result or a skipped versions read is none, and a one-shot or auxiliary connection is not a PHP call. So a
difference is reported and changes no class.

State `fullRecordShare` for each window. A window in which a timed-out request has no record does not
explain #4377. The observer and the log settings are on every arm, so they are a condition of the result.

## Limits

- `never-started` comes from a missing `start` line, so a lost log line looks the same.
- A `connect` of 3 s or less is 80% of D only when D is 3.75 s or less. In the load windows an `abort` line
  does not name `connect`.
- No live fault forces these; a local test proves each: `never-started` and `cancelled`
  (`tests/tools_test.py`, `test_every_outcome_and_abort_phase`), and the `connect` wait
  (`tests/observer.test.mjs`, and the same `tools_test.py` test).
- Local `workerd` reports a client disconnect to the Worker only for a TCP reset, not for a normal close.
  Whether the edge reports the load client's close is measured by `forced.py`, not known before.
- In the default form the gate builds its own request without the client's signal, as in the failed run.
  The runtime therefore does not see a disconnect and does not drop an abandoned waiter. The observer
  listens on the client's request and does see it in both forms.
- Anonymous GET pages run in the cached `Pages` entrypoint and would be unattributed. The load uses only
  `/wp-json` reads and POSTs, which run in the default entrypoint.
- Lock lines carry no client id. They are joined by the invocation id of the log export.
- The files under `/_pf/*` go to the Worker first. No other static file is uploaded, so no WordPress page
  asset loads in a browser on this site.
- `export.py` was corrected on its first real export: Cloudflare masks a credential header with asterisks, and
  `$metadata.id` is not unique, so only records that are the same in every field are repeats. The log service
  leaves out both ends of a timeframe, so the halves of a split query overlap by one millisecond.
- The export filter assumes the service name of a user Worker is its script name. Check the first export.
- Cache counts come from the runtime's `perf` line, not from an `x-load-cache` header.

## Tests

```sh
npm ci --prefix deploy/tools
node --test research/repeat-4380/tests/*.test.mjs
python3 -B research/repeat-4380/tests/tools_test.py
python3 -B research/repeat-4380/tests/ledger-controls.py
```
