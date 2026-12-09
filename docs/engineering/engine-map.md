# Engine map: runtime/index.js

This page is a map. It changes no code. It is step 1 of the plan in #1320 (tracking issue #1993, epic #2001): a map first, then one area per pull request, moves never mixed with behaviour changes, module state passed in explicitly.

**Measured at main `3b8d3b4a`.** Every line number, count and name below was measured there with the commands in [Reproduce](#reproduce). A line number is exact at that sha only; `index.js` is the hottest file in the repo, so re-measure before a move PR.

**It supersedes the 2026-12-06 map** (`index-js-map.md`, deleted in this PR; measured 2026-12-06 at `df2e6586`, 5,945 lines, before #1812, #1841 and #1902). That page has the full import list and a longer method note. This page adds what the move PRs need: the state each function takes as a parameter, the order forced by calls between areas, the tests each move hits (file:line), and the security surface. The older page described `spikes/b2-wordpress` paths and the deleted `WooCheckout` class. Its links now point here.

## Result in short

- `runtime/index.js` is **5890 lines**. It holds 164 top-level function, class and export lines by the #1320 count, 154 top-level variable lines (81 `let` or `var`, 73 `const`), and one large object (`site`).
- **The order in #2001 does not work as listed.** `runCron` calls into four other areas (db, boot, object cache, lazy file system and packs), so cron moves last, not third. Order that works: pure, email, page cache, object cache, lazy file system and packs, database bridge, cron. Boot (and its `rt` rename prep, #2013) is deferred to a later sprint and stays in `index.js`; cron takes the boot names it calls as injected callbacks. See [Order](#order-of-the-moves).
- **Two extra areas are worth doing in this sprint:** object cache and the lazy file system with remote packs. They are self-contained and shrink `boot`. Three more (R2 and uploads, outbound HTTP, Cloudflare service ops) are clean areas too, but all three touch gates; recommend a later sprint.
- **First move PR (#1995) is 24 functions, one class and one constant** with no module state and no I/O. See [Pure functions](#pure-functions-the-first-move-pr). Two more pure functions wait for their area because they sit on a security surface.
- **Awkward state:** `boot` rebinds 16 `let` bindings. `PhpRuntime.fetch` and `handleInner` rebind 18 each. Those three stay or get a state object first. See [Awkward state](#awkward-state).
- **Tests:** 135 test files name `index.js` on a non-comment line; about 114 read it as text. A plain move breaks few of them once #1994 lands. What still breaks is listed per area: 198 assertion lines that pin call text (kind A), 3 order assertions that cross files (kind B), and 14 tests that cut a function out of the source and run it (kind D).

## Areas at a glance

"Lines" is the code of the area with its leading comments, summed over its ranges (approximate; ranges overlap by a comment line at most). "Functions" counts top-level functions and classes that move (state declarations are extra). "Ernst" says whether the move PR gets a security review (see [Security surface](#security-surface)).

| Order | Area | Target file | Lines | Functions | Issue | Ernst review |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | Pure helpers | `runtime/index/pure.mjs` | 233 | 25 | #1995 | no (two held back) |
| 2 | Email | `runtime/index/email.mjs` | 330 | 19 | #1996 | no (note) |
| 3 | Page cache | `runtime/index/page-cache.mjs` | 80 | 5 | #1998 | yes |
| 4 | Object cache (extra) | `runtime/index/object-cache.mjs` | 145 | 10 | #2011 | no |
| 5 | Lazy file system (extra) | `runtime/index/lazy-fs.mjs` | 253 | 9 | #2012 (same PR as packs) | no |
| 5 | Remote packs (extra) | `runtime/index/packs.mjs` | 156 | 9 | #2012 (same PR as lazy fs) | no |
| 6 | Database bridge | `runtime/index/db-bridge.mjs` | 313 | 18 | #1999 | yes |
| later | Boot prep: the `rt` rename (no move) | `runtime/index.js` only | n/a | n/a | #2013 | no |
| later | Boot and runtime life | `runtime/index/boot.mjs, runtime/index/runtime-life.mjs` | 614 | 9 | #2000 | yes |
| 7 | Cron | `runtime/index/cron.mjs` | 236 | 3 | #1997 | no (note) |
| later | R2, uploads, invoices (extra) | `runtime/index/r2-ops.mjs` | 289 | 13 | file later | yes |
| later | Outbound HTTP (extra) | `runtime/index/http-op.mjs` | 222 | 9 | file later | yes |
| later | Cloudflare service ops (extra) | `runtime/index/bridge-ops.mjs` | 267 | 7 | file later | yes |
| stays | Everything else | `runtime/index.js` | 2598 | 26 | n/a | n/a |

Issues #2011, #2012 and #2013 were filed by the lead on epic #2001. "file later" means the area waits for a later sprint and has no issue yet. Notes: the cron count is 3 functions plus 8 key constants (`CRON_*_KEY`) and the `cronMoreGate` binding. The pure count is 24 functions and the class `RunEnded`. Email: the move does not change the recipient checks (`precheckRecipients`, `demoLocked`), but they are abuse controls, so name them in the PR body. Cron: `runCron` has a test hook (`CRON_TEST_FATAL`, line 4494) that injects PHP; keep it byte for byte.

## What every move PR must respect

1. **Exports stay in `index.js`.** `runtime/wrangler.toml` sets `main = "index.js"` and `[exports.Pages]` (the cached entrypoint), its Durable Object migrations name `PhpRuntime`, the default export is the gateway, and `setDbHandler` (line 147) is called by `index-a.js`. Only `index.js` exports them; a module may be imported but never replaces them.
2. **Load-time work stays in order.** Line 171 calls `setShapeTables(shapeTableNames)`. These factories run at load and keep their order: `versionsGuard` (265), `stats` (342), `retirer` (386, takes `releaseRuntime`), `spare` (388), `MODULE_IMPORTS_MEMORY` (391), `ledger` and `sqlMeter` (454-455), `phpLock` (569), `fileTrace` (841), `turnstileSlot` (1834), `gateClock` (2078). The instance is created in `index.js` and passed to the moved code.
3. **`ENV` is rebound in five places**, all of which stay: `consumeEmailQueue` (1614), the `PhpRuntime` constructor (3513), `alarmRun` (3645), `PhpRuntime.fetch` (3873) and `site.serve` (4800). A moved function takes `env` as a parameter. The one rebind inside a moving function (`consumeEmailQueue`, line 1614) moves to its caller, `default.queue`.
4. **A new `runtime/index/*.mjs` file must be in the package file list** of the npm package sprint (#1862) and must be inlined by the bundler like the 98 existing `runtime/*.mjs` modules. A new `*.test.mjs` under `runtime/tests/` must be named in a workflow (the step "Every engine test is named in a workflow (#1010)").
5. **No behaviour change in a move PR.** If a piece does not move without one, leave it in `index.js` and say so in the PR body.

## How state moves

The rule from #1320: state goes in as a parameter and never hides in a second module. Six cases cover every function in this map. The tables below use the names in this list.

- **R1 Read once, at the start.** Pass the value.
- **R2 Read live, across an `await`.** The `let` may change while the function waits. Pass an accessor (`() => x`) so the `let` stays in `index.js`, or make the `let` a property of a state object (R4).
- **R3 One `let` is rebound.** Return the new value to the caller, or pass a setter.
- **R4 Several `let` bindings are rebound, or one is rebound from several areas.** Make a small state object, created once in `index.js` (`const mail = createMailState()`), and pass it. The `let` becomes a property. Every reference in `index.js` then changes text (`pendingEmails` becomes `mail.pendingEmails`). This is the cost; it must be its own mechanical step, and it is a kind A change for tests.
- **R5 A mutable `const` (Map, Set, WeakMap, counters like `stats`, a created instance).** Pass the reference.
- **R6 `ENV`.** Pass `env`. The caller in `index.js` still sets `ENV`.

Proposed state objects (owned by `index.js`, one per cluster). Names in the tables have the form `object.field`:

| Object | Fields | Used by |
| --- | --- | --- |
| `mail` | `tickMail`, `cronRunSink`, `objStorage`, `inCronLeg`, `pendingEmails`, `emailDueRequest` | email, cron, run control (`abandonRun`, `holdEndedRunMail`), `PhpRuntime`, `handleInner` |
| `cron` | `cronMoreGate` | cron, `abandonRun`, `handleMessage` |
| `purge` | `gatewayPurger`, `purgeRequested` | page cache, `handleMessage`, `handleInner` |
| `oc` | `objectCache`, `objectCacheBytes`, `objectCacheCap`, `ocReq`, `ocCtx`, `ocL2W`, `ocvMissLogged`, `versionsGuard` | object cache, `handleInner`, outbound HTTP (`ocCtx`) |
| `db` | `dbHandler`, `sqlDb`, `sqlStorage`, `shapeTables`, `undoLog`, `undoFailOn` | database bridge, `PhpRuntime`, R2, HTTP, page cache |
| `fault` | `faultPending`, `faultReq`, `sqlFailAt`, `sqlFailMsg`, `stallAtMs`, `stallAt`, `stallResumes`, `sqlFailCron`, `endFailOn`, `killMsg`, `faultHeld` | database bridge, `PhpRuntime.fetch`, `handleMessage` |
| `run` | `runCallId`, `runLockWaitMs`, `runEpoch`, `phpLock`, `ovHeld`, `runtimeDrops`, `phpPending`, `lastSpikeEndAt` | run control (`withPhp`, `withRunCall`), cron, HTTP, R2 |
| `lfs` | `inflated`, `inflatedBytes`, `inflateArena`, `LAZY_CACHE_BYTES`, `lazyOpsCache`, `isLazyOps`, `lazyStats`, `fileTrace` | lazy file system, `boot` |
| `packs` | `bootPackPaths`, `remotePacks`, `sitePacks`, `siteHooks`, `fetchBudget`, `siteState`, `remoteState`, `l1State`, `segFiles` | remote packs, `boot`, cron, `handleInner` |
| `rt` | `bootPromise`, `lastBootedPhp`, `bootGen`, `retirer`, `spare`, `memOf`, `lastSpareOffer`, `droppedAtSerial`, `reuseMismatchLogged`, `instantiating`, `gateDecisions`, `gateClock`, `runtimeSerial`, `runtimeServed`, `runtimeBootAt`, `runtimeBootBytes`, `bootOrigin` | boot, runtime life, `handleInner`, `PhpRuntime.alarmRun` |
| `up` | `reserveTableReady`, `uploadRun`, `uploadSweepAt` | R2 and uploads, `handleInner` |
| `led` | `ledger`, `sqlMeter`, `ledgerActive`, `ledgerId`, `ledgerFailLogged`, `ledgerInfl0`, `heapOk`, `heapReaders`, `lastMemTrace`, `lastR2Trace`, `qtrace` | ledger code (stays), `handleMessage`, `handleInner`, `PhpRuntime.alarmRun` |
| `fail` | `resetFailTotal`, `failureSeq` | `noteFailure` (stays), email, cron |
| `iso` | `recycleRefusedLogged`, `isolateStart`, `siteOriginWarned`, `phpShedRefusedLogged`, `selfTickKicked`, `lastOrigin`, `ovPicker` | stays |

`ENV`, `stats` and the created instances not listed (`phpLock` is in `run`; `turnstileSlot`, `ledger`, `sqlMeter` are passed as themselves) are R5 or R6. `site` is the object literal at line 4790. It is not state; the words "site" in strings are not references to it.

## Order of the moves

The order in #2001 is: pure, email, cron, page cache, database bridge, boot. Calls between areas (measured, below) say cron cannot move third. A cron PR moved before the areas it calls would have to take `undo`, `txnEnd`, `dropRuntime`, `ocReqForget`, `dropBootPack`, `evictLazy` and `withPhp` as injected callbacks, and the next PRs would rewrite those call sites again.

Calls from one area into another (a name used in the body of a function of the first area; `stay` means `index.js`; method: `node deps.mjs`, reproduced in [Reproduce](#reproduce)):

| Area | Uses (area: names) |
| --- | --- |
| pure | object cache: `OC_SEP` (a constant; move it with `ocGroupOf`) |
| email | pure: `domainOfAddress`; stay: `ENV`, `stats`, `resetFailTotal` |
| page cache | pure: `disposeRpc`, `tablePrefix`; db: `dbHandler` |
| object cache | pure: `ocGroupOf`, `ocKvKey`; db: `undoLog` (read) |
| lazy fs | packs: `segFiles`; pure: `lazyEntryData`, `lazyEntrySize`, `buildZipIndex` |
| packs | lazy fs: `attachLazyContents`, `noteInflated`; boot: `OPCACHE_DIR` (a constant) |
| database bridge | pure (6 helpers); object cache: `objectCacheDrop`, `ocL2Writer`, `ocL2On`; R2: `deleteFrameR2`; stay: `withPhp`, `noteFailure` |
| boot | lazy fs: `lazyFile`, `mountLazyZip`; packs: 16 names; pure: `zipEntries`, `siteRefusal`; db: `dbHandler`; stay: `withPhp`, `handleMessage`, `ledger`, `runEpoch` and more |
| cron | db: `undo`, `txnEnd`, `WRITE_LOSS_EVENT`; object cache: `ocReqForget`; boot: `dropRuntime`; packs: `remotePacks`, `sitePacks`, `fetchBudget`, `dropBootPack`; lazy fs: `evictLazy`; email: `tickMail`; stay: `withPhp`, `runEpoch`, `failureSeq` |
| R2 and uploads | db: `sqlDb`, `undoLog`, `dbHandler`; pure: base64 and `tablePrefix`; stay: `runCallId` |
| outbound HTTP | db: three names; object cache: `ocCtx`; page cache: `schedulePurge`, `versionedPagesRequest`; stay: `toPhpObject`, `ovHeld`, `runCallId`, `bootOrigin` |
| Cloudflare service ops | pure: `cleanAlt`, `b64encode`; stay: `ENV`, `stats` |

Two pairs are circular, and the plan breaks each:

- **Lazy file system and packs** call each other (`remoteFile` calls `attachLazyContents`; `evictLazy` reads `segFiles`). Move both in one PR, or move `segFiles` with the lazy file system and pass it to packs.
- **Database bridge and object cache** (`objectCacheOp` reads `undoLog`; `undo` calls `objectCacheDrop`). The object cache takes `undoLog` as a parameter (R1). The bridge imports the object cache. No import cycle. Move the object cache first.
- **Database bridge and R2** (`txnRecover` calls `deleteFrameR2`). If R2 stays in `index.js`, `txnRecover` takes `deleteFrameR2` as a callback parameter.

Recommended order: **1 pure (#1995), 2 email (#1996), 3 page cache (#1998), 4 object cache (#2011), 5 lazy file system and packs (#2012), 6 database bridge (#1999), 7 cron (#1997, last of this sprint).** Boot (#2000) and its rename-only prep PR #2013 (creates `rt`) are deferred to a later sprint; boot stays in `index.js` this sprint. Because boot stays, cron takes `dropRuntime` and the other boot names it calls as injected callbacks (see the cron section). That is 7 move PRs this sprint after #1994 (one more than the epic lists; the epic checkpoint is at 12 PRs). A later sprint takes R2, HTTP and the Cloudflare service ops.

The calls above only cover `name(` and bare names. A function passed by name as a value is counted if the name appears in the body; one case is `createRetirer(releaseRuntime)` (line 386), a load-time link from `retirer` to the runtime-life code.

## Awkward state

A function is awkward when it rebinds two or more `let` bindings. Measured list (`node full.mjs`, rebinds only; mutation of a Map or object is not counted):

| Function | Area | Rebinds | Proposal |
| --- | --- | --- | --- |
| `ocReqBegin` | objcache | 2: objectCacheCap, ocReq | Takes `oc` (R4). Rebinds `objectCacheCap`, `ocReq`. |
| `objectCacheOp` | objcache | 2: objectCacheCap, ocvMissLogged | Takes `oc` (R4). Rebinds `objectCacheCap`, `ocvMissLogged`; mutates `ocReq`. |
| `releaseRuntime` | boot | 2: lastBootedPhp, lastSpareOffer | Takes `rt` (R4). Two rebinds: `lastBootedPhp`, `lastSpareOffer`. |
| `dropRuntime` | boot | 2: bootPromise, bootGen | Takes `rt` (R4). Rebinds `bootPromise` and `bootGen`; also called from six places in `index.js`. |
| `withRunCall` | stay | 2: runCallId, runLockWaitMs | Stays (run control). Rebinds `runCallId`, `runLockWaitMs`. |
| `abandonRun` | stay | 4: cronMoreGate, runtimeDrops, runEpoch, tickMail | Stays. Rebinds four bindings that belong to three areas; its call sites change when email, cron and boot take their objects. |
| `noteFailure` | stay | 2: resetFailTotal, failureSeq | Stays. Rebinds `resetFailTotal`, `failureSeq`. |
| `handleMessage` | stay | 7: sqlFailAt, stallAt, lastMemTrace, lastR2Trace, ledgerFailLogged, purgeRequested, emailDueRequest | Stays (it is the message router). |
| `boot` | boot | 16: lastBootedPhp, runtimeSerial, runtimeServed, runtimeBootAt, runtimeBootBytes, bootOrigin, LAZY_CACHE_BYTES, bootPackPaths, remotePacks, sitePacks, siteHooks, fetchBudget, siteState, remoteState, l1State, instantiating | Introduce `rt` (runtime handles and counters) and `packs` + `lfs` before the move (R4), as a rename-only PR that changes no behaviour. `boot` then takes `(origin, env, rt, packs, lfs, deps)`. If the lead does not want that rename PR, leave `boot` in `index.js` and move only its helpers. |
| `sqlStatement` | db | 2: faultPending, sqlFailAt | Takes `fault` (R4). Rebinds `faultPending`, `sqlFailAt`; the arming happens in `PhpRuntime.fetch`. |
| `PhpRuntime.alarm` | stay | 2: objStorage, inCronLeg |  |
| `PhpRuntime.alarmRun` | stay | 10: ENV, sqlDb, sqlStorage, bootPromise, ledgerActive, ledgerId, ledgerFailLogged, ledgerInfl0, heapOk, cronRunSink | Stays. Rebinds ten bindings; it is the cron driver, a candidate for a later sprint. |
| `PhpRuntime.fetch` | stay | 18: ENV, sqlDb, sqlStorage, faultPending, faultReq, sqlFailAt, sqlFailMsg, stallAtMs, stallAt, sqlFailCron, endFailOn, killMsg, phpPending, lastSpikeEndAt, objStorage, pendingEmails, lastOrigin, undoFailOn | Stays. Rebinds 18 bindings; it arms every fault seam and sets the database handles. |
| `runCron` | cron | 2: cronMoreGate, tickMail | Takes `cron` and `mail` (R4), so `cronMoreGate` and `tickMail` stay readable by `handleMessage` and `emailOp`. Reads `runEpoch` and `failureSeq` live in `cronFrame`: pass accessors (R2). |
| `site.serve` | stay | 2: ENV, ovHeld | Stays. |
| `handleInner` | stay | 18: recycleRefusedLogged, ocCtx, bootPromise, lastMemTrace, lastR2Trace, ledgerActive, qtrace, ledgerId, ledgerFailLogged, ledgerInfl0, heapOk, isolateStart, runtimeDrops, runtimeServed, purgeRequested, pendingEmails, emailDueRequest, uploadRun | Stays. Rebinds 18 bindings. |

Also awkward, with one rebind each but many writers: `pendingEmails` is rebound in four areas (`sendPending`, `holdEndedRunMail`, `PhpRuntime.fetch`, `handleInner`); `tickMail` in three (`emailOp` mutates its counts, `abandonRun` and `runCron` rebind); `bootPromise` in four (`dropRuntime`, `handOff`, `alarmRun`, `handleInner`; the last also uses `??=`). Each of these is why the state objects above exist.

## Pure helpers (#1995)

Target `runtime/index/pure.mjs`. Functions whose body uses no module state, no ambient I/O (no `await`, `fetch`, `console`, `Date`, `Math.random`, `crypto`, `setTimeout`), and calls only other pure functions. A function that acts on its own argument (`disposeRpc`, `sqlChanges`) is counted pure. Method: `pure.mjs` in the scratch method (see [Reproduce](#reproduce)); the result agrees with the tier A and B lists of the older map.

**Line ranges** (233 lines, 25 functions):

| Lines | What is there |
| --- | --- |
| 142-146 | tablePrefix |
| 206-207 | readFailed |
| 231-235 | ocGroupOf, dbTableOf, diffCounts |
| 254-254 | ocKvKey |
| 575-584 | RunEnded, RUN_ENDED_REPLY, lockBoundsFromEnv |
| 597-600 | phpShedResponse |
| 699-704 | isMediaUpload |
| 751-753 | newStats |
| 772-813 | zipEntries |
| 906-916 | siteRefusal |
| 1168-1219 | buildZipIndex, lazyEntryData, lazyEntrySize |
| 1522-1527 | domainOfAddress |
| 1645-1663 | cleanAlt |
| 2616-2626 | disposeRpc |
| 2879-2890 | b64encode, b64decode |
| 3257-3297 | sqlChanges, sqlParams, sqlRow |
| 3373-3375 | quoteId |

**State and constants declared here:** `RUN_ENDED_REPLY` (576).

**Functions and what they touch:**

| Function | Lines | Rebinds | Mutates | Reads | Takes after the move |
| --- | --- | --- | --- | --- | --- |
| `tablePrefix` (pure) | 143-146 | - | - | - | env |
| `readFailed` (pure) | 207-207 | - | - | - | failures |
| `ocGroupOf` (pure) | 231-231 | - | - | - | k |
| `dbTableOf` (pure) | 233-233 | - | - | - | sql |
| `diffCounts` (pure) | 235-235 | - | - | - | now, was |
| `ocKvKey` (pure) | 254-254 | - | - | - | k |
| `RunEnded` (pure) | 575-575 | - | - | - | - |
| `lockBoundsFromEnv` (pure) | 580-584 | - | - | - | env |
| `phpShedResponse` (pure) | 598-600 | - | - | - | - |
| `isMediaUpload` (pure) | 699-704 | - | - | - | req, url |
| `newStats` (pure) | 751-753 | - | - | - | - |
| `zipEntries` (pure) | 774-813 | - | - | - | zip |
| `siteRefusal` (pure) | 912-916 | - | - | - | code, message |
| `buildZipIndex` (pure) | 1179-1206 | - | - | - | zip |
| `lazyEntryData` (pure) | 1208-1216 | - | - | - | zip, dv, p, out |
| `lazyEntrySize` (pure) | 1217-1219 | - | - | - | dv, p |
| `domainOfAddress` (pure) | 1523-1527 | - | - | - | to |
| `cleanAlt` (pure) | 1648-1663 | - | - | - | text, cap |
| `disposeRpc` (pure) | 2620-2626 | - | - | - | r |
| `b64encode` (pure) | 2879-2883 | - | - | - | bytes |
| `b64decode` (pure) | 2885-2890 | - | - | - | str |
| `sqlChanges` (pure) | 3277-3282 | - | - | - | db, run |
| `sqlParams` (pure) | 3283-3285 | - | - | - | params |
| `sqlRow` (pure) | 3286-3297 | - | - | - | row |
| `quoteId` (pure) | 3373-3375 | - | - | - | name |

**State passing:** none. Constants that travel with them: `OC_SEP` (line 230, for `ocGroupOf`), `RUN_ENDED_REPLY` (576). Imports that travel: `inflateSync` from `fflate` (`zipEntries`, `lazyEntryData`), `shedAnswer` (`phpShedResponse`).

**Held back from the first PR:** `pageCacheHeaders` (31 lines, the edge-cache store decision; moves in #1998 with ernst review) and `sniff` (14 lines, the upload "dangerous content" flag; moves with R2 and uploads).

**Tests that this move hits:**

- **Text of a call or of a state name changes** (kind A, measured): none found.
- **Order of two pieces that land in different files** (kind B, measured): none found.
- Order assertions whose pieces all stay inside this area (kept if the area keeps its file order): none found.
- Test files that name a function of this area on a non-comment line (19): call-id-a.test.mjs, db-lifecycle.test.mjs, email-handoff.test.mjs, email-send-timing.test.mjs, inflate-arena.test.mjs, oc-isolated-test.mjs, oc-l2-writer.test.mjs, overflow.test.mjs, perf-line.test.mjs, r2-owned-prefix.test.mjs, r2-reserve.test.mjs, r2-snapshots-prefix.test.mjs, rpc-dispose.test.mjs, runcron-lock.test.mjs, start-by.test.mjs, versions-guard.test.mjs, write-loss.test.mjs, tests/conformance/box-job-test.sh, tests/upload/upload_ceiling.py.

## Email (#1996)

Target `runtime/index/email.mjs`. The async email bridge op, the send through the `send_email` binding, the durable retry store, the queue consumer.

**Line ranges** (330 lines, 19 functions):

| Lines | What is there |
| --- | --- |
| 603-605 | SEND_TIMEOUT_MS |
| 1289-1520 | emailOp, tickMail, cronRunSink, tickMailFor, sendEmail, sendTimed, objStorage, and 13 more |
| 1528-1620 | sendListOutcome, sendList, enqueueEmails, deliverQueuedEmail, deadLetterEmail, consumeEmailQueue |
| 2592-2593 | pendingEmails, emailDueRequest |

**State and constants declared here:** `SEND_TIMEOUT_MS` (605), `tickMail` (1331), `cronRunSink` (1333), `objStorage` (1406), `inCronLeg` (1407), `MAIL_RETRY_PATH` (1408), `MAIL_RETRY_HEADER` (1409), `EMAIL_DUE_SEND_MS` (1436), `pendingEmails` (2592), `emailDueRequest` (2593).

**Functions and what they touch:**

| Function | Lines | Rebinds | Mutates | Reads | Takes after the move |
| --- | --- | --- | --- | --- | --- |
| `emailOp` | 1301-1327 | - | mail.tickMail, mail.pendingEmails, stats | ENV | email, env, mail, stats |
| `tickMailFor` | 1339-1357 | - | - | fail.resetFailTotal | env, storage, fail |
| `sendEmail` | 1364-1386 | - | stats | - | env, email, stats |
| `sendTimed` | 1389-1400 | - | stats | - | p, stats |
| `mailStoreFor` | 1410-1414 | - | - | mail.objStorage, mail.inCronLeg | env, mail |
| `mailRetryArm` (no module state) | 1415-1421 | - | - | - | storage, next |
| `mailRetryStore` (no module state) | 1422-1431 | - | - | - | storage, records |
| `emailDueToCron` (no module state) | 1437-1447 | - | - | - | env |
| `mailRetryPut` | 1448-1471 | - | - | - | env, failures |
| `mailRetryDrain` | 1473-1486 | - | - | - | env, storage |
| `mailDeadForHealth` | 1487-1500 | - | - | mail.objStorage | env, mail |
| `mailDeadCount` (no module state) | 1501-1507 | - | - | - | storage |
| `sendPending` | 1515-1520 | mail.pendingEmails | - | - | env, mail |
| `sendListOutcome` | 1530-1554 | - | - | - | env, toSend |
| `sendList` | 1556-1559 | - | - | - | env, toSend |
| `enqueueEmails` | 1565-1577 | - | stats | - | env, emails, stats |
| `deliverQueuedEmail` | 1583-1598 | - | stats | - | msg, env, stats |
| `deadLetterEmail` | 1602-1608 | - | stats | - | msg, stats |
| `consumeEmailQueue` | 1613-1620 | ENV | - | - | batch, env, env |

**State:** one object `mail` (R4): `tickMail`, `cronRunSink`, `objStorage`, `inCronLeg`, `pendingEmails`, `emailDueRequest`. Created in `index.js`, passed to the functions below. `emailDueRequest` is only written outside the area (`handleMessage`, `handleInner`).

**Writers outside the area (call sites that change):** `abandonRun` and `holdEndedRunMail` (run control), `runCron` (cron), `PhpRuntime.alarm`, `alarmRun` and `fetch`, `handleMessage`, `handleInner`.

**`consumeEmailQueue`** rebinds `ENV` (line 1614). That line moves to `default.queue` (the one caller, line 5128). `tickMailFor` reads `resetFailTotal` (R1: pass the value, or an accessor, because the closure `lostWrites` reads it later: R2).

**Stray comment:** lines 1289-1297 open with the header of `handleMessage` ("One message from PHP ..."). It sits above `emailOp` by accident. Move only the email part, and leave the rest with `handleMessage`.

**Call sites outside the area that change (caller calls callee), 8:** handleMessage calls emailOp; handleMessage calls mailDeadForHealth; PhpRuntime.alarmRun calls tickMailFor; PhpRuntime.alarmRun calls sendPending; PhpRuntime.fetch calls sendPending; default.queue calls consumeEmailQueue; handleInner calls tickMailFor; handleInner calls sendPending.

**Tests that this move hits:**

- **Text of a call or of a state name changes** (kind A, measured): 15 assertion lines. email-handoff.test.mjs: 244, 245, 246, 397, 398, 486, 488, 489, 491; email-send-timing.test.mjs: 11, 12, 13; frame-probe.test.mjs: 55; request-mail-hold.test.mjs: 48; site-lock.test.mjs: 58
- **Order of two pieces that land in different files** (kind B, measured): runtime/tests/frame-probe.test.mjs:55 (regex spans consumeEmailQueue to PhpRuntime.fetch)
- Order assertions whose pieces all stay inside this area (kept if the area keeps its file order): email-handoff.test.mjs: 489; site-lock.test.mjs: 63
- Test files that name a function of this area on a non-comment line (6): email-due-route.test.mjs, email-handoff.test.mjs, email-send-timing.test.mjs, mail-from.test.mjs, request-mail-hold.test.mjs, site-lock.test.mjs.

## Page cache (#1998)

Target `runtime/index/page-cache.mjs`. The edge-cache header decision (`pageCacheHeaders`), the gateway purger and its scheduling, the page-version read. `PhpRuntime.requestPurge` and `sendDuePurge` (3526-3583) stay in the class: they own Durable Object storage and an alarm.

**Line ranges** (80 lines, 5 functions):

| Lines | What is there |
| --- | --- |
| 2590-2591 | purgeRequested |
| 2596-2602 | PURGE_STATE_KEY, PURGE_ONLY_KEY |
| 2627-2680 | gatewayPurger, purgeCtx, schedulePurge, kickPurge, pageCacheHeaders |
| 5135-5151 | PCV_TIMEOUT_MS, versionedPagesRequest |

**State and constants declared here:** `purgeRequested` (2591), `PURGE_STATE_KEY` (2600), `PURGE_ONLY_KEY` (2602), `gatewayPurger` (2630), `PCV_TIMEOUT_MS` (5140).

**Functions and what they touch:**

| Function | Lines | Rebinds | Mutates | Reads | Takes after the move |
| --- | --- | --- | --- | --- | --- |
| `purgeCtx` | 2631-2638 | - | - | ENV | ctx, env |
| `schedulePurge` | 2639-2642 | purge.gatewayPurger | - | ENV | ctx, env, purge |
| `kickPurge` | 2644-2646 | - | - | purge.gatewayPurger | ctx, purge |
| `pageCacheHeaders` (pure) | 2650-2680 | - | - | - | req, url, r, out, env, failed = 0 |
| `versionedPagesRequest` | 5141-5151 | - | - | db.dbHandler | req, h, env, db |

**State:** `purge` holds `gatewayPurger` (rebound by `schedulePurge`, R3 or R4 with one field). `purgeRequested` is written only by `handleMessage` and `handleInner`, so it can stay a `let` in `index.js`.

**`versionedPagesRequest`** reads `dbHandler` (R1) and `tablePrefix`.

**Callers that change:** `site.serve`, `default.fetch`, `handleInner` (see the list below).

**Call sites outside the area that change (caller calls callee), 6:** selfFetchFromCache calls versionedPagesRequest; selfFetchOnPool calls schedulePurge; site.serve calls schedulePurge; default.fetch calls kickPurge; default.fetch calls versionedPagesRequest; handleInner calls schedulePurge.

**Tests that this move hits:**

- **Text of a call or of a state name changes** (kind A, measured): 4 assertion lines. access-gate.test.mjs: 392; overflow.test.mjs: 141; rpc-dispose.test.mjs: 35; self-fetch.test.mjs: 106
- **Order of two pieces that land in different files** (kind B, measured): none found.
- Order assertions whose pieces all stay inside this area (kept if the area keeps its file order): page-cache-ttl.test.mjs: 53
- Test files that name a function of this area on a non-comment line (7): access-gate.test.mjs, overflow.test.mjs, page-cache-ttl.test.mjs, page-copy.test.mjs, self-fetch.test.mjs, write-loss.test.mjs, tests/load/page_stale.py.

## Object cache (extra, recommended)

Target `runtime/index/object-cache.mjs`. The L1 Map with a byte cap, the L2 KV write-through, and the bridge op `objectCacheOp`. A state island: eight bindings, all used only here except `ocCtx` (set by `handleInner`, read by outbound HTTP) and `undoLog` (read).

**Line ranges** (145 lines, 10 functions):

| Lines | What is there |
| --- | --- |
| 189-205 | OBJECT_CACHE_BYTES, objectCache, objectCacheBytes, objectCacheCap, objectCacheClear, ocReq |
| 208-232 | ocReqBegin, ocReqForget, objectCacheDrop, OC_SEP, ocCount |
| 237-339 | ocCtx, ocL2W, ocL2Writer, ocL2On, ocTtlMs, ocStore, versionsGuard, and 2 more |

**State and constants declared here:** `OBJECT_CACHE_BYTES` (193), `objectCache` (194), `objectCacheBytes` (195), `objectCacheCap` (196), `ocReq` (205), `OC_SEP` (230), `ocCtx` (244), `ocL2W` (247), `versionsGuard` (265), `ocvMissLogged` (267).

**Functions and what they touch:**

| Function | Lines | Rebinds | Mutates | Reads | Takes after the move |
| --- | --- | --- | --- | --- | --- |
| `objectCacheClear` | 197-200 | oc.objectCacheBytes | oc.objectCache | - | oc |
| `ocReqBegin` **AWKWARD** | 208-208 | oc.objectCacheCap, oc.ocReq | - | - | oc |
| `ocReqForget` | 209-222 | - | - | oc.ocReq, oc.ocCtx | oc |
| `objectCacheDrop` | 223-229 | oc.objectCacheBytes | oc.objectCache | - | k, oc |
| `ocCount` | 232-232 | - | stats | - | k, field, stats |
| `ocL2Writer` | 248-251 | oc.ocL2W | - | - | env, oc |
| `ocL2On` | 252-252 | - | - | ENV | env |
| `ocTtlMs` | 253-253 | - | - | ENV | env |
| `ocStore` | 255-263 | oc.objectCacheBytes | oc.objectCache | oc.objectCacheCap | k, v, exp, oc |
| `objectCacheOp` **AWKWARD** | 268-339 | oc.objectCacheCap, oc.ocvMissLogged | oc.ocReq, oc.objectCache, stats | ENV, oc.objectCacheBytes, oc.ocCtx, db.undoLog | op, env, db, oc, stats |

**State:** one object `oc` (R4), eight fields. `objectCacheOp` reads `undoLog` (pass it, R1). `ocCtx` is set by `handleInner` (line 5161) and read by outbound HTTP; it lives in `oc`.

**Callers that change:** `abandonRun`, `handleMessage`, `PhpRuntime.fetch`, `handleInner`, and the cron frame (`ocReqForget`).

**Operator switch:** `ocL2On` reads `OBJECT_CACHE_L2` (a deploy setting, not a request header). No gate.

**Call sites outside the area that change (caller calls callee), 10:** abandonRun calls ocReqForget; handleMessage calls objectCacheOp; dropOptionsGroup calls objectCacheDrop; dropOptionsGroup calls ocL2Writer; dropOptionsGroup calls ocL2On; PhpRuntime.fetch calls objectCacheClear; cronFrame calls ocReqForget; handleInner calls objectCacheClear; handleInner calls ocReqBegin; handleInner calls ocReqForget.

**Tests that this move hits:**

- **Text of a call or of a state name changes** (kind A, measured): 19 assertion lines. fault-inject.test.mjs: 83, 84; http-nonblocking.test.mjs: 33, 37; install-keeps-runtime.test.mjs: 20; object-cache-cap.test.mjs: 29, 30, 31, 32; oc-isolated-test.mjs: 36; oc-l1.test.mjs: 37, 38; oc-l2-writer.test.mjs: 124, 126, 127, 128; ocv-missing.test.mjs: 8, 10; perf-line.test.mjs: 66
- **Order of two pieces that land in different files** (kind B, measured): none found.
- Order assertions whose pieces all stay inside this area (kept if the area keeps its file order): none found.
- Test files that name a function of this area on a non-comment line (10): fault-inject.test.mjs, install-keeps-runtime.test.mjs, object-cache-cap.test.mjs, oc-isolated-test.mjs, oc-l1.test.mjs, oc-l2-writer.test.mjs, ocv-missing.test.mjs, perf-line.test.mjs, r2-owned-prefix.test.mjs, undo-log.test.mjs.

## Lazy file system (extra, recommended, with packs)

Target `runtime/index/lazy-fs.mjs`. Zip reading, the lazy in-memory files (inflate on first read), the inflate arena and its cache bound.

**Line ranges** (253 lines, 9 functions):

| Lines | What is there |
| --- | --- |
| 815-843 | LAZY_CACHE_BYTES, inflateArena, arenaOn, getArena, inflated, fileTrace, tracing, and 1 more |
| 1011-1166 | evictLazy, noteInflated, attachLazyContents, lazyFile |
| 1220-1287 | lazyOpsCache, isLazyOps, lazyOpsFor, lazyStats, makeLazyDir, mountLazyZip |

**State and constants declared here:** `LAZY_CACHE_BYTES` (826), `inflateArena` (829), `inflated` (838), `fileTrace` (841), `tracing` (842), `inflatedBytes` (843), `lazyOpsCache` (1220), `isLazyOps` (1221), `lazyStats` (1277).

**Functions and what they touch:**

| Function | Lines | Rebinds | Mutates | Reads | Takes after the move |
| --- | --- | --- | --- | --- | --- |
| `arenaOn` | 830-830 | - | - | ENV | env |
| `getArena` | 831-837 | lfs.inflateArena | - | ENV, lfs.LAZY_CACHE_BYTES | env, lfs |
| `evictLazy` | 1011-1017 | lfs.inflatedBytes | lfs.inflated | lfs.inflateArena, packs.segFiles | lfs, packs |
| `noteInflated` | 1018-1029 | lfs.inflatedBytes | stats, lfs.inflated | lfs.LAZY_CACHE_BYTES | drop, bytes, lfs, stats |
| `attachLazyContents` | 1034-1161 | - | stats | lfs.fileTrace | node, size, dataFn, tag, lfs, stats |
| `lazyFile` | 1163-1166 | - | - | - | FS, path, entry, src |
| `lazyOpsFor` | 1222-1276 | - | lfs.lazyOpsCache, lfs.isLazyOps, lfs.lazyStats | - | base, FS, store, lfs |
| `makeLazyDir` | 1278-1281 | - | - | lfs.isLazyOps | FS, node, index, store, lfs |
| `mountLazyZip` | 1284-1287 | - | - | - | FS, mountPath, zip |

**State:** `lfs` (R4): `inflated`, `inflatedBytes`, `inflateArena`, `LAZY_CACHE_BYTES`, `lazyOpsCache`, `isLazyOps`, `lazyStats`, `fileTrace`. `boot` rebinds `LAZY_CACHE_BYTES` (a config `let`), so boot also takes `lfs`.

**`attachLazyContents`** (128 lines) is run by three test files (lazy-write, memfs-held, site-remote) through `new Function(...)` with named bindings (kind D below); the binding list there changes when it takes `lfs`.

**Call sites outside the area that change (caller calls callee), 4:** remoteSiteFile calls attachLazyContents; remoteFile calls attachLazyContents; runCron calls evictLazy; handleInner calls evictLazy.

**Tests that this move hits:**

- **Text of a call or of a state name changes** (kind A, measured): 16 assertion lines. inflate-arena.test.mjs: 116, 130, 134, 135; lazy-write.test.mjs: 45, 46; memfs-held.test.mjs: 27, 28, 104; opcache-compiled.test.mjs: 33, 34; site-remote.test.mjs: 53, 58; boot-phases.test.mjs: 54, 58; remote-perf-boot.test.mjs: 16
- **Order of two pieces that land in different files** (kind B, measured): none found.
- Order assertions whose pieces all stay inside this area (kept if the area keeps its file order): none found.
- Test files that name a function of this area on a non-comment line (8): inflate-arena.test.mjs, lazy-write.test.mjs, memfs-held.test.mjs, opcache-compiled.test.mjs, remote-segments.test.mjs, site-remote.test.mjs, boot-phases.test.mjs, remote-perf-boot.test.mjs.

## Remote packs (extra, recommended, with the lazy file system)

Target `runtime/index/packs.mjs`. The wiring of the remote OPcache and site packs, the boot packs, and the hooks. `boot` writes nine of these bindings, so this PR must land before `boot`.

**Line ranges** (156 lines, 9 functions):

| Lines | What is there |
| --- | --- |
| 844-905 | bootPackPaths, remotePacks, sitePacks, siteHooks, fetchBudget, siteState, remoteState, and 5 more |
| 917-1010 | remoteSiteFile, segFiles, remoteSegFile, remoteFile, l1State, loadBootPacks, dropBootPack |

**State and constants declared here:** `bootPackPaths` (845), `remotePacks` (848), `sitePacks` (851), `siteHooks` (852), `fetchBudget` (853), `siteState` (854), `remoteState` (855), `remoteOn` (856), `segFiles` (926), `l1State` (956).

**Functions and what they touch:**

| Function | Lines | Rebinds | Mutates | Reads | Takes after the move |
| --- | --- | --- | --- | --- | --- |
| `remoteOpenHook` | 859-879 | - | - | packs.remotePacks, packs.siteHooks, packs.segFiles | path, packs |
| `remoteCounters` | 885-887 | - | - | stats | stats |
| `remoteReadHook` | 888-899 | - | - | packs.remotePacks, packs.siteHooks | stream, kind, position, length, packs |
| `fetchRemotePack` | 900-905 | - | - | ENV | name, env |
| `remoteSiteFile` | 917-924 | - | - | packs.sitePacks, packs.siteHooks | FS, path, name, size, packs |
| `remoteSegFile` | 927-944 | - | packs.segFiles | packs.remotePacks | FS, path, name, size, seg, packs |
| `remoteFile` | 945-954 | - | - | packs.remotePacks | FS, path, name, size, packs |
| `loadBootPacks` | 957-992 | packs.l1State | - | ENV | env, packs |
| `dropBootPack` | 993-1010 | packs.bootPackPaths | - | - | FS, packs |

**State:** `packs` (R4): `bootPackPaths`, `remotePacks`, `sitePacks`, `siteHooks`, `fetchBudget`, `siteState`, `remoteState`, `l1State`, `segFiles`. Only `boot` (and `loadBootPacks`, `dropBootPack`, `remoteSegFile`) rebinds them. `runCron` and `handleInner` read three of them.

The three arrow constants `remoteOn` (856) and `tracing` (842), `heapOf` (467) read `ENV`: they take `env`.

**Call sites outside the area that change (caller calls callee), 7:** boot calls remoteCounters; boot calls remoteSiteFile; boot calls remoteFile; boot calls loadBootPacks; runCron calls dropBootPack; handleInner calls remoteCounters; handleInner calls dropBootPack.

**Tests that this move hits:**

- **Text of a call or of a state name changes** (kind A, measured): 16 assertion lines. inflate-arena.test.mjs: 116, 130, 134, 135; lazy-write.test.mjs: 45, 46; memfs-held.test.mjs: 27, 28, 104; opcache-compiled.test.mjs: 33, 34; site-remote.test.mjs: 53, 58; boot-phases.test.mjs: 54, 58; remote-perf-boot.test.mjs: 16
- **Order of two pieces that land in different files** (kind B, measured): none found.
- Order assertions whose pieces all stay inside this area (kept if the area keeps its file order): none found.
- Test files that name a function of this area on a non-comment line (8): inflate-arena.test.mjs, lazy-write.test.mjs, memfs-held.test.mjs, opcache-compiled.test.mjs, remote-segments.test.mjs, site-remote.test.mjs, boot-phases.test.mjs, remote-perf-boot.test.mjs.

## Database bridge (#1999)

Target `runtime/index/db-bridge.mjs`. The database handle bindings, the fault-injection state, the undo log, transactions, the SQL bridge, dump and import. The `export function setDbHandler` (line 147) stays in `index.js` as an export that sets the binding.

**Line ranges** (313 lines, 18 functions):

| Lines | What is there |
| --- | --- |
| 139-141 | dbHandler |
| 147-187 | setDbHandler, dbConnStats, sqlDb, shapeTables, shapeTableNames, sqlStorage, faultPending, and 11 more |
| 234-234 | countTable |
| 2920-2942 | d1ping, d1pingRun |
| 3167-3255 | undoLog, undoFailOn, dropOptionsGroup, undo, txnOp, txnRecover, txnEndStrict, and 2 more |
| 3298-3372 | sqlStatement, sqlRun, DUMP_PAGE |
| 3376-3456 | dumpSource, dumpTo, USER_OBJECTS, importInto |

**State and constants declared here:** `dbHandler` (141), `sqlDb` (157), `shapeTables` (160), `sqlStorage` (173), `faultPending` (176), `faultReq` (177), `sqlFailAt` (178), `sqlFailMsg` (179), `WRITE_LOSS_EVENT` (180), `stallAtMs` (181), `stallAt` (182), `stallResumes` (183), `sqlFailCron` (184), `endFailOn` (185), `killMsg` (186), `faultHeld` (187), `undoLog` (3171), `undoFailOn` (3172), `DUMP_PAGE` (3372), `USER_OBJECTS` (3434).

**Functions and what they touch:**

| Function | Lines | Rebinds | Mutates | Reads | Takes after the move |
| --- | --- | --- | --- | --- | --- |
| `setDbHandler` | 147-149 | db.dbHandler | - | - | h, db |
| `dbConnStats` | 151-153 | - | - | db.dbHandler | db |
| `shapeTableNames` | 161-170 | db.shapeTables | - | db.sqlDb | db |
| `countTable` | 234-234 | - | stats | - | sql, stats |
| `d1ping` | 2921-2924 | - | - | db.dbHandler | req, env, url, ctx, db |
| `d1pingRun` | 2925-2942 | - | - | db.dbHandler | req, env, url, ctx, db |
| `dropOptionsGroup` | 3173-3191 | - | - | ENV, oc.objectCache | env, oc |
| `undo` | 3192-3197 | db.undoLog | - | db.undoFailOn, stats | env = ENV, db, stats |
| `txnOp` | 3198-3200 | - | - | - | db, storage, op |
| `txnRecover` | 3201-3212 | - | - | - | db, storage |
| `txnEndStrict` | 3215-3225 | - | - | fault.endFailOn | db, storage, fault |
| `txnEnd` | 3229-3236 | - | - | fault.endFailOn | db, storage, fault |
| `dbping` (no module state) | 3241-3255 | - | - | - | env, url, sql |
| `sqlStatement` **AWKWARD** | 3298-3333 | fault.faultPending, fault.sqlFailAt | stats | db.sqlStorage, fault.faultReq, fault.sqlFailMsg, db.undoLog, fault.faultHeld | db, m, db, fault, stats |
| `sqlRun` | 3335-3364 | - | stats | db.undoLog | db, m, params, db, stats |
| `dumpSource` | 3376-3394 | - | - | db.sqlDb | env, from, db |
| `dumpTo` | 3395-3424 | - | - | - | writer, env, from |
| `importInto` (no module state) | 3435-3456 | - | - | - | db, storage, text, replace, append |

**State:** `db` (R4: `dbHandler`, `sqlDb`, `sqlStorage`, `shapeTables`, `undoLog`, `undoFailOn`) and `fault` (R4: ten fault-seam bindings, all armed in `PhpRuntime.fetch`). `faultHeld` and `stallResumes` are mutable consts (R5).

**`undo`** rebinds `undoLog` (it makes it on first use) and reads `undoFailOn` and `stats`; `txnOp`, `txnRecover`, `txnEnd*` call `undo`. So `undo` returns the log and the caller stores it, or `undo` takes `db`.

**`txnRecover`** calls `deleteFrameR2` (R2 area). Pass it as a callback until R2 moves.

**Operator switches:** the fault seams (`sqlFailAt`, `stallAt`, `endFailOn`, `killMsg`, `undoFailOn`) are armed from request headers in `PhpRuntime.fetch` (`faultArmed`, line 4216) and only for a request that passed the spike-token check. They are state here; the arming code stays. `dumpTo` and `importInto` read and replace the whole database.

**Call sites outside the area that change (caller calls callee), 12:** handleMessage calls countTable; handleMessage calls sqlStatement; PhpRuntime.alarmRun calls undo; PhpRuntime.fetch calls d1ping; PhpRuntime.fetch calls undo; PhpRuntime.fetch calls txnEndStrict; PhpRuntime.fetch calls txnEnd; cronFrame calls undo; cronFrame calls txnEnd; site.serve calls d1ping; handleInner calls dbConnStats; handleInner calls shapeTableNames.

**Tests that this move hits:**

- **Text of a call or of a state name changes** (kind A, measured): 13 assertion lines. db-lifecycle.test.mjs: 64; fault-inject.test.mjs: 48, 49, 82; mem-ledger.test.mjs: 111; oc-isolated-test.mjs: 34, 35; perf-line.test.mjs: 107; undo-log.test.mjs: 1074, 1132; write-loss.test.mjs: 340, 344, 578
- **Order of two pieces that land in different files** (kind B, measured): none found.
- Order assertions whose pieces all stay inside this area (kept if the area keeps its file order): fault-inject.test.mjs: 51
- Test files that name a function of this area on a non-comment line (10): db-lifecycle.test.mjs, fault-inject.test.mjs, frame-probe.test.mjs, import-hold.test.mjs, mem-ledger.test.mjs, oc-isolated-test.mjs, perf-line.test.mjs, r2-owned-prefix.test.mjs, undo-log.test.mjs, write-loss.test.mjs.

## Boot and runtime life (#2000)

Targets `runtime/index/boot.mjs` (boot gate, hand-off, `boot`) and `runtime/index/runtime-life.mjs` (handles, release, drop, reuse). `boot` is 477 lines in one function and rebinds 16 bindings; read [Awkward state](#awkward-state) first. `INSTALL` (4760-4788) is a PHP string used by `handleInner`; it can move with boot or stay.

**Line ranges** (614 lines, 9 functions):

| Lines | What is there |
| --- | --- |
| 122-137 | OPCACHE_DIR, OPCACHE_BLACKLIST, DOCROOT, INI_DEFAULTS, recycleRefusedLogged |
| 343-438 | bootPromise, runtimeLive, lastBootedPhp, releaseRuntime, bootGen, retirer, spare, and 10 more |
| 2071-2572 | gateDecisions, gateClock, bootGate, handOff, instantiating, boot |

**State and constants declared here:** `OPCACHE_DIR` (122), `OPCACHE_BLACKLIST` (124), `DOCROOT` (126), `INI_DEFAULTS` (132), `recycleRefusedLogged` (137), `bootPromise` (343), `lastBootedPhp` (350), `bootGen` (385), `retirer` (386), `spare` (388), `MODULE_IMPORTS_MEMORY` (391), `reuseMismatchLogged` (392), `memOf` (401), `lastSpareOffer` (402), `droppedAtSerial` (406), `PENDING_OFFER_MS` (407), `gateDecisions` (2077), `gateClock` (2078), `instantiating` (2095).

**Functions and what they touch:**

| Function | Lines | Rebinds | Mutates | Reads | Takes after the move |
| --- | --- | --- | --- | --- | --- |
| `runtimeLive` | 345-347 | - | - | rt.bootPromise | rt |
| `releaseRuntime` **AWKWARD** | 354-379 | rt.lastBootedPhp, rt.lastSpareOffer | - | rt.runtimeSerial, rt.spare, rt.memOf, rt.droppedAtSerial | php, rt |
| `reuseActive` | 393-400 | rt.reuseMismatchLogged | - | ENV | env, rt |
| `dropRuntime` **AWKWARD** | 408-414 | rt.bootPromise, rt.bootGen | rt.droppedAtSerial | rt.lastBootedPhp, rt.runtimeSerial, rt.retirer | rt |
| `dropRuntimeIdle` | 419-423 | - | - | rt.lastBootedPhp, rt.retirer | rt |
| `runSiteWpCli` | 427-438 | - | - | - | argv, ctl, origin |
| `bootGate` | 2079-2088 | rt.gateDecisions | - | ENV, rt.spare, led.ledger, rt.gateClock | env, led, rt |
| `handOff` | 2091-2094 | rt.bootPromise | - | rt.bootOrigin | origin, rt |
| `boot` **AWKWARD** | 2096-2572 | rt.lastBootedPhp, rt.runtimeSerial, rt.runtimeServed, rt.runtimeBootAt, rt.runtimeBootBytes, rt.bootOrigin, lfs.LAZY_CACHE_BYTES, packs.bootPackPaths, packs.remotePacks, packs.sitePacks, packs.siteHooks, packs.fetchBudget, packs.siteState, packs.remoteState, packs.l1State, rt.instantiating | rt.memOf, rt.droppedAtSerial, packs.segFiles | ENV, db.dbHandler, rt.bootGen, run.runEpoch, stats, rt.retirer, rt.spare, led.ledger | origin, env, db, led, lfs, packs, rt, run, stats |

**State:** `rt` (R4) with 17 fields, `packs` and `lfs` (from the earlier PRs). `boot` rebinds 16 bindings and mutates three. The rename PR that creates `rt` touches every use of the 17 bindings in `index.js` (`bootPromise` alone is on 35 lines).

**Calls to moved code:** `boot` calls `withPhp` and `handleMessage` (both stay): pass them in as functions.

**Constants** `OPCACHE_DIR`, `OPCACHE_BLACKLIST`, `DOCROOT`, `INI_DEFAULTS` (122-132) move with `boot`; `OPCACHE_DIR` is also used by packs.

**Security content inside `boot`:** the socket refusal decorator, `installPhpBasicAuth`, the strict `isFile` guard, the site-lock defines, the Turnstile defines. See [Security surface](#security-surface).

**Call sites outside the area that change (caller calls callee), 12:** ledgerSnapshot calls reuseActive; abandonRun calls dropRuntime; withPhp calls dropRuntime; PhpRuntime.alarmRun calls dropRuntime; PhpRuntime.alarmRun calls boot; PhpRuntime.fetch calls dropRuntime; cronFrame calls dropRuntime; site.serve calls runtimeLive; handleInner calls reuseActive; handleInner calls dropRuntime; handleInner calls dropRuntimeIdle; handleInner calls boot.

**Tests that this move hits:**

- **Text of a call or of a state name changes** (kind A, measured): 50 assertion lines. alarm-arm.test.mjs: 65, 185; async-email-wiring.test.mjs: 29; boot-phases.test.mjs: 48; build-evict-test.mjs: 43; cf-bridge.test.mjs: 279; drop-runtime.test.mjs: 83, 84, 86, 93, 94, 97, 101; email-handoff.test.mjs: 255, 256; heap-gate.test.mjs: 37, 53; install-keeps-runtime.test.mjs: 16; lazy-cache-default.test.mjs: 16; mem-ledger.test.mjs: 77, 80, 110; oc-isolated-test.mjs: 20; opcache-size.test.mjs: 18, 21; overflow.test.mjs: 312, 318, 346, 347, 349; purge-after-php.test.mjs: 83; release-runtime.test.mjs: 12, 15, 26; remote-perf-boot.test.mjs: 14; reuse-flag-off.test.mjs: 12, 14, 18, 19, 21, 25; runcron-lock.test.mjs: 92, 100, 184, 203; site-lock.test.mjs: 68, 79, 80; wp-cli-endpoint.test.mjs: 91, 92
- **Order of two pieces that land in different files** (kind B, measured): runtime/tests/php-auth.test.mjs:177 (order; pieces in stay/boot (handleInner,boot))
- Order assertions whose pieces all stay inside this area (kept if the area keeps its file order): cf-bridge.test.mjs: 283; php-auth.test.mjs: 175, 176
- Test files that name a function of this area on a non-comment line (35): a-purge.test.mjs, admin-password.test.mjs, alarm-arm.test.mjs, async-email-wiring.test.mjs, boot-gate.test.mjs, boot-phases.test.mjs, build-evict-test.mjs, call-id-a.test.mjs, cf-bridge.test.mjs, cron-deferred.test.mjs, cron-idle.test.mjs, drop-runtime.test.mjs, email-handoff.test.mjs, heap-gate.test.mjs, install-keeps-runtime.test.mjs, mem-ledger.test.mjs, memfs-held.test.mjs, memory-reuse.test.mjs, mysql-export.test.mjs, opcache-compiled.test.mjs, overflow.test.mjs, perf-line.test.mjs, php-auth.test.mjs, php-lock.test.mjs, purge-after-php.test.mjs, release-runtime.test.mjs, remote-perf-boot.test.mjs, remote-segments.test.mjs, reuse-flag-off.test.mjs, runcron-lock.test.mjs, site-lock.test.mjs, site-remote.test.mjs, template-boot.test.mjs, wp-cli-endpoint.test.mjs, tests/ci/js-syntax.sh.

## Cron (#1997)

Target `runtime/index/cron.mjs`. The cron leg (`runCron`, 177 lines with an embedded PHP script), its frame (`cronFrame`), the dedupe prune, and the storage key names. The alarm methods (`PhpRuntime.alarm` 3584, `alarmRun` 3635-3836, `cronIdle` 3837) stay in the class: they own storage and set ten bindings. Moving them is a later sprint.

**Line ranges** (236 lines, 3 functions):

| Lines | What is there |
| --- | --- |
| 457-458 | cronMoreGate |
| 2604-2615 | CRON_SKIP_KEY, CRON_CLEAN_KEY, CRON_LAST_KEY, CRON_VERSION_PENDING_KEY, CRON_VERSION_ABORT_KEY, CRON_ALARM_BUILD_KEY, CRON_BACKLOG_KEY, and 1 more |
| 4314-4535 | pruneDedupe, cronFrame, runCron |

**State and constants declared here:** `cronMoreGate` (458), `CRON_SKIP_KEY` (2604), `CRON_CLEAN_KEY` (2605), `CRON_LAST_KEY` (2607), `CRON_VERSION_PENDING_KEY` (2609), `CRON_VERSION_ABORT_KEY` (2610), `CRON_ALARM_BUILD_KEY` (2611), `CRON_BACKLOG_KEY` (2613), `CRON_BACKLOG_STREAK_KEY` (2615).

**Functions and what they touch:**

| Function | Lines | Rebinds | Mutates | Reads | Takes after the move |
| --- | --- | --- | --- | --- | --- |
| `pruneDedupe` (no module state) | 4315-4325 | - | - | - | storage, now, ttlMs, limit = 128 |
| `cronFrame` | 4333-4358 | - | - | run.runEpoch, fail.failureSeq, stats | frame, fn, fail, run, stats |
| `runCron` **AWKWARD** | 4359-4535 | cron.cronMoreGate, mail.tickMail | - | ENV, packs.remotePacks, packs.sitePacks, packs.fetchBudget | getBooted, cleanDue = false, mail = null, { held = false, frame = null } = {}, env, cron, mail, packs |

**State:** `cron` (`cronMoreGate`) and `mail` (`tickMail`), both R4. `runCron` also reads `ENV`, `remotePacks`, `sitePacks`, `fetchBudget` at its end (R1 each, once), and `cronFrame` reads `runEpoch` and `failureSeq` twice, across an `await` (R2: accessors).

**Dependencies to pass in or import:** `withPhp`, `undo`, `txnEnd`, `dropRuntime`, `ocReqForget`, `dropBootPack`, `evictLazy`. Boot stays in `index.js` this sprint, so `dropRuntime` (and any other boot name `runCron` calls) is passed in as a callback parameter. `undo`, `txnEnd`, `ocReqForget`, `dropBootPack` and `evictLazy` are imported from their new modules (db bridge, object cache, packs, lazy fs); each takes its own state object. `withPhp` also stays and is injected.

**`runCron` is 177 lines, of which 142 (4377-4518) are an embedded PHP template.** Three tests render that template by cutting it out of the source (cron-email-first, cron-run-queue, email-handoff; kind D). Do not touch the text.

**The 8 key constants** (`CRON_SKIP_KEY` ... `CRON_BACKLOG_STREAK_KEY`, lines 2604-2615) are used by `PhpRuntime.alarm` and `alarmRun` too. Export them from `cron.mjs`.

**Call sites outside the area that change (caller calls callee), 2:** PhpRuntime.alarmRun calls runCron; handleInner calls runCron.

**Tests that this move hits:**

- **Text of a call or of a state name changes** (kind A, measured): 27 assertion lines. alarm-arm.test.mjs: 64, 170, 185, 189; cron-as-budget.test.mjs: 48; cron-bound.test.mjs: 40; cron-deferred.test.mjs: 26; cron-email-first.test.mjs: 19; cron-health.test.mjs: 77, 85; cron-leg-due.test.mjs: 43; cron-run-queue.test.mjs: 18; email-handoff.test.mjs: 249, 252, 253, 255, 256, 299; import-hold.test.mjs: 30; move-hold.test.mjs: 51; runcron-lock.test.mjs: 92, 93, 100, 184, 186, 203; write-loss.test.mjs: 345
- **Order of two pieces that land in different files** (kind B, measured): runtime/tests/email-handoff.test.mjs:252 (order; pieces in cron/stay (runCron,toPhpObject))
- Order assertions whose pieces all stay inside this area (kept if the area keeps its file order): cron-health.test.mjs: 91, 94, 95
- Test files that name a function of this area on a non-comment line (14): alarm-arm.test.mjs, cron-bound.test.mjs, cron-deferred.test.mjs, cron-email-first.test.mjs, cron-health.test.mjs, cron-leg-due.test.mjs, cron-run-queue.test.mjs, cron-wake.test.mjs, db-lifecycle.test.mjs, email-handoff.test.mjs, import-hold.test.mjs, move-hold.test.mjs, runcron-lock.test.mjs, write-loss.test.mjs.

## R2, uploads, invoices (extra, later)

Target `runtime/index/r2-ops.mjs`. The R2 bridge op, the upload staging, the upload-intent sweep, the signed invoice download.

**Line ranges** (289 lines, 13 functions):

| Lines | What is there |
| --- | --- |
| 691-697 | MAX_BODY_BYTES, MAX_UPLOAD_BYTES, STAGE_MIN_BYTES |
| 706-749 | sniff, stageFile, stageUpload |
| 2574-2589 | reserveTableReady, imageJob |
| 2682-2877 | r2op, r2opInner, r2RecordIfNew, deleteFrameR2, uploadRun, uploadIntentMark, uploadSweepAt, and 3 more |
| 2892-2917 | serveInvoice |

**State and constants declared here:** `MAX_BODY_BYTES` (693), `MAX_UPLOAD_BYTES` (696), `STAGE_MIN_BYTES` (697), `reserveTableReady` (2574), `uploadRun` (2825), `uploadSweepAt` (2835).

**Functions and what they touch:**

| Function | Lines | Rebinds | Mutates | Reads | Takes after the move |
| --- | --- | --- | --- | --- | --- |
| `sniff` (pure) | 707-720 | - | - | - | b |
| `stageFile` (no module state) | 722-727 | - | - | - | env, bytes, contentType |
| `stageUpload` (no module state) | 731-749 | - | - | - | req, env |
| `imageJob` | 2577-2589 | - | - | ENV | B, job, env |
| `r2op` | 2684-2695 | - | stats | - | op, stats |
| `r2opInner` | 2697-2789 | up.reserveTableReady | - | ENV, db.sqlDb, db.undoLog | op, env, db, up |
| `r2RecordIfNew` | 2792-2799 | - | - | db.sqlDb, db.undoLog | B, key, db |
| `deleteFrameR2` | 2802-2822 | - | - | db.sqlDb, db.undoLog | req, keys, env, db |
| `uploadIntentMark` | 2826-2830 | - | up.uploadRun | run.runCallId | B, key, run, up |
| `uploadSweepThrottled` | 2836-2854 | up.uploadSweepAt | - | db.dbHandler | env, db, up |
| `runMediaSweep` | 2855-2868 | - | - | db.dbHandler | env, db |
| `releaseReservedKey` | 2870-2877 | - | - | ENV, db.sqlDb | key, env, db |
| `serveInvoice` (no module state) | 2896-2917 | - | - | - | req, env, url |

**State:** `up` (R4: `reserveTableReady`, `uploadRun`, `uploadSweepAt`); reads `sqlDb`, `undoLog`, `dbHandler`, `runCallId`.

Security content: `r2opInner` refuses a mutation under a deploy-owned prefix and guards reads (`r2-owned-prefix.mjs`); `serveInvoice` verifies a signed download.

**Call sites outside the area that change (caller calls callee), 6:** abandonRun calls deleteFrameR2; handleMessage calls r2op; txnRecover calls deleteFrameR2; PhpRuntime.fetch calls runMediaSweep; handleInner calls deleteFrameR2; handleInner calls uploadSweepThrottled.

**Tests that this move hits:**

- **Text of a call or of a state name changes** (kind A, measured): 20 assertion lines. r2-owned-prefix.test.mjs: 56, 143; r2-reserve.test.mjs: 146, 150, 154, 155, 156, 157; r2-snapshots-prefix.test.mjs: 75, 166; upload-intent.test.mjs: 343, 344, 345, 346, 347, 354; write-loss.test.mjs: 332, 413, 414, 415
- **Order of two pieces that land in different files** (kind B, measured): none found.
- Order assertions whose pieces all stay inside this area (kept if the area keeps its file order): r2-reserve.test.mjs: 148, 152
- Test files that name a function of this area on a non-comment line (6): cron-wake.test.mjs, r2-owned-prefix.test.mjs, r2-reserve.test.mjs, r2-snapshots-prefix.test.mjs, upload-intent.test.mjs, write-loss.test.mjs.

## Outbound HTTP and self-fetch (extra, later)

Target `runtime/index/http-op.mjs`. PHP's outbound HTTP, the allow-list refusal, the self-fetch hops through the pool object.

**Line ranges** (222 lines, 9 functions):

| Lines | What is there |
| --- | --- |
| 2944-3165 | HTTP_MAX_BYTES, isSelfHost, selfFetchFromCache, selfFetchCacheOrRefuse, selfFetchOnPool, httpRefusal, httpHop, and 3 more |

**State and constants declared here:** `HTTP_MAX_BYTES` (2961).

**Functions and what they touch:**

| Function | Lines | Rebinds | Mutates | Reads | Takes after the move |
| --- | --- | --- | --- | --- | --- |
| `isSelfHost` | 2962-2964 | - | - | rt.bootOrigin | url, rt |
| `selfFetchFromCache` | 2971-2996 | - | - | ENV, db.dbHandler, oc.ocCtx, run.runCallId | url, method, headers, signal, env, db, oc, run |
| `selfFetchCacheOrRefuse` | 2999-3004 | - | - | run.runCallId | url, method, headers, signal, missWhy, run |
| `selfFetchOnPool` | 3005-3029 | run.ovHeld | - | ENV, oc.ocCtx, run.runCallId | url, method, headers, body, signal, env, oc, run |
| `httpRefusal` | 3030-3035 | - | - | ENV | url, env |
| `httpHop` | 3038-3044 | - | - | ENV, oc.ocCtx, run.ovHeld | url, ovs, env, oc, run |
| `httpFirstHopRefusal` | 3046-3054 | - | - | ENV | op, env |
| `httpOp` | 3061-3071 | - | - | oc.ocCtx | op, oc |
| `httpOpRun` | 3072-3165 | - | stats | ENV, db.sqlDb, run.runCallId, db.undoLog | op, env, db, run, stats |

**State:** only `selfFetchOnPool` rebinds (`ovHeld`, R3). It reads `ocCtx`, `runCallId`, `bootOrigin`, `dbHandler`, `sqlDb`, `undoLog`.

Security content: `httpRefusal` (allow-list and sockets refusal), `httpHop` (redirect hops), `httpFirstHopRefusal`.

**Call sites outside the area that change (caller calls callee), 1:** handleMessage calls httpOp.

**Tests that this move hits:**

- **Text of a call or of a state name changes** (kind A, measured): 30 assertion lines. http-nonblocking.test.mjs: 28, 32, 36, 37, 38, 42; overflow.test.mjs: 265, 266, 275; php-lock.test.mjs: 601; self-fetch.test.mjs: 35, 36, 37, 75, 102, 103, 104, 106, 116, 127, 142, 161, 162, 163, 165, 167, 179, 197, 212, 216
- **Order of two pieces that land in different files** (kind B, measured): none found.
- Order assertions whose pieces all stay inside this area (kept if the area keeps its file order): http-nonblocking.test.mjs: 37; self-fetch.test.mjs: 79, 118, 169
- Test files that name a function of this area on a non-comment line (4): http-nonblocking.test.mjs, overflow.test.mjs, php-lock.test.mjs, self-fetch.test.mjs.

## Cloudflare service ops (extra, later)

Target `runtime/index/bridge-ops.mjs`. AI alt text, zone purge, PDF render, Turnstile, analytics. `preverifyTurnstile` (4540) is the front Worker's side of Turnstile; it moves with them.

**Line ranges** (267 lines, 7 functions):

| Lines | What is there |
| --- | --- |
| 1622-1644 | AI_ALT_DEFAULT_MODEL, captionLength |
| 1664-1818 | aiAltOp, purgeZoneOp, browserRenderOp |
| 1821-1892 | turnstileSlot, turnstileOp, analyticsOp |
| 4537-4553 | preverifyTurnstile |

**State and constants declared here:** `AI_ALT_DEFAULT_MODEL` (1641), `turnstileSlot` (1834).

**Functions and what they touch:**

| Function | Lines | Rebinds | Mutates | Reads | Takes after the move |
| --- | --- | --- | --- | --- | --- |
| `captionLength` | 1642-1644 | - | - | ENV | env |
| `aiAltOp` | 1664-1715 | - | stats | ENV | op, env, stats |
| `purgeZoneOp` | 1717-1756 | - | stats | ENV | op, env, stats |
| `browserRenderOp` | 1764-1818 | - | stats | ENV | op, env, stats |
| `turnstileOp` | 1835-1864 | - | stats | ENV, turnstileSlot | op, env, stats, turnstileSlot |
| `analyticsOp` | 1873-1892 | - | stats | ENV | op, env, stats |
| `preverifyTurnstile` (no module state) | 4540-4553 | - | - | - | req, env, url |

**State:** only `stats` (R5) and `ENV`; the Turnstile slot is a created instance (`turnstileSlot`, R5).

Security content: `turnstileOp` and `preverifyTurnstile` (the token check), `browserRenderOp` (signs download links with `INVOICE_TOKEN`), `purgeZoneOp` (zone purge with an API credential).

**Call sites outside the area that change (caller calls callee), 5:** handleMessage calls aiAltOp; handleMessage calls purgeZoneOp; handleMessage calls browserRenderOp; handleMessage calls turnstileOp; handleMessage calls analyticsOp.

**Tests that this move hits:**

- **Text of a call or of a state name changes** (kind A, measured): 4 assertion lines. r2-snapshots-prefix.test.mjs: 175; turnstile.test.mjs: 513, 514, 515
- **Order of two pieces that land in different files** (kind B, measured): none found.
- Order assertions whose pieces all stay inside this area (kept if the area keeps its file order): none found.
- Test files that name a function of this area on a non-comment line (3): r2-snapshots-prefix.test.mjs, runcron-lock.test.mjs, turnstile.test.mjs.

## What stays in index.js

After all eight move PRs, `index.js` holds about 2598 lines of code plus the state objects. These parts stay, by design:

| Lines | What | Why it stays |
| --- | --- | --- |
| 1-121 | imports and bundle buffers | The imports are the wiring. The bundle imports must be in the main module. |
| 138 | `ENV` | Rebound by five entry points that stay. |
| 342, 439-575 | `stats`, memory trace, ledger, heap, isolate counters, `siteOrigin` | Read by 30 functions in most areas; diagnostic code with 13 reads in `ledgerSnapshot`. A state object plus a later PR. |
| 585-690 | shed bound, `withRunCall`, `runEndedResponse`, `abandonRun`, `withPhp` | The PHP lock and run control: every area calls `withPhp`. Move last, after the others have their state objects. |
| 755-770 | `noteFailure`, `trimStats` | Write `stats` and two counters; used by `handleMessage` and `sqlStatement`. |
| 1894-2069 | `handleMessage` | The router for every message from PHP. It rebinds 8 bindings and calls into six areas. It is the last consumer of every state object. |
| 3458-3507 | `opcacheMark`, `opcacheStats`, header constants, `ovPickerFor` | Small, used only by the class and `handleInner`. |
| 3508-4297 | `PhpRuntime` (790 lines) | A Durable Object class; a migration names it. Methods: constructor 3511, `requestPurge` 3526, `sendDuePurge` 3540, `alarm` 3584, `alarmRun` 3635, `cronIdle` 3837, `fetch` 3870 (427 lines, rebinds 18 bindings). |
| 4299-4312, 4555-4758 | `phpObjectName`, `frameProbe`, `frameProbeRaw`, `toPhpObject`, `toPhpObjectCall` | The front Worker's call into the object. Reads no state; they are move candidates for a later sprint, but `toPhpObjectCall` seals token headers and is a security surface. |
| 4760-4788 | `INSTALL` (a PHP string) | Used by `handleInner`. May go with boot. |
| 4790-5022 | `site` (`fetch`, `serve`) | The front Worker routing and its gates. |
| 5026-5063, 5067-5133 | `Pages`, the default export | Exports. |
| 5155-5890 | `handle`, `handleInner` (733 lines) | The PHP request path; rebinds 18 bindings. |

The nine largest units hold 46 percent of the file (2,716 of 5,890 lines): `handleInner` 733, `PhpRuntime.fetch` 428, `boot` 477, `site.serve` 224, `PhpRuntime.alarmRun` 202, `runCron` 177, `handleMessage` 176, `toPhpObjectCall` 171, `attachLazyContents` 128. Splitting them is not in this sprint.

## Pure functions: the first move PR

These 24 functions, the class `RunEnded` and the constants `RUN_ENDED_REPLY` and `OC_SEP` are the first move PR (#1995). Each has no module state and no ambient I/O. Moving them changes no signature, so no test assertion changes except the "where is this function" lookups that #1994 covers.

`tablePrefix`, `readFailed`, `ocGroupOf`, `dbTableOf`, `diffCounts`, `ocKvKey`, `lockBoundsFromEnv`, `phpShedResponse`, `isMediaUpload`, `newStats`, `zipEntries`, `siteRefusal`, `buildZipIndex`, `lazyEntryData`, `lazyEntrySize`, `domainOfAddress`, `cleanAlt`, `disposeRpc`, `b64encode`, `b64decode`, `sqlChanges`, `sqlParams`, `sqlRow`, `quoteId`.

**Held back on purpose:** `pageCacheHeaders` (pure, but it decides what the shared edge cache keeps; goes with #1998 and ernst) and `sniff` (pure, flags uploads that look like code; goes with R2 and uploads).

**Next tier, pure once `env` is a parameter** (read only `ENV`): `ocL2On`, `ocTtlMs`, `arenaOn`, `captionLength`, `httpRefusal`, `purgeCtx`, and the arrows `remoteOn`, `tracing`. **No module state, but I/O** (they move with their area, no state parameter): `memIdOf`, `stageFile`, `stageUpload`, `mailRetryArm`, `mailRetryStore`, `emailDueToCron`, `mailDeadCount`, `serveInvoice`, `dbping`, `importInto`, `opcacheStats`, `phpObjectName`, `pruneDedupe`, `preverifyTurnstile`, `frameProbe`, `frameProbeRaw`.

## Security surface

The rule in #2001: a move that touches auth, token or header gates, operator switches or file serving gets an ernst review. Measured by searching each function body for token and gate names (`SPIKE_TOKEN`, `tokensEqual`, `adminGate`, `perfHeadersAllowed`, `sealTokenHeaders`, `demoLocked`, Turnstile), operator switches (`MEM_LEDGER`, `HEADROOM_PROBE`, `x-pf-fault`, `FILE_TRACE`, `OBJECT_CACHE_L2`), file serving (`serveInvoice`, `isReadGuarded`, `refuseOp`, `phpSourcePath`, `strictIsFile`) and outbound allow lists.

| Area | Ernst | What is on the surface |
| --- | --- | --- |
| pure | no | Nothing in the 24 functions. `sniff` and `pageCacheHeaders` are held back for that reason. |
| email | no | `sendEmail` calls `demoLocked` and `emailOp` calls `precheckRecipients`: abuse controls. Moved unchanged. The internal paths `/_mail-retry` and the email-due path are refused in `default.fetch` and routed in `PhpRuntime.fetch`; both stay. |
| page cache | **yes** | `pageCacheHeaders` decides what the shared edge cache may store (no `Set-Cookie`, no cookie or authorization on the request, no `private`). A mistake leaks a logged-in page. The purger asks for zone purges. |
| object cache | no | `OBJECT_CACHE_L2` is a deploy setting. |
| lazy fs, packs | no | `LAZY_ARENA` and `FILE_TRACE` are deploy settings. Packs fetch compiled PHP through the Assets binding; the gate that hides `/_pf/` is in `site.serve` and stays. |
| database bridge | **yes** | The fault seams (`sqlFailAt`, `stallAt`, `endFailOn`, `killMsg`, `undoFailOn`) are armed from request headers in `PhpRuntime.fetch` (line 4216), only for a request that passed the spike-token check and `faultArmed`. `dumpTo` and `importInto` read and replace the whole database. |
| boot | **yes** | The socket refusal, `installPhpBasicAuth`, the strict `isFile` guard (`php-source-guard.mjs`, second layer), the site-lock defines and the Turnstile defines. |
| cron | no | `CRON_TEST_FATAL` is a test hook that injects PHP. The cron tick path gates (`CRON_TICK_PATH`, the spike token on `/_runcron`) are in `default.fetch` and `PhpRuntime.fetch`, which stay. |
| R2, uploads, invoices | **yes** | `r2opInner` and `deleteFrameR2` refuse mutation under a deploy-owned prefix; `serveInvoice` checks a signed, expiring download. |
| outbound HTTP | **yes** | `httpRefusal`, `httpHop`, `httpFirstHopRefusal`: the allow list and redirect checks (SSRF surface). |
| Cloudflare service ops | **yes** | `turnstileOp`, `preverifyTurnstile` (token check), `browserRenderOp` (signs links with `INVOICE_TOKEN`), `purgeZoneOp` (API credential). |

**Gates that stay in `index.js`:** `site.fetch` and `site.serve` (spike token, admin gate, PHP source filter, `/_pf/` block), `PhpRuntime.fetch` (token routes, operator fault headers), `default.fetch` (admin gate, internal paths), `toPhpObjectCall` (token header seal), `handleInner`, `memIdOf` (operator-only request id). A move PR does not change them, but it edits call sites inside them (see each area's call-site list). Ask the reviewer to check that the order of the gates is unchanged; the order assertions in the tests cover most of it.

## Test hazard

**How many.** 135 files under `runtime/tests`, `tests` and `deploy/tests` name `index.js` on a non-comment line (command 3 below; #2001 says 137, from a looser `grep -rlE`). 114 of them read it with `readFileSync` (command 4). No test imports it as a module (it loads php-wasm).

**What #1994 fixes.** Tests that look up a function with `src.indexOf('function X(')`, and tests that grep the whole text, keep working when they read `index.js` plus `runtime/index/*.mjs` as one text. Cutting a body with `src.indexOf('\n}\n', a)` also works: 21 files use it (29 lines; command 5), and a moved function still ends with `\n}\n` if it stays a top-level declaration.

**What still breaks.** Five kinds:

- **A. Call text or state-name text.** An assertion holds source text that contains a call to a function that now takes more arguments, or a state name that is now `mail.pendingEmails`. 198 lines, listed per area above. The method is a script, not a grep: for each quoted string and regex in a test file, it finds the text in `index.js`, maps the line to its unit and area, and keeps the hit when the text names a state binding that unit touches or calls a function that gains parameters. Some hits are test stubs that copy the source; read each one before you change it. The count is a floor for the areas it names and may include stubs.
- **B. Order across files.** An assertion that piece X comes before piece Y, where the pieces move to different files (or one moves and one stays). Measured: 3 cases. The script follows each variable in an order assertion to its `indexOf` line and maps the literal to a unit. It resolved 103 of 149 order assertions; 46 could not be resolved (listed below) and need a human read. Order inside one moved area is kept if the area keeps its file order (the "inside this area" lists).
- **C. Slice to the next declaration.** A test cuts from one function to the next marker (for example `'\n}\n\n// Which object serves'` in `sqlimport-do.test.mjs:35`). A pinned comment or a neighbouring function that moves breaks it. Command 5 lists the 29 lines. Check each when its function moves; the one that pins a comment is `sqlimport-do.test.mjs:35` (the text before `phpObjectName`, which stays).
- **D. Extract and run.** 14 test files cut a function out of the source and run it with `new Function(names..., body)` and a hand-made scope. When the function takes a new parameter, the list of names and the scope in the test change. The affected functions: `attachLazyContents` (lazy-write, memfs-held, site-remote), `arenaOn` (inflate-arena), `pageCacheHeaders` (page-cache-ttl, twice), `r2opInner` and `deleteFrameR2` (r2-owned-prefix, r2-snapshots-prefix), `aiAltOp` (r2-snapshots-prefix), `disposeRpc` (rpc-dispose), `httpHop` (self-fetch), `pruneDedupe` (email-handoff), `memIdOf` (write-loss), the `runCron` template (cron-email-first, cron-run-queue, email-handoff), the gate blocks between `@admin-gate-begin` and `@php-gate-begin` markers (access-gate), and the heap probe template (heap-trace-output). The markers `// @admin-gate-begin`, `// @admin-gate-end`, `// @php-gate-begin`, `// @php-gate-end` sit in `default.fetch` and `handleInner`; they must stay in the code that the test extracts.
- **E. A test that edits `index.js`.** `php-source-layers-e2e.sh` copies `index.js`, removes one line with a Python script that requires exactly one hit, and runs. If that line moves to a module, the script must point at the new file. It is the only such test found (command 7).

**Unresolved order assertions (46).** The script could not tie two pieces to `index.js`. Read these by hand when a move touches the area: a-purge.test.mjs:179, a-purge.test.mjs:220, a-purge.test.mjs:269, a-purge.test.mjs:272, access-gate.test.mjs:357, access-gate.test.mjs:393, admin-password.test.mjs:329, admin-password.test.mjs:336, admin-password.test.mjs:340, alarm-arm.test.mjs:121, alarm-arm.test.mjs:187, build-evict-test.mjs:27, cron-as-budget.test.mjs:27, cron-email-first.test.mjs:33, cron-health.test.mjs:58, cron-run-queue.test.mjs:113, cron-self-tick.test.mjs:32, heap-trace-output.test.mjs:197, install-title.test.mjs:95, mem-trace.test.mjs:34, operator-switch-php.test.mjs:64, operator-switch-php.test.mjs:66, perf-headers.test.mjs:26, perf-headers.test.mjs:133, php-lock.test.mjs:25, php-lock.test.mjs:208, php-source-guard.test.mjs:121, r2-owned-prefix.test.mjs:58, r2-owned-prefix.test.mjs:145, r2-reserve.test.mjs:18, r2-snapshots-prefix.test.mjs:77, r2-snapshots-prefix.test.mjs:177, runcron-lock.test.mjs:32, runcron-lock.test.mjs:250, runcron-lock.test.mjs:260, self-fetch.test.mjs:125, site-lock.test.mjs:102, site-lock.test.mjs:109, sqlimport-do.test.mjs:20, template-boot.test.mjs:58, template-boot.test.mjs:61, template-boot.test.mjs:66, upload-intent.test.mjs:76, tests/load/page_stale.py:241, tests/load/page_stale.py:283, tests/load/page-stale-test.py:48.

## Limits

- The state lists come from a tokenizer I wrote (strings, templates, comments and regex literals are skipped; a name inside a string is not a reference). It does not resolve shadowing beyond `const`/`let`/`var` in the same body and the parameter list. Calls into imported modules are not followed: an imported helper may hold its own state.
- "Mutates" means `name.set(`, `.push(`, `.delete(` and similar, or `name.field =`. A call on a binding such as `ENV.MEDIA.delete(` is I/O, not a change of `ENV`; the tables list `ENV` only when it is rebound or read.
- The function counts use top-level declarations. Methods of `PhpRuntime`, `Pages`, `site` and the default export are listed as units in the "stays" part.
- The kind A and kind B tests lists are a script's reading of 135 files. They are a starting list for each PR, not a proof of the absence of others. The control: the script finds the known cases `rpc-dispose.test.mjs:35` and `email-handoff.test.mjs:486`.
- Memory: no run time was measured. This page says nothing about speed or isolate memory; a move that adds an import changes the module graph, not the code.

## Reproduce

Counts at main `3b8d3b4a` (run from the repo root):

```
wc -l runtime/index.js                                              # 1. 5890
grep -c '^export\|^async function\|^function' runtime/index.js      # 2. 164 (the #1320 count)
grep -rnE '(^|[^A-Za-z0-9_./-])((\.\./)*runtime/|\.\./|\./|\$[A-Za-z_{}]+/)?index\.js' runtime/tests tests deploy/tests \
  --include='*.mjs' --include='*.js' --include='*.sh' --include='*.cjs' --include='*.py' --include='*.yml' \
  | grep -vE '^[^:]*:[0-9]+:\s*(//|#|\*)' | grep -vE '[a-z0-9]-index\.js|wp-content|\.html|goldens' \
  | cut -d: -f1 | sort -u | wc -l                                      # 3. 135
grep -lE "readFileSync\([^)]*index\.js" <the files of 3> | wc -l          # 4. 114
grep -hF "indexOf('\\n}\\n" <the files of 3> | wc -l                  # 5. 29 lines in 21 files
grep -nE "new Function\(" <the files of 3>                          # 6. the kind D list (14 files)
grep -nE "cp .* index\.js|> *index\.js|writeFileSync\(.*index\.js" runtime/tests/*.sh   # 7. kind E
```

The per-function tables, the dependency table and the test lists come from five small Node scripts (a unit finder, a state reader, a purity pass, a dependency pass and a test matcher) kept in scratch; they are not committed. The unit finder is checked by this fact: its 161 function units plus 3 classes cover every `^function`, `^async function`, `^class` and `^export` line (the 164 of command 2).
