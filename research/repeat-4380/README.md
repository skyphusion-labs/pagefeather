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
| `gate.mjs`, `ledger.php` | The only routes: the product read, the ledger writes, the audit |
| `fixture.py`, `db_setup.py` | SQL for a fresh private copy of the sample store |
| `prepare-arm.sh`, `seed.py`, `check_arm.py` | The build of one arm, and the proof that its runtime files are unchanged |
| `wfp.py` | Render, deploy with read-back, remove |
| `load.py`, `trial.py`, `reconcile.py`, `check_history.py` | Client, operator steps, SQL receipts |
| `forced.py` | Client timeouts on a known fault |
| `export.py`, `join.py` | Workers Logs to a file, then one class for each request |

## What the observer logs

Request id, time, age, open phase (`connect`, `query` or `none`) and its age, call counts, time in
finished calls, failed calls, numeric status, a random isolate id and the colo. No SQL, argument, error
text, header, address or token. It adds no `waitUntil`, timer, retry or await, and each wrapped call
returns the promise of the original call. A call with no certain request is counted as `unknownCalls`.

## Order

Before the run, name in the change request: the MySQL server, the dispatch namespace, the KV, and one
empty database and Hyperdrive config for each window. The private sample store and everything made from
it stay private and are never committed.

1. Make the infrastructure (`deploy/wfp/terraform/shared` for the namespace and KV). One client machine,
   4 vCPU, for all windows.
2. Pin the `main` commit. Use it for all three `main` windows.
3. For each arm, in a clean checkout of that commit:
   `research/repeat-4380/prepare-arm.sh <checkout> <sha>`. Keep the JSON line it prints.
4. Windows alternate, three for each arm: `c2280e45`, `main`, `c2280e45`, `main`, `c2280e45`, `main`.
   Each window has its own database and Hyperdrive config, and the same origin connection limit.

## One window

`W` is the window name (`c1`, `m1`, ...), `D` a new private directory for it.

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
python3 -B export.py --service site-a --from T0 --to T1 --out $D/site.jsonl
python3 -B export.py --service NAME --from T0 --to T1 --out $D/dispatcher.jsonl
python3 -B join.py --client $D/client.json --logs $D/site.jsonl --logs $D/dispatcher.jsonl --audit $D/final-120.json --out $D/joined.jsonl
python3 -B wfp.py remove --run $D ...the same arguments...
```

`wfp.py deploy` stops unless both scripts read back with every request sampled, invocation logs on and
query strings redacted. `export.py` exits 1 when it saw no event or an unredacted credential header.

Save before teardown, and have a second person read: the client file, the three audits, both log
exports, the join output, the `check_arm.py` line, the settings read-back, and the database metrics.
Destroy everything within 12 hours.

## Before the first window: forced client timeouts (both arms)

```sh
python3 -B forced.py --config $D/client.config.json --mysql-cnf mysql.cnf --database NAME --out $D/forced.json
# export the logs as above, then
python3 -B join.py --client $D/forced.json --logs $D/site.jsonl --logs $D/dispatcher.jsonl --out $D/forced-joined.jsonl
```

| Case | Fault | Expected class |
|---|---|---|
| a | table lock 20 s, client limit 10 s | `query`, or `finished-late` with `queryMs` near 20000 |
| b | 24 requests, limit 1 s, all abandoned | `queue` for most, `query` for the head |
| c | lock released 1 s after a 10 s limit | `finished-late` |

Read in the rows whether an `abort` line arrived through the dispatcher. If none did, the phase at the
client's limit is read from `connectMs`, `queryMs`, `lockWaitMs` and `ageMs`, and the result says so.

## Reading the result

`join.py` gives one class for each request: `completed`, `never-started`, `queue`, `connect`, `query`,
`finished-late`, `cancelled`, `unknown`. A lost or sampled line leaves `unknown`. State `fullRecordShare`
for each window. A window in which a timed-out request has no record does not explain #4377. The
observer and the log settings are on every arm, so they are a condition of the result: state it.

## Limits

- The connect wait cannot be forced on a live site. `tests/observer.test.mjs` proves the observer for it.
- Local `workerd` reports a client disconnect to the Worker only for a TCP reset, not for a normal close.
  Whether the edge reports the load client's close is measured by `forced.py`, not known before.
- The gate builds its own request without the client's signal, as in the failed run. The runtime
  therefore does not see a disconnect and does not drop an abandoned waiter. The observer listens on the
  client's request and does see it.
- Anonymous GET pages run in the cached `Pages` entrypoint and would be unattributed. The load uses only
  `/wp-json` reads and POSTs, which run in the default entrypoint.
- Lock lines carry no client id. They are joined by the invocation id of the log export.
- The export filter assumes the service name of a user Worker is its script name. Check the first export.
- Cache counts come from the runtime's `perf` line, not from an `x-load-cache` header.

## Tests

```sh
npm ci --prefix deploy/tools
node --test research/repeat-4380/tests/*.test.mjs
python3 -B research/repeat-4380/tests/tools_test.py
python3 -B research/repeat-4380/tests/ledger-controls.py
```
