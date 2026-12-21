# Parallel WordPress reads with Durable Object SQLite

Local experiment for the queue observed in #3668. Run from a disposable
checkout. The build replaces generated runtime files. Tested with Node
26.15.1 and a global Wrangler 4.107.0 (its Miniflare and esbuild packages).

```sh
npm ci --prefix runtime --ignore-scripts --no-audit --no-fund
bash runtime/prepare.sh
WOO=0 bash runtime/build.sh
node research/dosql-parallel/run.mjs
```

The runner starts a temporary loopback workerd instance. It installs WordPress
on a primary and runs two more copies of the PHP runtime in separate Worker
scripts with independent Durable Objects. No D1 binding, external site or
account is needed. The runner blocks outbound fetch and uses a random local
token. Never deploy this fixture or supply real data.

The in-memory build replaces one call in php-message.mjs and fails if that
call moves or changes. It uses the engine's sqlRun for row and parameter
handling. Each reader keeps its PHP lock. During each pair the first SQL
call waits for the other reader to reach the same point. A timeout fails
the test. This proves overlapping PHP requests across scripts. The test
does not measure simultaneous CPU execution or hosted throughput.

## Observed on 2026-12-21

Base a01c9aa3, engine e43d4cb15, WordPress 7.2, no WooCommerce, object
cache disabled. The primary warmed the REST post and homepage before the
snapshot. The test bypasses the page cache. The command above exited 0.

| Per render | SQL statements | SQL RPCs to primary | Version RPCs |
| --- | ---: | ---: | ---: |
| REST post, remote SQL | 22 | 22 | 0 |
| REST post, local SQLite | 22 | 0 | 1 |
| Homepage, remote SQL | 31 | 31 | 0 |
| Homepage, local SQLite | 31 | 0 | 1 |

Counts exclude setup, the test barrier and the initial snapshot. Use the
runner's mode lines for SQL counts. The normal perf counter misses statements
intercepted by the research hook. Seven pairs passed. The first remote pair
ran before either reader had a database copy. Both local readers refused a
stale render after a primary update. Both returned the new title after applying
the update and on the next unchanged read. The HTML checks require the block
theme's title marker and the updated title. REST checks cover ID, title and body.

The Pagefeather undo log restored a changed post title on explicit rollback.
Separate controls checked that a failed atomic update left both title and
version unchanged, a skipped version failed, and an attempted row update
through the read helper rolled back.

## Scope

Only the primary writes between read pairs. The test copies a small, idle
database once. It transfers one post title and version together on the version
call. A single controlled SQL update publishes that pair using transactionSync.
This does not capture general WordPress writes, coordinate concurrent writers,
or replicate the undo log. A reader more than one revision behind would
need a history or a fresh snapshot. The SQL filter is a fixture check only.
Plugins, side effects, mixed reads and writes, crash recovery and cache
invalidation still require tests. No production route or deployment changes.

Next measure hosted RPC latency and successful renders per second with the
same pages and a single-object control. Remove the test barrier for timing.
Track errors and check response bodies at each concurrency. Test a real
WordPress edit, rollback and reader restart before expanding the route set.
