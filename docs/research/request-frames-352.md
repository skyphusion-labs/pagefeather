# The request frame: an isolate reset rolls a request back (#352)

Status: **ON by default for b-dosql** since #589 part 1 (written 2026-11-16; this supersedes the status line of
2026-11-14, "built behind a flag, default OFF"). `REQUEST_FRAMES=off` is the escape hatch on every path
(deploy.sh, deploy/wfp `site add` and `update`, one-click). The evidence is #589 run8 (2026-11-16): 50 of 50
writes killed right after their INSERT by the #730 fault injector were rolled back with frames on, and all 50
were kept while the client was told they failed with frames off. First written 2026-11-14 by rollins (seat
rollins-sb1114d).
- Design: #352 [issuecomment-6881076430](https://github.com/skyphusion-labs/pagefeather/issues/352#issuecomment-6881076430),
  with the lead's rulings.
- Code: `spikes/b2-wordpress/undo-log.mjs`; tests: `tests/undo-log.test.mjs`, `tests/frame-probe.test.mjs`
  and `tests/frames-e2e.sh`.

## The problem

On b-dosql, when the PHP object's isolate is reset in the middle of a request, the statements before the
reset are durable and the rest are lost (#350; fdprobe1112h: `pf1112_reset_a` kept, `pf1112_reset_b`
lost). The fix-build admin round had 46 of 47 deaths with `x-write-loss` 1 or 3: half-saved requests.

## The frame

- **Lazy (ruling (i)).** Each PHP request in the object is ARMED. The frame OPENS with the request's
  first statement that CHANGES a row, whatever the method. `index.js` `sqlStatement` runs every PHP
  statement through `undoLog.statement()`.
  - `mayWrite` is conservative: everything may write except a plain `SELECT` or `EXPLAIN` and the
    statements that change no covered row: any `PRAGMA` (a setter too), `VACUUM`, `ANALYZE`, `REINDEX`.
    CI at `105776b` showed a `PRAGMA` setter opening the frame of 10 of 10 public GETs.
  - For a statement that may write, the open, the statement and its first undo row run in ONE
    `storage.transactionSync`. If the statement left no undo row and reported no row written (an
    `UPDATE` or `DELETE` that matched nothing, an `INSERT OR IGNORE` that conflicted), the transaction
    is rolled back: the open is never committed (`x-perf` `frame.noop`). What PHP sees is identical to
    frames off (`changes` 0, no new insert id, no error). An undo row decides, not the reported count
    alone, so a counter that under-reports cannot drop a frame that covers a real change.
  - A `PRAGMA` never runs inside that transaction: SQLite ignores `PRAGMA foreign_keys` in one, so a
    setter would silently not take effect (a unit test pins this; it was red before the fix).
  - A request that never changes a row pays nothing. `post-new.php`, which inserts an auto-draft on a
    GET, is covered.
- **The miss guard.** A statement that writes rows (`cursor.rowsWritten`) while armed with no frame open
  is a counted, logged `frame-miss`, never silent.
- **Kept.** When PHP finishes, a fatal included (ruling (ii): autocommit semantics). The frame hides OUR
  platform's failure, an isolate reset, not WordPress's.
- **Rolled back.** Only by `recover()` in the next isolate. `_wp_undo_state.active` is stored, so an
  isolate that died with it set is undone first.
  - That happens in the `PhpRuntime` constructor (`blockConcurrencyWhile`), before any request, alarm,
    `/_dbexport` or snapshot reads the database.
- **Ended at reset.** A request killed after a commit point, with no write after it, has nothing active to
  undo; its frame row still says `open` (a commit point writes `open`: the request goes on, its segment
  kept). At recovery no request of the new isolate runs yet, so every row still `open` belongs to a dead
  isolate and is relabeled `ended-at-reset` (the lead's ruling, from the pf352f point case). It costs a
  write only after a reset, never on the normal path. The states: `open` (running, or a segment kept at
  a point), `kept`, `rolled-back`, `ended-at-reset`, `files-left`.
- **Files left.** The rows are rolled back and the files of the request are not known to be gone (#4887,
  #4997). It is not a proof of rollback. A delete of every recorded file changes it to `rolled-back`. It is
  also the state of a request whose file mark a recovery finds with no frame open.
- **PHP's own transactions** inside a frame are savepoints of it. A PHP `ROLLBACK` undoes only its part,
  and the frame stays open with `active` still 1 (a mutant that missed this survived, so it has its
  own test).

## What a rollback cannot undo: commit points

A COMMIT POINT closes the frame KEPT just before an effect an outside party may see. The next write
opens a new frame. **A rollback never erases a row an outside party may already know about.**

| effect | under a frame |
|---|---|
| outbound HTTP that is not GET, HEAD or OPTIONS (a payment, a webhook) | a commit point (`http`) |
| R2 delete, R2 copy (rename, staged upload: may replace bytes) | a commit point (`r2-delete`, `r2-copy`) |
| DDL (CREATE, ALTER, DROP, RENAME, TRUNCATE) | a commit point (`ddl`), MySQL's implicit commit |
| R2 put | NOT a commit point (ruling (iv)): an orphan on a rollback, logged as `frame-r2-put`; the sweep is #573, not built |
| mail | already held to the end of the request (#368): a reset sends nothing |
| object cache, in-isolate | dies with the isolate |
| object cache, KV L2 (`OBJECT_CACHE_L2=on`) | sets are DEFERRED until the frame is kept, so a rolled-back request leaves no KV value built from vanished rows; deletes go at once |
| plugin status options | the old value is saved; write-loss puts it back (#938) |

Plugin status is the exception.
The options are `active_plugins` and `active_sitewide_plugins`.
The frame saves the old value before the write.
A commit point still keeps every other row.
Write-loss writes the old plugin status back.
So does recovery after an isolate reset.
A request that finishes keeps the new value.
A commit point does not publish the options cache while that hold is open.
The request end publishes it.
A restore drops the options cache.
The next read uses the restored row.
A thrown request rolls the hold back before the frame is kept.

**Row ids** (tested in `tests/undo-log.test.mjs`): WordPress tables use `INTEGER PRIMARY KEY` without
AUTOINCREMENT, so a ROLLED-BACK insert's id IS reused by the next insert.
- **Could anything outside the frame hold that id first?** No, by the commit-point rule.
- Every channel out of the request is one of three kinds:
  - held until the request ends (mail);
  - deferred until the frame is kept (KV L2);
  - a commit point (outbound HTTP except GET, HEAD and OPTIONS, R2 delete and copy).
- An id taken before a commit point is KEPT and never reused; the test shows the next insert after a
  commit point gets a new id.
- One residual: outbound GET, HEAD and OPTIONS requests do not create a commit point.
  A plugin can send an id in the URL before the frame is kept. If the remote service changes state
  on that request, the effect survives the rollback and a later insert can reuse the id.

## What the client sees (ruling (iii))

- On a write-loss failure, the front Worker asks the object's NEW isolate `/_frame?id=<request id>`. It
  is one subrequest, on that path only. `/_frame` is refused to clients (404); a spike-token holder may
  read it. The object answers it before its public-origin guard: it needs no origin (pf352f at `ebb62f5`
  got 500 "missing x-wp-public-origin" on every probe, so a proven rollback still got today's message).
- Only `rolled-back` with 0 commit points proves the site database kept none of the request's writes.
  The client gets HTTP 500 with `x-write-loss: rolled-back` and `x-write-undone: <rows>`.
  The original message was "The request did not complete. Nothing was saved. You can try again."
  Since #3852 the message is "The request did not complete. Nothing was saved in the site database.
  Check external services before you try again." REST and Store API clients get JSON.
  A remote service can still have acted on a GET. See the [rollback limit](../guide/limits.md#a-rollback-cannot-undo-a-remote-action-3852).
- Anything else (unknown, open, kept, ended-at-reset, files-left, or rolled back after a commit point) gets today's
  "some changes may have been saved; check before you try again".
- **Double posts in the original tests** (these results do not cover remote effects):
  - WordPress nonces are not stored, so a retry is valid and applies once;
  - the block editor does not retry by itself, and autosave is an upsert;
  - a Woo checkout with no payment POST places one order on retry.

## The instrument

`x-perf` `frame`, with frames on: `opened` (a write armed it), `kept`, `points` and `miss`, per request.
`/_frame?id=` answers `{ req, state: open | kept | rolled-back | ended-at-reset | files-left, points, kinds, undone, t }` for the last
32 requests. A request with a file mark and no row, or a `rolled-back` row, answers `files-left` (#4887), and so does
one when the mark table cannot be read. When the row itself cannot be read and no mark is known, the state is `unknown`:
it proves nothing, and the gateway does not retry on it. From the object's own `status()`, `null` says only that there is no row, or no table (#4887). The operator's `/_frame` also answers `{"frame":null}` with 200 when the object did not answer.

## Cost

Measured by `tests/frames-e2e.sh` in opcache-build (local workerd, the priming store), frame on against
off: 10 REST post saves, 10 `post-new.php` GETs and 10 public GETs, `x-perf` `dbMs` and `dbN`, and
`x-db-rows` written. The numbers are in the PR and in #352.

## The undo seq (#577)

`_wp_undo.seq` is `INTEGER PRIMARY KEY`, not `AUTOINCREMENT`. An `AUTOINCREMENT` key updates
`sqlite_sequence` on every insert, and the object's `rowsWritten` bills that extra row: one per undo
row, about 3 per framed save. Replay is `ORDER BY seq DESC`.

Within one frame that only appends, seqs are monotonic either way, so newest-first does not use
`AUTOINCREMENT`'s never-reuse rule. After `ROLLBACK TO` deletes the tail, a new row may reuse a
cleared seq. Every live savepoint's seq is still at or below the log's top (`undoTo` deletes only
`seq > s`, and `ROLLBACK TO` keeps its own savepoint), so the reused seq is undone with that
savepoint and not with an older one.

A site that already has the old table is rebuilt on first use, when the log is empty. `recover()`
(the `PhpRuntime` constructor, inside `blockConcurrencyWhile`) undoes an open frame first, then
rebuilds. `undoSetup` rebuilds too, if it finds the old table and the log is already empty. A
non-empty log stays on the old table until the next empty point, and still replays. The rebuild
(the trigger drop, the rename, the copy, the drop, the `sqlite_sequence` delete, and the trigger
recreate) is one `storage.transactionSync`, so a failure leaves the old table and its triggers.
The bodies insert into `_wp_undo` by name, so they do not change.

## Not in this

- Cron ticks are not framed: Action Scheduler hands each email off inside its action (#362), so each
  action is a commit point. That is phase 2.
- Approach A (`deploy/deploy.sh`, MySQL) is not covered.

## Field finding: frames were never armed in a deployed object (pf352f, 2026-11-14)

The first forced-reset proof on pf352f (5240903) kept option A after a real isolate memory reset. The
Workers Logs showed the reset, a `frame-probe` with no state, and no recovery line. The cause was in
`index.js`: the one undo log per isolate was created at its first use with `frames` fixed from `ENV`. In a
deployed object that first use is the `PhpRuntime` constructor's recovery, before any fetch has set `ENV`,
so `frames` was false for the whole isolate and no frame was ever armed. Local workerd hid it: there the
Worker's fetch shares the isolate and sets `ENV` first, so CI saw frames open.

The fix: `frames` is a function asked at each `arm()`, and the constructor sets `ENV` before recovery.
The logs that would have shown it at once are now always written:

- `frame-recover` at every recovery, also when nothing was open (`active`, `tables`, `frames`, `undone`, `req`);
- `frame-open` when a frame open is committed (`req`, `by`, `tx`), never for a no-op that took the open back;
- `frame-probe-raw` on the Worker: the `/_frame` answer's status, body keys, frame and reason.

`/_frame?id=` answers a spike-token holder with the frame, and the write-loss answer carries `x-pf-req`.
