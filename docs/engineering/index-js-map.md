# Map of spikes/b2-wordpress/index.js

This page is a map. It changes no code. It is step 1 of the plan in [#1320](https://github.com/skyphusion-labs/pagefeather/issues/1320): a map first, then one area per pull request, moves never mixed with behaviour changes, and module state passed in explicitly.

Written 2026-12-06. Every line number, count and name below was measured at main `df2e6586`. It supersedes the figure in the #1320 body (measured 2026-11-22: 5,492 lines, 158 functions). The file grows fast, so measure again before you act on a line number. The commands are in [Reproduce](#reproduce). Line ranges are inclusive.

## Counts

```
cd spikes/b2-wordpress
wc -lc index.js                                          # 5945 lines, 383222 bytes
grep -c '^import ' index.js                              # 104 import statements
grep -c '^export\|^async function\|^function' index.js   # 169 (the figure in #1320)
grep -c '^function ' index.js                            # 105
grep -c '^async function ' index.js                      # 58
grep -c '^export function' index.js                      # 1 (setDbHandler)
grep -cE '^(let|var) ' index.js                          # 81
grep -c '^const ' index.js                               # 75
grep -cE '^(export )?class ' index.js                    # 4 (RunEnded, WooCheckout, PhpRuntime, Pages)
cd ../..
grep -rlE 'readFileSync\([^)]*index\.js' spikes/b2-wordpress/tests tests | wc -l                              # 111
grep -rlE "from ['\"]\.\./index\.js['\"]|import\(['\"]\.\./index\.js" spikes/b2-wordpress/tests tests | wc -l  # 0
```

How the numbers fit: 105 + 58 + 1 = 164 function declarations. The 169 in #1320 is 163 plain functions plus 6 lines that start with `export` (one function, three classes, `export { ContainerProxy }`, `export default`). The 81 `let` and 75 `const` lines hold 156 top-level variables (one per line). Three of the `const` lines are arrow functions: `heapOf` (466), `tracing` (841), `remoteOn` (855). The parser (see Method) also counts 360 imported names; two of them are never used: `emailBackoffDelay` (line 8) and `bootRefusedResponse` (line 70). Each appears once in the file, in its import.

## What makes the split hard

These facts come from the measurements below. They set the rules for every move.

1. **No test imports `index.js`.** It cannot load under node, because it loads the PHP engine. 111 test files read it as text and check the source with a pattern. A move breaks every such test that names the moved code. Each move PR must repoint those tests in the same PR, and must show that each repointed guard still turns red on a changed line.
2. **`ENV` is a module `let` that six places rebind** (lines 1606, 2935, 3550, 3682, 3910, 4837) and 40 functions read. A moved function takes `env` as a parameter. The caller passes `ENV`.
3. **State crosses areas.** `stats` is changed in place by 21 functions in 8 areas. `pendingEmails` is a `let` that four functions in four areas rebind. `bootPromise`, `undoLog`, `sqlDb`, `ocCtx` and `ovHeld` are the same kind. A moved area cannot own these. It must receive them.
4. **Few functions are pure.** 29 of 164 touch no module state and no ambient I/O. See [Pure functions](#pure-functions).
5. **Nine functions hold 2,735 lines, 46 percent of the file:** `handleInner` 5212-5945 (734), `boot` 2086-2562 (477), `PhpRuntime.fetch` 3907-4333 (427), `site.serve` 4836-5081 (246), `PhpRuntime.alarmRun` 3672-3870 (199), `runCron` 4396-4572 (177), `handleMessage` 1884-2059 (176), `toPhpObjectCall` 4625-4795 (171), `attachLazyContents` 1026-1153 (128). The areas around them must move first. These nine are split in place last.
6. **`index.js` must keep its exports.** `wrangler.toml` names `PhpRuntime` and `WooCheckout` as Durable Object classes (`class_name`) and `Pages` as a cached export. Its `main` is `index.js`, `index-a.js` or `index-a-lean.js`. `index-a.js` imports `setDbHandler` and re-exports `Pages` from `./index.js`; `index-a-lean.js` re-exports `Pages` and `PhpRuntime`. `ContainerProxy` is exported at line 2914 for the containers library. The classes, the default export and `setDbHandler` stay exported from `index.js`; their bodies can shrink.
7. **Work at module load.** Line 170 calls `setShapeTables(shapeTableNames)`. Lines 2933-2941 set `WooCheckout.outboundByHost`. These factories run at load: `createVersionsGuard` (264), `newStats` (341), `createRetirer` (385), `createSpare` (387), `moduleImportsMemory` (390), `createLedger` (453), `createSqlMeter` (454), `createTrace` (840), `createPhpLock` (568), `createGateClock` (2068), `new TurnstileSlot` (1824), and `Math.random` for `ISOLATE_ID` (515). Keep each of them in `index.js`, so the order does not change.
8. **A new test file must be named in a workflow.** The step "Every engine test is named in a workflow (#1010)" (`tests/ci/engine-tests-wired-test.sh`) fails on a `*.test.mjs` under `spikes/b2-wordpress/tests/` that no workflow names. Add each new test to `ci.yml` in the same PR.

## Method

I parsed `index.js` with `@babel/parser` 7.29.7 (module mode) and walked the tree with my own scope tracking. The script lives in scratch and is not committed. It does this:

1. Lists every top-level statement: imports, functions, classes, and each declarator of a `let`, `var` or `const`. Methods of the four classes, the properties of `site` (4827) and the properties of the default export are analysed one by one.
2. For each of them, finds every identifier that resolves to a top-level binding (a name declared in a function, a parameter, a catch variable or a block hides the top-level one). A reference is a **read**, a **write** (the name is rebound with `=`, `+=`, `++`, a destructuring target) or a **mutation in place** (member assignment through the name, `delete`, or a call to `set`, `add`, `delete`, `clear`, `push`, `pop`, `shift`, `unshift`, `splice`, `sort`, `reverse`, `fill`, `assign`, `append` on it).
3. Splits `index.js` into sections at the comment block above a chosen first item. The section titles are mine; the line ranges are exact.
4. Marks a function **pure** when its own body uses no top-level `let`, no mutable `const`, no `await`, none of `fetch`, `console`, `Date`, `performance`, `crypto`, `setTimeout`, `setInterval`, `caches`, `WebAssembly`, `Math.random`, and every top-level function it calls is pure.
5. Scans the test files for names, to list the tests that name each area.

## Sections, in order

The ids S01 to S32 are labels used on this page. They are not in the code.

**S01. Imports and bundle buffers** (lines 1-120, 120 lines). All 104 import statements, plus the build-time imports (the PHP engine, the wasm module, the site and OPcache zips, the pack indexes, the build id) and one constant, `BUNDLE_BUFFERS`. Build.sh and prepare.sh write the build-time files.

- Functions and classes (0): none.
- Top-level variables (1): `BUNDLE_BUFFERS` 102.

**S02. Config constants, env capture, database handles, fault state** (lines 121-187, 67 lines). Constants for the PHP file layout and ini defaults, the `ENV` capture, the database handler that approach A registers through the exported `setDbHandler`, the object's own SQLite handles (`sqlDb`, `sqlStorage`), the log-shape table cache, and the fault-injection state (test only). Line 170 runs `setShapeTables(shapeTableNames)` at load.

- Functions and classes (4): `tablePrefix` 142-145, `setDbHandler` 146-148, `dbConnStats` 150-152, `shapeTableNames` 160-169.
- Top-level variables (22): `OPCACHE_DIR` 121, `OPCACHE_BLACKLIST` 123, `DOCROOT` 125, `INI_DEFAULTS` 131, `recycleRefusedLogged` 136, `ENV` 137, `dbHandler` 140, `sqlDb` 156, `shapeTables` 159, `sqlStorage` 172, `faultPending` 175, `faultReq` 176, `sqlFailAt` 177, `sqlFailMsg` 178, `WRITE_LOSS_EVENT` 179, `stallAtMs` 180, `stallAt` 181, `stallResumes` 182, `sqlFailCron` 183, `endFailOn` 184, `killMsg` 185, `faultHeld` 186.

**S03. Object cache (L1 Map, L2 KV) and its bridge op** (lines 188-338, 151 lines). The object cache across requests: an in-isolate Map with a byte cap (L1), a KV write-through behind it (L2), a per-request key log used to undo a request's writes, and `objectCacheOp`, the bridge op PHP calls.

- Functions and classes (16): `objectCacheClear` 196-199, `readFailed` 206, `ocReqBegin` 207, `ocReqForget` 208-221, `objectCacheDrop` 222-228, `ocGroupOf` 230, `ocCount` 231, `dbTableOf` 232, `countTable` 233, `diffCounts` 234, `ocL2Writer` 247-250, `ocL2On` 251, `ocTtlMs` 252, `ocKvKey` 253, `ocStore` 254-262, `objectCacheOp` 267-338.
- Top-level variables (10): `OBJECT_CACHE_BYTES` 192, `objectCache` 193, `objectCacheBytes` 194, `objectCacheCap` 195, `ocReq` 204, `OC_SEP` 229, `ocCtx` 243, `ocL2W` 246, `versionsGuard` 264, `ocvMissLogged` 266.

**S04. Runtime handles, spare memory, drop and release** (lines 339-422, 84 lines). The `stats` counter object, the booted-runtime handles (`bootPromise`, `lastBootedPhp`), and how a runtime is released or dropped, including the spare memory kept for the next boot (memory reuse, #598).

- Functions and classes (5): `runtimeLive` 344-346, `releaseRuntime` 353-378, `reuseActive` 392-399, `dropRuntime` 407-413, `dropRuntimeIdle` 418-422.
- Top-level variables (12): `stats` 341, `bootPromise` 342, `lastBootedPhp` 349, `bootGen` 384, `retirer` 385, `spare` 387, `MODULE_IMPORTS_MEMORY` 390, `reuseMismatchLogged` 391, `memOf` 400, `lastSpareOffer` 401, `droppedAtSerial` 405, `PENDING_OFFER_MS` 406.

**S05. WP-CLI run** (lines 423-437, 15 lines). One WP-CLI command on a fresh runtime (`runSiteWpCli`).

- Functions and classes (1): `runSiteWpCli` 426-437.
- Top-level variables (0): none.

**S06. Memory trace, ledger, heap snapshot** (lines 438-511, 74 lines). The admin memory trace, the isolate memory ledger, the heap reading, and the query-trace flag. Most of the state here is set per request by `handleInner` and `alarmRun`.

- Functions and classes (6): `memIdOf` 447-450, `heapOf` 466, `heapSnap` 472-482, `ledgerSnapshot` 494-503, `headroomLedger` 505-508, `ledgerLog` 509-511.
- Top-level variables (14): `lastMemTrace` 440, `lastR2Trace` 442, `MEM_ID_RE` 446, `ledger` 453, `sqlMeter` 454, `ledgerActive` 455, `cronMoreGate` 457, `qtrace` 459, `ledgerId` 460, `ledgerFailLogged` 461, `ledgerInfl0` 465, `heapReaders` 470, `heapOk` 471, `HEAP_PHP_PROBE` 484.

**S07. Isolate counters and site origin** (lines 512-551, 40 lines). Per-isolate counters (`ISOLATE_ID`, `runtimeSerial`, `runtimeDrops` and others), the boot origin, and `siteOrigin`.

- Functions and classes (1): `siteOrigin` 543-551.
- Top-level variables (12): `ISOLATE_ID` 515, `isolateStart` 518, `runtimeSerial` 519, `runtimeDrops` 523, `runtimeServed` 524, `runtimeBootAt` 525, `runtimeBootBytes` 526, `phpPending` 527, `lastSpikeEndAt` 532, `bootOrigin` 534, `ORIGIN_RE` 541, `siteOriginWarned` 542.

**S08. PHP lock, run epoch, abandon, withPhp** (lines 552-689, 138 lines). The one-run-at-a-time PHP lock, the run epoch that ends a stuck run, the shed bound, and `withPhp`, which brackets every PHP run.

- Functions and classes (10): `RunEnded` 574, `lockBoundsFromEnv` 579-583, `phpShedMs` 588-595, `phpShedResponse` 597-599, `withRunCall` 616-624, `callTag` 626-629, `runEndedResponse` 632-636, `holdEndedRunMail` 640-642, `abandonRun` 643-658, `withPhp` 659-689.
- Top-level variables (11): `LOCK_STALE_MS` 561, `LOCK_STALL_MS` 566, `phpLock` 568, `runEpoch` 573, `RUN_ENDED_REPLY` 575, `phpShedRefusedLogged` 584, `ovHeld` 586, `SPIKE_CRON_GRACE_MS` 601, `SEND_TIMEOUT_MS` 604, `runCallId` 612, `runLockWaitMs` 615.

**S09. Media upload staging** (lines 690-749, 60 lines). Body and upload size limits, media-upload detection, file sniffing, and staging of large uploads in R2.

- Functions and classes (4): `isMediaUpload` 698-703, `sniff` 706-719, `stageFile` 721-726, `stageUpload` 730-748.
- Top-level variables (3): `MAX_BODY_BYTES` 692, `MAX_UPLOAD_BYTES` 695, `STAGE_MIN_BYTES` 696.

**S10. Stats and failure log** (lines 750-770, 21 lines). The stats factory (`newStats`), the failure log (`noteFailure`) and its trim.

- Functions and classes (3): `newStats` 750-752, `noteFailure` 759-763, `trimStats` 766-769.
- Top-level variables (2): `resetFailTotal` 757, `failureSeq` 758.

**S11. Zip, lazy files, remote packs, boot packs** (lines 771-1280, 510 lines). Reading the site and OPcache zips, the lazy in-memory files (inflate on first read, with an arena and an eviction cap), the lazy-node zip mount, the remote packs, and the boot packs.

- Functions and classes (25): `zipEntries` 773-812, `arenaOn` 829, `getArena` 830-836, `tracing` 841, `remoteOn` 855, `remoteOpenHook` 858-878, `remoteCounters` 884-886, `remoteReadHook` 887-898, `fetchRemotePack` 899-904, `siteRefusal` 911-915, `remoteSiteFile` 916-923, `remoteSegFile` 926-943, `remoteFile` 944-953, `loadBootPacks` 956-991, `dropBootPack` 992-1002, `evictLazy` 1003-1009, `noteInflated` 1010-1021, `attachLazyContents` 1026-1153, `lazyFile` 1155-1158, `buildZipIndex` 1171-1198, `lazyEntryData` 1200-1208, `lazyEntrySize` 1209-1211, `lazyOpsFor` 1214-1268, `makeLazyDir` 1270-1273, `mountLazyZip` 1276-1279.
- Top-level variables (17): `LAZY_CACHE_BYTES` 825, `inflateArena` 828, `inflated` 837, `fileTrace` 840, `inflatedBytes` 842, `bootPackPaths` 844, `remotePacks` 847, `sitePacks` 850, `siteHooks` 851, `fetchBudget` 852, `siteState` 853, `remoteState` 854, `segFiles` 925, `l1State` 955, `lazyOpsCache` 1212, `isLazyOps` 1213, `lazyStats` 1269.

**S12. Email: bridge op, send, retry store, queue** (lines 1281-1613, 333 lines). Mail: the bridge op PHP calls, the send through the send_email binding, the durable retry store, the Cloudflare Queue producer and consumer, and the tick hand-off. A comment at lines 1281-1292 describes the bridge in general and sits above `emailOp`.

- Functions and classes (20): `emailOp` 1293-1319, `tickMailFor` 1331-1349, `sendEmail` 1356-1378, `sendTimed` 1381-1392, `mailStoreFor` 1402-1406, `mailRetryArm` 1407-1413, `mailRetryStore` 1414-1423, `emailDueToCron` 1429-1439, `mailRetryPut` 1440-1463, `mailRetryDrain` 1465-1478, `mailDeadForHealth` 1479-1492, `mailDeadCount` 1493-1499, `sendPending` 1507-1512, `domainOfAddress` 1515-1519, `sendListOutcome` 1522-1546, `sendList` 1548-1551, `enqueueEmails` 1557-1569, `deliverQueuedEmail` 1575-1590, `deadLetterEmail` 1594-1600, `consumeEmailQueue` 1605-1612.
- Top-level variables (7): `tickMail` 1323, `cronRunSink` 1325, `objStorage` 1398, `inCronLeg` 1399, `MAIL_RETRY_PATH` 1400, `MAIL_RETRY_HEADER` 1401, `EMAIL_DUE_SEND_MS` 1428.

**S13. Cloudflare service ops for PHP (AI alt, purge zone, PDF, Turnstile, analytics)** (lines 1614-1883, 270 lines). Bridge ops for Cloudflare bindings: AI alt text, zone purge, PDF invoices (Browser Rendering), Turnstile verify, and pageview analytics.

- Functions and classes (7): `captionLength` 1634-1636, `cleanAlt` 1640-1655, `aiAltOp` 1656-1705, `purgeZoneOp` 1707-1746, `browserRenderOp` 1754-1808, `turnstileOp` 1825-1854, `analyticsOp` 1863-1882.
- Top-level variables (2): `AI_ALT_DEFAULT_MODEL` 1633, `turnstileSlot` 1824.

**S14. Bridge dispatcher** (lines 1884-2060, 177 lines). `handleMessage`: parses one JSON message from PHP and routes it (outbound HTTP, transactions, SQL, R2, email, purge, the Cloudflare ops, traces, fault hooks).

- Functions and classes (1): `handleMessage` 1884-2059.
- Top-level variables (0): none.

**S15. Boot gate and boot hand-off** (lines 2061-2085, 25 lines). The boot gate (a boot that waits or is refused when retired memory is still held) and the hand-off that gives a superseded boot the current boot of its own origin.

- Functions and classes (2): `bootGate` 2069-2078, `handOff` 2081-2084.
- Top-level variables (3): `gateDecisions` 2067, `gateClock` 2068, `instantiating` 2085.

**S16. Runtime boot** (lines 2086-2563, 478 lines). `boot`, one 477-line function. In order: wait for reuse and the gate; load the wasm runtime; php.ini entries; mount the site zip, the OPcache zip, the boot packs and the remote packs; build `wp-runtime.php` (the salts and 38 `define(` calls from env); the remote self-check; build the request handler.

- Functions and classes (1): `boot` 2086-2562.
- Top-level variables (0): none.

**S17. Image job** (lines 2564-2579, 16 lines). `imageJob`: source from R2, transform with the Images binding, result to R2.

- Functions and classes (1): `imageJob` 2567-2579.
- Top-level variables (1): `reserveTableReady` 2564.

**S18. Request flags, storage keys, purge scheduling** (lines 2580-2637, 58 lines). Request flags that the Edge Cache mu-plugin and the mail path set (`purgeRequested`, `pendingEmails`, `emailDueRequest`, `lastOrigin`, `selfTickKicked`), the storage keys for purge and cron state, `disposeRpc`, and the purge scheduling helpers.

- Functions and classes (4): `disposeRpc` 2610-2616, `purgeCtx` 2621-2628, `schedulePurge` 2629-2632, `kickPurge` 2634-2636.
- Top-level variables (17): `purgeRequested` 2581, `pendingEmails` 2582, `emailDueRequest` 2583, `lastOrigin` 2584, `selfTickKicked` 2585, `PURGE_STATE_KEY` 2590, `PURGE_ONLY_KEY` 2592, `ORIGIN_KEY` 2593, `CRON_SKIP_KEY` 2594, `CRON_CLEAN_KEY` 2595, `CRON_LAST_KEY` 2597, `CRON_VERSION_PENDING_KEY` 2599, `CRON_VERSION_ABORT_KEY` 2600, `CRON_ALARM_BUILD_KEY` 2601, `CRON_BACKLOG_KEY` 2603, `CRON_BACKLOG_STREAK_KEY` 2605, `gatewayPurger` 2620.

**S19. Page cache response headers** (lines 2638-2671, 34 lines). `pageCacheHeaders`: sets the edge cache headers on a PHP answer.

- Functions and classes (1): `pageCacheHeaders` 2640-2670.
- Top-level variables (0): none.

**S20. R2 bridge ops, upload intent and sweep, base64** (lines 2672-2880, 209 lines). R2 bridge ops, the record and delete of keys a rolled-back request created, the upload intent mark and the media sweep, the name reservation release, and the base64 helpers.

- Functions and classes (10): `r2op` 2674-2685, `r2opInner` 2687-2778, `r2RecordIfNew` 2781-2788, `deleteFrameR2` 2791-2811, `uploadIntentMark` 2815-2819, `uploadSweepThrottled` 2825-2843, `runMediaSweep` 2844-2857, `releaseReservedKey` 2859-2866, `b64encode` 2868-2872, `b64decode` 2874-2879.
- Top-level variables (2): `uploadRun` 2814, `uploadSweepAt` 2824.

**S21. Invoice route, checkout container, D1 ping** (lines 2881-2980, 100 lines). The signed invoice download route, the checkout Container class `WooCheckout`, the checkout route tests, and the D1 ping spike.

- Functions and classes (7): `serveInvoice` 2885-2906, `WooCheckout` 2915-2932, `restRoute` 2945-2947, `isCheckout` 2948-2950, `checkoutContainer` 2953-2955, `d1ping` 2958-2961, `d1pingRun` 2962-2979.
- Top-level variables (2): `CHECKOUT_ROUTE` 2943, `ADD_TO_CART_ROUTE` 2944.

**S22. Outbound HTTP bridge and self-fetch** (lines 2981-3203, 223 lines). Outbound HTTP for PHP (`httpOp`), the self-fetch hops (same-host requests through a pool object, the cache, or a refusal), and the refusal checks.

- Functions and classes (9): `isSelfHost` 2999-3001, `selfFetchFromCache` 3008-3033, `selfFetchCacheOrRefuse` 3036-3041, `selfFetchOnPool` 3042-3066, `httpRefusal` 3067-3072, `httpHop` 3075-3081, `httpFirstHopRefusal` 3083-3091, `httpOp` 3098-3108, `httpOpRun` 3109-3202.
- Top-level variables (1): `HTTP_MAX_BYTES` 2998.

**S23. Undo log, transactions, db ping** (lines 3204-3293, 90 lines). The undo log and transactions (real SQL transactions with the database in the object, and the request frame), plus the `dbping` spike.

- Functions and classes (7): `dropOptionsGroup` 3210-3228, `undo` 3229-3234, `txnOp` 3235-3237, `txnRecover` 3238-3249, `txnEndStrict` 3252-3262, `txnEnd` 3266-3273, `dbping` 3278-3292.
- Top-level variables (2): `undoLog` 3208, `undoFailOn` 3209.

**S24. SQL bridge, dump, import, OPcache stats** (lines 3294-3516, 223 lines). The SQL bridge for the object's SQLite (`sqlStatement`, `sqlRun`), the dump and import for site moves, and the OPcache statistics helpers.

- Functions and classes (11): `sqlChanges` 3314-3319, `sqlParams` 3320-3322, `sqlRow` 3323-3334, `sqlStatement` 3335-3370, `sqlRun` 3372-3401, `quoteId` 3410-3412, `dumpSource` 3413-3431, `dumpTo` 3432-3461, `importInto` 3472-3493, `opcacheMark` 3496-3505, `opcacheStats` 3508-3515.
- Top-level variables (2): `DUMP_PAGE` 3409, `USER_OBJECTS` 3471.

**S25. PhpRuntime Durable Object class** (lines 3517-4335, 819 lines). The `PhpRuntime` Durable Object class and the header constants and overflow picker that only it uses. Methods: constructor (3548-3552), `requestPurge` (3563-3574), `sendDuePurge` (3577-3619), `alarm` (3621-3670), `alarmRun` (3672-3870), `cronIdle` (3874-3905), `fetch` (3907-4333). Instance fields: `this.mailNext`, `this.tickAt`.

- Functions and classes (2): `ovPickerFor` 3541-3544, `PhpRuntime` 3545-4334.
- Top-level variables (6): `SENT_HEADER` 3523, `ORIGIN_HEADER` 3529, `OVERFLOW_HEADER` 3533, `OVERFLOW_BUSY_OK_HEADER` 3536, `OVERFLOW_MAX_BODY` 3538, `ovPicker` 3540.

**S26. Object-side helpers (object name, dedupe prune, cron frame, cron run, probes)** (lines 4336-4624, 289 lines). Helpers for the object and the cron: which object serves a request, the dedupe-marker prune, `cronFrame`, `runCron` (the cron leg), the front Worker's Turnstile pre-verify, and the frame probe.

- Functions and classes (8): `phpObjectName` 4339-4344, `pruneDedupe` 4352-4362, `cronFrame` 4370-4395, `runCron` 4396-4572, `preverifyTurnstile` 4577-4590, `frameProbe` 4594-4596, `frameProbeRaw` 4599-4615, `toPhpObject` 4620-4624.
- Top-level variables (1): `OVERLOAD_RETRY_AFTER_S` 4349.

**S27. Worker to object call** (lines 4625-4796, 172 lines). `toPhpObjectCall`: the front Worker's call into the PHP object (start-by, call id, retry, deadline, error classes).

- Functions and classes (1): `toPhpObjectCall` 4625-4795.
- Top-level variables (0): none.

**S28. Site object (front Worker routing)** (lines 4797-5083, 287 lines). The `site` object: `fetch` (4830-4835) and `serve` (4836-5081), the front Worker's routing (spike endpoints, purge, SQL import, forward to the object, then `handle`). Starts with the `INSTALL` constant (4797).

- Functions and classes (0): none.
- Top-level variables (2): `INSTALL` 4797, `site` 4827.

**S29. Pages entrypoint** (lines 5084-5124, 41 lines). The `Pages` cached entrypoint class (`fetch`, `purge`).

- Functions and classes (1): `Pages` 5086-5123.
- Top-level variables (0): none.

**S30. Gateway default export** (lines 5125-5188, 64 lines). The default export: `fetch` (5128-5180), `queue` (5181-5183), `scheduled` (5184-5186).

- Functions and classes (0): none.
- Top-level variables (0): none.

**S31. Page version read** (lines 5189-5206, 18 lines). `versionedPagesRequest`: reads the page version and sets it on the Pages request URL (page cache key).

- Functions and classes (1): `versionedPagesRequest` 5195-5205.
- Top-level variables (1): `PCV_TIMEOUT_MS` 5194.

**S32. handle and handleInner (PHP request path)** (lines 5207-5945, 739 lines). `handle` (the one conversion of a refused boot into the known 503) and `handleInner` (734 lines): the PHP request path in the Worker and in the object.

- Functions and classes (2): `handle` 5209-5211, `handleInner` 5212-5945.
- Top-level variables (0): none.


## Module-level state

This is every top-level `let` and `var` (81), every top-level `const` that is changed in place (13), every `const` made by a factory call or `new` (7), and one array literal that nothing changes in place (`faultHeld`, 186). It also lists seven read-only `const` values that look like state but are not (`BUNDLE_BUFFERS`, `INI_DEFAULTS`, `OC_SEP`, `MODULE_IMPORTS_MEMORY`, `RUN_ENDED_REPLY`, `ISOLATE_ID`, `site`). The total is 109 rows (81 + 13 + 7 + 1 + 7). Plain string, number and regex constants are not listed.

How to read a row:

- **Written by** means the name is rebound (`=`, `+=`, `++`). **Mutated in place by** means a member write or a mutating call through the name (`.set`, `.add`, `.push`, and the others in Method).
- **Read by** lists each function or method that mentions the name and does not shadow it. A call on a factory object (`phpLock.progress()`, `ledger.register()`) counts as a read. The state inside such an object is not tracked.
- `PhpRuntime.fetch` is the method `fetch` of `PhpRuntime`. `default.fetch` is the `fetch` of the default export. `site.serve` is a property of the `site` object.
- A row with `Read by (0)` or only one entry is a name used in one function. It still counts as module state, because a second function can reach it.

**S01. Imports and bundle buffers**

- `BUNDLE_BUFFERS` (line 102; const, read-only). Written by: none. Read by (1): handleInner.

**S02. Config constants, env capture, database handles, fault state**

- `INI_DEFAULTS` (line 131; const, read-only). Written by: none. Read by (1): boot.
- `recycleRefusedLogged` (line 136; let). Written by: handleInner. Read by (1): handleInner.
- `ENV` (line 137; let). Written by: consumeEmailQueue, WooCheckout.outboundByHost handler (2933-2941), PhpRuntime.constructor, PhpRuntime.alarmRun, PhpRuntime.fetch, site.serve. Read by (40): ocL2Writer, ocL2On, ocTtlMs, objectCacheOp, reuseActive, withPhp, arenaOn, getArena, tracing, remoteOn, fetchRemotePack, loadBootPacks, emailOp, captionLength, aiAltOp, purgeZoneOp, browserRenderOp, turnstileOp, analyticsOp, handleMessage, bootGate, boot, imageJob, purgeCtx, schedulePurge, r2opInner, deleteFrameR2, releaseReservedKey, selfFetchFromCache, selfFetchOnPool, httpRefusal, httpHop, httpFirstHopRefusal, httpOpRun, dropOptionsGroup, undo, PhpRuntime.alarmRun, PhpRuntime.fetch, runCron, handleInner.
- `dbHandler` (line 140; let). Written by: setDbHandler. Read by (16): dbConnStats, withPhp, handleMessage, boot, uploadSweepThrottled, runMediaSweep, d1ping, d1pingRun, selfFetchFromCache, PhpRuntime.cronIdle, PhpRuntime.fetch, site.serve, Pages.fetch, default.fetch, versionedPagesRequest, handleInner.
- `sqlDb` (line 156; let). Written by: PhpRuntime.alarmRun, PhpRuntime.fetch. Read by (10): shapeTableNames, abandonRun, handleMessage, r2opInner, r2RecordIfNew, deleteFrameR2, releaseReservedKey, httpOpRun, dumpSource, handleInner.
- `shapeTables` (line 159; let). Written by: shapeTableNames. Read by (1): shapeTableNames.
- `sqlStorage` (line 172; let). Written by: PhpRuntime.alarmRun, PhpRuntime.fetch. Read by (4): abandonRun, handleMessage, sqlStatement, handleInner.
- `faultPending` (line 175; let). Written by: sqlStatement, PhpRuntime.fetch. Read by (2): sqlStatement, PhpRuntime.fetch.
- `faultReq` (line 176; let). Written by: PhpRuntime.fetch. Read by (1): sqlStatement.
- `sqlFailAt` (line 177; let). Written by: handleMessage, sqlStatement, PhpRuntime.fetch. Read by (3): handleMessage, sqlStatement, PhpRuntime.fetch.
- `sqlFailMsg` (line 178; let). Written by: PhpRuntime.fetch. Read by (2): handleMessage, sqlStatement.
- `stallAtMs` (line 180; let). Written by: PhpRuntime.fetch. Read by (1): handleMessage.
- `stallAt` (line 181; let). Written by: handleMessage, PhpRuntime.fetch. Read by (1): handleMessage.
- `stallResumes` (line 182; const, mutated in place). Written by: none. Mutated in place by: handleMessage, PhpRuntime.fetch. Read by (1): PhpRuntime.fetch.
- `sqlFailCron` (line 183; let). Written by: PhpRuntime.fetch. Read by (1): PhpRuntime.fetch.
- `endFailOn` (line 184; let). Written by: PhpRuntime.fetch. Read by (2): txnEndStrict, txnEnd.
- `killMsg` (line 185; let). Written by: PhpRuntime.fetch. Read by (1): PhpRuntime.fetch.
- `faultHeld` (line 186; const literal, no change in place seen). Written by: none. Read by (1): sqlStatement.

**S03. Object cache (L1 Map, L2 KV) and its bridge op**

- `objectCache` (line 193; const, mutated in place). Written by: none. Mutated in place by: objectCacheClear, objectCacheDrop, ocStore, objectCacheOp. Read by (5): objectCacheDrop, ocStore, objectCacheOp, dropOptionsGroup, handleInner.
- `objectCacheBytes` (line 194; let). Written by: objectCacheClear, objectCacheDrop, ocStore. Read by (5): objectCacheDrop, ocStore, objectCacheOp, ledgerSnapshot, handleInner.
- `objectCacheCap` (line 195; let). Written by: ocReqBegin, objectCacheOp. Read by (2): ocStore, objectCacheOp.
- `ocReq` (line 204; let). Written by: ocReqBegin. Read by (2): ocReqForget, objectCacheOp.
- `OC_SEP` (line 229; const, read-only). Written by: none. Read by (1): ocGroupOf.
- `ocCtx` (line 243; let). Written by: handleInner. Read by (6): ocReqForget, objectCacheOp, selfFetchFromCache, selfFetchOnPool, httpHop, httpOp.
- `ocL2W` (line 246; let). Written by: ocL2Writer. Read by (2): ocL2Writer, handleInner.
- `versionsGuard` (line 264; const made by a factory call or `new` (inner state not tracked)). Written by: none. Read by (3): handleMessage, site.serve, handleInner.
- `ocvMissLogged` (line 266; let). Written by: objectCacheOp. Read by (1): objectCacheOp.

**S04. Runtime handles, spare memory, drop and release**

- `stats` (line 341; const, mutated in place). Written by: none. Mutated in place by: ocCount, countTable, objectCacheOp, noteInflated, attachLazyContents, emailOp, sendEmail, sendTimed, enqueueEmails, deliverQueuedEmail, deadLetterEmail, aiAltOp, purgeZoneOp, browserRenderOp, turnstileOp, analyticsOp, handleMessage, r2op, httpOpRun, sqlStatement, sqlRun. Read by (26): ocCount, countTable, ledgerSnapshot, noteFailure, trimStats, remoteCounters, emailOp, sendEmail, sendTimed, enqueueEmails, deliverQueuedEmail, deadLetterEmail, aiAltOp, purgeZoneOp, browserRenderOp, turnstileOp, analyticsOp, handleMessage, boot, r2op, undo, sqlStatement, opcacheMark, PhpRuntime.alarmRun, cronFrame, handleInner.
- `bootPromise` (line 342; let). Written by: dropRuntime, handOff, PhpRuntime.alarmRun, handleInner. Read by (7): runtimeLive, ledgerSnapshot, abandonRun, withPhp, handOff, PhpRuntime.alarmRun, handleInner.
- `lastBootedPhp` (line 349; let). Written by: releaseRuntime, boot. Read by (6): releaseRuntime, dropRuntime, dropRuntimeIdle, heapSnap, ledgerSnapshot, handleMessage.
- `bootGen` (line 384; let). Written by: dropRuntime. Read by (2): dropRuntime, boot.
- `retirer` (line 385; const made by a factory call or `new` (inner state not tracked)). Written by: none. Read by (4): dropRuntime, dropRuntimeIdle, withPhp, boot.
- `spare` (line 387; const made by a factory call or `new` (inner state not tracked)). Written by: none. Read by (4): releaseRuntime, ledgerSnapshot, bootGate, boot.
- `MODULE_IMPORTS_MEMORY` (line 390; const, read-only). Written by: none. Read by (1): reuseActive.
- `reuseMismatchLogged` (line 391; let). Written by: reuseActive. Read by (1): reuseActive.
- `memOf` (line 400; const, mutated in place). Written by: none. Mutated in place by: boot. Read by (1): releaseRuntime.
- `lastSpareOffer` (line 401; let). Written by: releaseRuntime. Read by (1): ledgerSnapshot.
- `droppedAtSerial` (line 405; const, mutated in place). Written by: none. Mutated in place by: dropRuntime, boot. Read by (3): releaseRuntime, dropRuntime, boot.

**S06. Memory trace, ledger, heap snapshot**

- `lastMemTrace` (line 440; let). Written by: handleMessage, handleInner. Read by (1): handleInner.
- `lastR2Trace` (line 442; let). Written by: handleMessage, handleInner. Read by (1): handleInner.
- `ledger` (line 453; const made by a factory call or `new` (inner state not tracked)). Written by: none. Read by (3): ledgerSnapshot, bootGate, boot.
- `sqlMeter` (line 454; const, mutated in place). Written by: none. Mutated in place by: handleMessage. Read by (3): ledgerSnapshot, PhpRuntime.alarmRun, handleInner.
- `ledgerActive` (line 455; let). Written by: PhpRuntime.alarmRun, handleInner. Read by (3): handleMessage, PhpRuntime.alarmRun, handleInner.
- `cronMoreGate` (line 457; let). Written by: abandonRun, runCron. Read by (1): handleMessage.
- `qtrace` (line 459; let). Written by: handleInner. Mutated in place by: handleMessage. Read by (2): handleMessage, handleInner.
- `ledgerId` (line 460; let). Written by: PhpRuntime.alarmRun, handleInner. Read by (1): ledgerLog.
- `ledgerFailLogged` (line 461; let). Written by: handleMessage, PhpRuntime.alarmRun, handleInner. Read by (1): handleMessage.
- `ledgerInfl0` (line 465; let). Written by: PhpRuntime.alarmRun, handleInner. Read by (1): ledgerSnapshot.
- `heapReaders` (line 470; const, mutated in place). Written by: none. Mutated in place by: heapSnap. Read by (1): heapSnap.
- `heapOk` (line 471; let). Written by: PhpRuntime.alarmRun, handleInner. Read by (2): ledgerSnapshot, handleMessage.

**S07. Isolate counters and site origin**

- `ISOLATE_ID` (line 515; const, read-only). Written by: none. Read by (16): objectCacheOp, ledgerSnapshot, phpLock, abandonRun, withPhp, handleMessage, selfFetchFromCache, selfFetchCacheOrRefuse, selfFetchOnPool, httpOpRun, PhpRuntime.fetch, toPhpObjectCall, site.serve, Pages.fetch, default.fetch, handleInner.
- `isolateStart` (line 518; let). Written by: handleInner. Read by (1): handleInner.
- `runtimeSerial` (line 519; let). Written by: boot. Read by (5): releaseRuntime, dropRuntime, ledgerSnapshot, boot, handleInner.
- `runtimeDrops` (line 523; let). Written by: abandonRun, withPhp, handleInner. Read by (3): abandonRun, withPhp, handleInner.
- `runtimeServed` (line 524; let). Written by: boot, handleInner. Read by (1): handleInner.
- `runtimeBootAt` (line 525; let). Written by: boot. Read by (1): handleInner.
- `runtimeBootBytes` (line 526; let). Written by: boot. Read by (1): handleInner.
- `phpPending` (line 527; let). Written by: PhpRuntime.fetch. Read by (3): PhpRuntime.alarm, PhpRuntime.alarmRun, PhpRuntime.fetch.
- `lastSpikeEndAt` (line 532; let). Written by: PhpRuntime.fetch. Read by (1): PhpRuntime.alarmRun.
- `bootOrigin` (line 534; let). Written by: boot. Read by (3): handOff, isSelfHost, handleInner.
- `siteOriginWarned` (line 542; let). Written by: siteOrigin. Read by (1): siteOrigin.

**S08. PHP lock, run epoch, abandon, withPhp**

- `phpLock` (line 568; const made by a factory call or `new` (inner state not tracked)). Written by: none. Read by (5): abandonRun, withPhp, handleMessage, PhpRuntime.fetch, site.serve.
- `runEpoch` (line 573; let). Written by: abandonRun. Read by (6): abandonRun, handleMessage, boot, PhpRuntime.fetch, cronFrame, handleInner.
- `RUN_ENDED_REPLY` (line 575; const, read-only). Written by: none. Read by (2): handleMessage, boot.
- `phpShedRefusedLogged` (line 584; let). Written by: phpShedMs. Read by (1): phpShedMs.
- `ovHeld` (line 586; let). Written by: selfFetchOnPool, site.serve. Read by (3): selfFetchOnPool, httpHop, site.serve.
- `runCallId` (line 612; let). Written by: withRunCall. Read by (8): withRunCall, callTag, handleMessage, uploadIntentMark, selfFetchFromCache, selfFetchCacheOrRefuse, selfFetchOnPool, httpOpRun.
- `runLockWaitMs` (line 615; let). Written by: withRunCall. Read by (1): handleInner.

**S10. Stats and failure log**

- `resetFailTotal` (line 757; let). Written by: noteFailure. Read by (2): noteFailure, tickMailFor.
- `failureSeq` (line 758; let). Written by: noteFailure. Read by (3): noteFailure, cronFrame, handleInner.

**S11. Zip, lazy files, remote packs, boot packs**

- `LAZY_CACHE_BYTES` (line 825; let). Written by: boot. Read by (2): getArena, noteInflated.
- `inflateArena` (line 828; let). Written by: getArena. Read by (5): ledgerSnapshot, getArena, evictLazy, PhpRuntime.alarmRun, handleInner.
- `inflated` (line 837; const, mutated in place). Written by: none. Mutated in place by: evictLazy, noteInflated. Read by (2): evictLazy, noteInflated.
- `fileTrace` (line 840; const made by a factory call or `new` (inner state not tracked)). Written by: none. Read by (2): attachLazyContents, handleInner.
- `inflatedBytes` (line 842; let). Written by: evictLazy, noteInflated. Read by (2): ledgerSnapshot, noteInflated.
- `bootPackPaths` (line 844; let). Written by: dropBootPack, boot. Mutated in place by: boot. Read by (1): dropBootPack.
- `remotePacks` (line 847; let). Written by: boot. Read by (6): remoteOpenHook, remoteReadHook, remoteSegFile, remoteFile, runCron, handleInner.
- `sitePacks` (line 850; let). Written by: boot. Read by (4): remoteSiteFile, boot, runCron, handleInner.
- `siteHooks` (line 851; let). Written by: boot. Read by (3): remoteOpenHook, remoteReadHook, remoteSiteFile.
- `fetchBudget` (line 852; let). Written by: boot. Read by (3): boot, runCron, handleInner.
- `siteState` (line 853; let). Written by: boot. Read by (2): boot, handleInner.
- `remoteState` (line 854; let). Written by: boot. Read by (1): handleInner.
- `segFiles` (line 925; const, mutated in place). Written by: none. Mutated in place by: remoteSegFile, boot. Read by (3): remoteOpenHook, evictLazy, handleInner.
- `l1State` (line 955; let). Written by: loadBootPacks, boot. Read by (1): handleInner.
- `lazyOpsCache` (line 1212; const, mutated in place). Written by: none. Mutated in place by: lazyOpsFor. Read by (1): lazyOpsFor.
- `isLazyOps` (line 1213; const, mutated in place). Written by: none. Mutated in place by: lazyOpsFor. Read by (1): makeLazyDir.
- `lazyStats` (line 1269; const, mutated in place). Written by: none. Mutated in place by: lazyOpsFor. Read by (0): none.

**S12. Email: bridge op, send, retry store, queue**

- `tickMail` (line 1323; let). Written by: abandonRun, runCron. Mutated in place by: emailOp. Read by (1): emailOp.
- `cronRunSink` (line 1325; let). Written by: PhpRuntime.alarmRun. Read by (1): handleMessage.
- `objStorage` (line 1398; let). Written by: PhpRuntime.alarm, PhpRuntime.fetch. Read by (2): mailStoreFor, mailDeadForHealth.
- `inCronLeg` (line 1399; let). Written by: PhpRuntime.alarm. Read by (1): mailStoreFor.

**S13. Cloudflare service ops for PHP (AI alt, purge zone, PDF, Turnstile, analytics)**

- `turnstileSlot` (line 1824; const, mutated in place). Written by: none. Mutated in place by: PhpRuntime.fetch. Read by (1): turnstileOp.

**S15. Boot gate and boot hand-off**

- `gateDecisions` (line 2067; let). Written by: bootGate. Read by (1): bootGate.
- `gateClock` (line 2068; const made by a factory call or `new` (inner state not tracked)). Written by: none. Read by (1): bootGate.
- `instantiating` (line 2085; let). Written by: boot. Read by (1): boot.

**S17. Image job**

- `reserveTableReady` (line 2564; let). Written by: r2opInner. Read by (1): r2opInner.

**S18. Request flags, storage keys, purge scheduling**

- `purgeRequested` (line 2581; let). Written by: handleMessage, handleInner. Read by (1): handleInner.
- `pendingEmails` (line 2582; let). Written by: holdEndedRunMail, sendPending, PhpRuntime.fetch, handleInner. Mutated in place by: emailOp. Read by (5): holdEndedRunMail, sendPending, PhpRuntime.alarmRun, PhpRuntime.fetch, handleInner.
- `emailDueRequest` (line 2583; let). Written by: handleMessage, handleInner. Read by (1): handleInner.
- `lastOrigin` (line 2584; let). Written by: PhpRuntime.fetch. Read by (1): PhpRuntime.alarmRun.
- `selfTickKicked` (line 2585; let). Written by: default.fetch. Read by (1): default.fetch.
- `gatewayPurger` (line 2620; let). Written by: schedulePurge. Read by (2): schedulePurge, kickPurge.

**S20. R2 bridge ops, upload intent and sweep, base64**

- `uploadRun` (line 2814; let). Written by: handleInner. Mutated in place by: uploadIntentMark. Read by (2): uploadIntentMark, handleInner.
- `uploadSweepAt` (line 2824; let). Written by: uploadSweepThrottled. Read by (1): uploadSweepThrottled.

**S23. Undo log, transactions, db ping**

- `undoLog` (line 3208; let). Written by: undo. Read by (10): objectCacheOp, abandonRun, r2opInner, r2RecordIfNew, deleteFrameR2, httpOpRun, undo, sqlStatement, sqlRun, handleInner.
- `undoFailOn` (line 3209; let). Written by: PhpRuntime.fetch. Read by (1): undo.

**S25. PhpRuntime Durable Object class**

- `ovPicker` (line 3540; let). Written by: ovPickerFor. Read by (1): ovPickerFor.

**S28. Site object (front Worker routing)**

- `site` (line 4827; const, read-only). Written by: none. Read by (2): Pages.fetch, default.fetch.


## Pure functions

A pure function is a candidate for an early move. I sorted the 164 function declarations by what their own body touches. Calls into imported helper modules were not checked (see Limits).

**Tier A, 25 functions: values in, values out.** No module state, no env, no I/O.
`tablePrefix` 142-145, `readFailed` 206, `ocGroupOf` 230 (reads `OC_SEP`, a constant made at load), `dbTableOf` 232, `diffCounts` 234, `ocKvKey` 253, `lockBoundsFromEnv` 579-583, `phpShedResponse` 597-599 (calls the import `shedAnswer`), `isMediaUpload` 698-703, `sniff` 706-719, `newStats` 750-752, `zipEntries` 773-812 and `lazyEntryData` 1200-1208 (both call `inflateSync` from `fflate`), `siteRefusal` 911-915, `buildZipIndex` 1171-1198, `lazyEntrySize` 1209-1211, `domainOfAddress` 1515-1519, `cleanAlt` 1640-1655, `b64encode` 2868-2872, `b64decode` 2874-2879, `restRoute` 2945-2947, `isCheckout` 2948-2950 (reads the constant `CHECKOUT_ROUTE`), `sqlParams` 3320-3322, `sqlRow` 3323-3334 (edits its argument row in place and returns a flag), `quoteId` 3410-3412.

**Tier B, 4 functions: no module state, but they act on an argument.** `disposeRpc` 2610-2616 (calls the dispose method of the RPC result it is given), `pageCacheHeaders` 2640-2670 (sets headers on the `out` object), `sqlChanges` 3314-3319 (runs a callback on the db handle it is given), `importInto` 3472-3493 (db and storage handles, one transaction).

**Tier C, 6 functions: pure once `env` is a parameter.** They read only `ENV`: `ocL2On` 251, `ocTtlMs` 252, `arenaOn` 829, `captionLength` 1634-1636, `httpRefusal` 3067-3072, `purgeCtx` 2621-2628 (also takes a `ctx`).

**Tier D, 4 functions: pure once `stats` is a parameter.** They read or add to `stats` only: `ocCount` 231, `countTable` 233, `trimStats` 766-769, `remoteCounters` 884-886.

**Tier E, 2 functions: pure except one log line or one random draw.** `runEndedResponse` 632-636 (one `console.log`) and `phpObjectName` 4339-4344 (one `Math.random`).

The other 123 functions touch other module state, use `fetch`, `console`, `Date`, `crypto` or `setTimeout`, or are `async`. No async function is called pure here, even when its only work is a call on an argument.

## Imports

`index.js` has 104 import statements and 360 imported names (lines 2-119). The table gives the line, the source, how many names it brings in, and the sections that use at least one of them. A section list comes from the analysis of function and variable bodies. The two classes that extend an import (`PhpRuntime extends DurableObject`, S25; `Pages extends WorkerEntrypoint`, S29; `WooCheckout extends Container`, S21) were added by hand, because the class heritage is not part of a method body.

| Line | Source | Names | Used in sections |
| --- | --- | --- | --- |
| 2 | `./sql-import.js` | 1 | S25, S28 |
| 3 | `./r2-owned-prefix.mjs` | 2 | S20 |
| 4 | `./sqlimport-route.mjs` | 2 | S25, S28 |
| 5 | `./r2-reserve.mjs` | 5 | S20 |
| 6 | `./mail-from.mjs` | 5 | S12 |
| 7 | `./slash-path.mjs` | 1 | S30 |
| 8 | `./email-queue.mjs` | 5 | S12; unused: emailBackoffDelay |
| 9 | `./promise-bound.mjs` | 2 | S12, S25, S32 |
| 10 | `./http-allow.mjs` | 2 | S22 |
| 11 | `./php-auth.mjs` | 1 | S16 |
| 12 | `./install-title.mjs` | 2 | S32 |
| 13 | `./admin-password.mjs` | 2 | S32 |
| 14 | `./php-self.mjs` | 1 | S16 |
| 15 | `./http-nonblocking.mjs` | 2 | S22 |
| 16 | `./purge-zone.mjs` | 4 | S13, S16 |
| 17 | `./cron-idle.mjs` | 4 | S25 |
| 18 | `./alarm-arm.mjs` | 14 | S12, S25, S32 |
| 19 | `./object-error.mjs` | 5 | S27 |
| 20 | `./retry-body.mjs` | 2 | S27 |
| 21 | `./purge-after-php.mjs` | 1 | S32 |
| 22 | `./object-deadline.mjs` | 4 | S27 |
| 23 | `./start-by.mjs` | 14 | S08, S25, S26, S27, S28, S30 |
| 24 | `./import-hold.mjs` | 3 | S25 |
| 25 | `./move-hold.mjs` | 2 | S25 |
| 26 | `./db-snapshot.mjs` | 4 | S25, S28 |
| 27 | `./cron-bound.mjs` | 9 | S25, S26 |
| 28 | `./cron-health.mjs` | 7 | S14, S25 |
| 29 | `./a-cron.mjs` | 18 | S12, S25, S26, S28, S30, S32 |
| 30 | `./upload-intent.mjs` | 4 | S20, S32 |
| 31 | `./cron-error.mjs` | 1 | S25 |
| 32 | `./pdf-invoice.mjs` | 8 | S13, S16, S21 |
| 33 | `./turnstile.mjs` | 15 | S13, S16, S25, S26, S27, S28 |
| 34 | `./analytics.mjs` | 2 | S13, S16 |
| 35 | `./cf-bridge.mjs` | 3 | S14, S16 |
| 36 | `./site-lock.mjs` | 2 | S12, S16 |
| 37 | `./php-source-guard.mjs` | 2 | S16, S32 |
| 38 | `./mysql-export.mjs` | 1 | S25 |
| 39 | `./perf-headers.mjs` | 6 | S06, S25, S27, S28, S29, S30, S32 |
| 40 | `./page-versions.mjs` | 1 | S22, S28, S29, S30, S31 |
| 41 | `./opcache-size.mjs` | 1 | S16 |
| 42 | `./qtrace.mjs` | 1 | S32 |
| 43 | `./async-email-wiring.mjs` | 1 | S16 |
| 44 | `./dns-public.mjs` | 1 | S14 |
| 45 | `./woo-hpos-cache.mjs` | 1 | S16 |
| 46 | `./write-loss.mjs` | 17 | S02, S08, S10, S14, S25, S26, S27, S32 |
| 47 | `./object-error.mjs` | 1 | S14 |
| 48 | `./mail-gate.mjs` | 3 | S08, S25, S32 |
| 49 | `./oc-l2-writer.mjs` | 1 | S03 |
| 50 | `./mem-ledger.mjs` | 6 | S06, S16, S32 |
| 51 | `./heap-reading.mjs` | 2 | S06 |
| 52 | `./recycle-line.mjs` | 2 | S25, S26, S32 |
| 53 | `./object-cache-cap.mjs` | 2 | S03 |
| 54 | `./vendor/engine.mjs` | 2 | S25, S26, S32 |
| 55 | `./email-handoff.mjs` | 2 | S12, S26 |
| 56 | `./email-retry.mjs` | 7 | S12, S25 |
| 57 | `./file-trace.mjs` | 2 | S11, S32 |
| 58 | `./runtime-guards.mjs` | 2 | S14, S16 |
| 59 | `./vendor/php_8_3.wasm` | 1 | S04, S16 |
| 60 | `./vendor/php_8_3.js` | 1 | S16 |
| 61 | `@php-wasm/universal` | 5 | S04, S06, S14, S16, S24, S26, S32 |
| 62 | `fflate` | 1 | S11 |
| 63 | `./inflate-arena.mjs` | 1 | S11 |
| 64 | `./headroom.mjs` | 1 | S25 |
| 65 | `./fault-inject.mjs` | 14 | S12, S23, S24, S25 |
| 66 | `./activate-report.mjs` | 1 | S32 |
| 67 | `./versions-guard.mjs` | 1 | S03 |
| 68 | `./undo-log.mjs` | 1 | S23 |
| 69 | `./runtime-drop.mjs` | 1 | S04 |
| 70 | `./boot-gate.mjs` | 6 | S15, S16, S32; unused: bootRefusedResponse |
| 71 | `./memory-reuse.mjs` | 6 | S04, S16, S25 |
| 72 | `./php-lock.mjs` | 4 | S08, S14, S25, S28 |
| 73 | `./db-lifecycle.mjs` | 1 | S08 |
| 74 | `./oc-l1.mjs` | 2 | S03 |
| 75 | `./perf-line.mjs` | 3 | S32 |
| 76 | `./upload-scope.mjs` | 1 | S28 |
| 77 | `./operator-headers.mjs` | 1 | S32 |
| 78 | `./token-equal.mjs` | 1 | S25, S27, S28, S32 |
| 79 | `./template-boot.mjs` | 3 | S25, S28 |
| 80 | `./cache-versions.mjs` | 1 | S28 |
| 81 | `./overflow.mjs` | 10 | S22, S25, S28 |
| 82 | `./self-fetch.mjs` | 12 | S22, S25, S29, S30 |
| 83 | `./probe-trace.mjs` | 1 | S29, S30, S32 |
| 84 | `./php-run-trace.mjs` | 2 | S08 |
| 85 | `./page-copy.mjs` | 3 | S19, S22, S28, S30 |
| 86 | `./request-body.mjs` | 1 | S32 |
| 87 | `./page-stamp.mjs` | 1 | S29 |
| 88 | `./page-cache-ttl.mjs` | 4 | S19 |
| 89 | `./purge-state.mjs` | 5 | S25, S29 |
| 90 | `./a-purge.mjs` | 3 | S18 |
| 91 | `./purge-budget-client.mjs` | 2 | S25 |
| 92 | `@cloudflare/containers` | 3 | S21, S28 |
| 93 | `cloudflare:workers` | 2 | S25, S29 |
| 94 | `./build/site.zip` | 1 | S01, S16 |
| 95 | `./boot-phases.mjs` | 1 | S32 |
| 96 | `./memfs-held.mjs` | 2 | S32 |
| 97 | `./placement-probe.mjs` | 5 | S25, S28, S29, S30 |
| 98 | `./opcache-compiled.mjs` | 1 | S24 |
| 100 | `./build/opcache.zip` | 1 | S01, S16 |
| 106 | `./build/opcache-boot-index.js` | 1 | S11, S16 |
| 110 | `./build/opcache-remote-index.js` | 1 | S11, S16, S32 |
| 114 | `./build/site-remote-index.js` | 1 | S11, S16, S32 |
| 115 | `./remote-segments.mjs` | 5 | S11, S16 |
| 116 | `./remote-packs.mjs` | 11 | S16 |
| 119 | `./build/build-id.js` | 1 | S25, S28, S30 |

Notes on the table:

- Nine imports are build output: line 54 (`vendor/engine.mjs`, "written by prepare.sh" in the comment), lines 59-60 (`vendor/php_8_3.wasm` and `.js`), line 94 (`build/site.zip`), line 100 (`build/opcache.zip`), lines 106, 110 and 114 (the three pack indexes) and line 119 (`build/build-id.js`). The comments in the file say `build.sh` writes the `build/` files. A new module never imports a build output. It receives the value as a parameter.
- Two imports bring in names that nothing uses: `emailBackoffDelay` from `./email-queue.mjs` (line 8) and `bootRefusedResponse` from `./boot-gate.mjs` (line 70). Dropping them is a behaviour-free cleanup. It belongs in M8 and M16 below, not in a move.
- `@php-wasm/universal`, `./vendor/php_8_3.js` and `./vendor/php_8_3.wasm` can only be used where the PHP runtime lives (S04, S06, S14, S16, S24, S26, S32). No pure helper may import them.
- The helper modules next to `index.js` already follow the target shape: a focused `.mjs`, a `createX(options)` factory for state, and a unit test. `php-lock.mjs`, `undo-log.mjs`, `mem-ledger.mjs` and `memory-reuse.mjs` each have a test file of the same name (`tests/php-lock.test.mjs` and so on). They are the examples to copy for the stateful moves.

## Proposed extraction order

One module (or one small family of modules) per pull request. The order is chosen so that a module's own callees have already moved or are passed in. Pure helpers come first. The big functions come last, because they touch every other area.

**Rules for every move PR**

1. Move function bodies verbatim. The only edit allowed inside a body is turning a free variable (`ENV`, `stats`, a state name) into a parameter or a field of a passed-in object. Check it with `git diff --color-moved`: the moved lines must show as moved, and the other changes must be only the parameter edits.
2. A new module has no top-level `let`. State is made once in `index.js`, at load, by a `createX()` factory or a plain holder object, and passed in. State is never hidden inside a second module.
3. Repoint every source-text test that names moved code. Make a deliberate change in the new file and watch each repointed guard fail, then undo it.
4. Add a node unit test for each moved function that can run under node. Name the new test in `ci.yml` (see fact 8 in "What makes the split hard").
5. Before you push, run the tests the PR touches, `tests/ci/engine-tests-wired-test.sh`, the dash gate (`git grep -nIP '\x{2014}|\x{2013}'`), `python3 -I tests/ci/doc_links.py .`, and the secret scan from the "Secret scan" step of `ci.yml`.
6. Where the moved code calls a Cloudflare binding, run it once on a throwaway site. A stub proves the decision path only.
7. Check the open PR list before you start: a move conflicts with any open PR that edits the moved lines. `index.js` gained about 450 lines in two weeks.
8. `index.js` keeps every export (see the facts above). Do not rename or move a Durable Object class.

**Order**

**M1. Pure helpers (seven small modules, one PR).**

- Moves: New modules: `bridge-codec.mjs` (`b64encode` 2868, `b64decode` 2874, `sqlParams` 3320, `sqlRow` 3323, `quoteId` 3410); `media-sniff.mjs` (`isMediaUpload` 698, `sniff` 706); `alt-text.mjs` (`cleanAlt` 1640); `zip-index.mjs` (`zipEntries` 773, `buildZipIndex` 1171, `lazyEntryData` 1200, `lazyEntrySize` 1209); `stats-shape.mjs` (`newStats` 750, `diffCounts` 234, `dbTableOf` 232, `readFailed` 206); `wp-env.mjs` (`tablePrefix` 142, `lockBoundsFromEnv` 579); `rpc-dispose.mjs` (`disposeRpc` 2610). That is 19 functions.
- State passed in: None. Each takes values in and returns values out. `sqlRow` edits the row it is given; keep that. `newStats` keeps its exact keys, because many functions read them. The `stats` instance (line 341) stays in `index.js`.
- Existing tests: 11 test files under `spikes/b2-wordpress/tests` that read `index.js` name something in this area: db-lifecycle, inflate-arena, oc-isolated, opcache-remote, overflow, r2-owned-prefix, r2-reserve, rpc-dispose, runcron-lock, versions-guard, write-loss. (A name match, not proof of a dependency.)
- Risk: Low. `rpc-dispose.test.mjs` today cuts `disposeRpc` out of the source text of `index.js` and runs it. After the move it can import the module, which is a stronger test.

**M2. Page cache headers.**

- Moves: New module `page-cache-headers.mjs`: `pageCacheHeaders` (2640-2670). One caller, `handleInner`.
- State passed in: None. It takes `(req, url, r, out, env, failed)` and edits the `out` Headers. Its imports are already small modules (`page-copy.mjs`, `page-cache-ttl.mjs`).
- Existing tests: 3 test files under `spikes/b2-wordpress/tests` that read `index.js` name something in this area: page-cache-ttl, page-copy, write-loss. (A name match, not proof of a dependency.)
- Risk: Low. The helpers it calls have their own unit tests. Add a test that feeds it a cacheable and a not-cacheable answer.

**M3. Cloudflare service ops.**

- Moves: New module `cf-ops.mjs`: `aiAltOp` 1656, `captionLength` 1634, `purgeZoneOp` 1707, `browserRenderOp` 1754, `turnstileOp` 1825, `analyticsOp` 1863, `imageJob` 2567, and the constant `AI_ALT_DEFAULT_MODEL` 1633. Needs M1 (`b64encode`).
- State passed in: `env` replaces the `ENV` read (a parameter). The `stats` object is passed in, because these functions add to its counters. `turnstileSlot` (1824) is made in `index.js` and passed in, because `PhpRuntime.fetch` also changes it.
- Existing tests: 2 test files under `spikes/b2-wordpress/tests` that read `index.js` name something in this area: r2-owned-prefix, turnstile. (A name match, not proof of a dependency.)
- Risk: Low to medium. A Worker binding cannot run under node. After the move, run each op once on a throwaway site (alt text, zone purge, PDF invoice, Turnstile verify, analytics, image job). `tests/conformance/browser-run.test.mjs` names `index.js` as well.

**M4. Dump and import (site move).**

- Moves: New module `dump-import.mjs`: `dumpSource` 3413, `dumpTo` 3432, `importInto` 3472, `sqlChanges` 3314, and the constants `DUMP_PAGE` 3409 and `USER_OBJECTS` 3471.
- State passed in: `dumpSource` reads `sqlDb`: pass the db handle as an argument. `importInto` and `sqlChanges` already take their handles as arguments.
- Existing tests: 2 test files under `spikes/b2-wordpress/tests` that read `index.js` name something in this area: import-hold, r2-reserve. (A name match, not proof of a dependency.)
- Risk: Low to medium. This is the path a site takes in and out of a Durable Object. After the move, run a dump and import round trip on a throwaway site.

**M5. OPcache statistics.**

- Moves: New module `opcache-stats.mjs`: `opcacheMark` 3496, `opcacheStats` 3508.
- State passed in: Pass the `php` runtime and the `stats` object.
- Existing tests: No test under `spikes/b2-wordpress/tests` that reads `index.js` names anything in this area.
- Risk: Low. No existing test names them, so add a unit test with a fake `php` object.

**M6. Lazy files (first half of the zip area).**

- Moves: New module `lazy-files.mjs`: `arenaOn` 829, `getArena` 830, `evictLazy` 1003, `noteInflated` 1010, `attachLazyContents` 1026, `lazyFile` 1155, `lazyOpsFor` 1214, `makeLazyDir` 1270, `mountLazyZip` 1276.
- State passed in: One `createLazyFiles({ getEnv, stats, fileTrace })` object, made once in `index.js` at load. It holds `LAZY_CACHE_BYTES`, `inflateArena`, `inflated`, `inflatedBytes`, `lazyOpsCache`, `isLazyOps`, `lazyStats` and `tracing`. Three readers outside the area need an accessor: `ledgerSnapshot` (reads `inflatedBytes`, `inflateArena`), `PhpRuntime.alarmRun` and `handleInner` (read `inflateArena`). `boot` writes `LAZY_CACHE_BYTES` (2243-2246). `evictLazy` also walks `segFiles`, which belongs to M7: pass it in.
- Existing tests: 9 test files under `spikes/b2-wordpress/tests` that read `index.js` name something in this area: inflate-arena, lazy-cache-default, lazy-write, mem-ledger, memfs-held, opcache-compiled, remote-e2e, remote-segments, site-remote. (A name match, not proof of a dependency.)
- Risk: High for a leaf area. The runtime runs near the 128 MiB cap, and a closure can keep a buffer alive. Take the memory ledger reading before and after on the same build, and compare. Do not change the eviction order.

**M7. Boot files and remote packs (second half of the zip area).**

- Moves: New module `boot-files.mjs`: `remoteOn` 855, `remoteOpenHook` 858, `remoteCounters` 884, `remoteReadHook` 887, `fetchRemotePack` 899, `siteRefusal` 911, `remoteSiteFile` 916, `remoteSegFile` 926, `remoteFile` 944, `loadBootPacks` 956, `dropBootPack` 992. Needs M6.
- State passed in: One `bootFiles` state object made in `index.js`: `remotePacks`, `sitePacks`, `siteHooks`, `fetchBudget`, `siteState`, `remoteState`, `segFiles`, `l1State`, `bootPackPaths`. `boot` assigns them. `handleInner` reads seven of them for the perf line, and `runCron` reads three (`remotePacks`, `sitePacks`, `fetchBudget`).
- Existing tests: 4 test files under `spikes/b2-wordpress/tests` that read `index.js` name something in this area: boot-phases, opcache-shm, opcache-size, remote-perf-boot. (A name match, not proof of a dependency.)
- Risk: Medium to high. It changes the object `boot` writes. The `x-perf` fields (`remote`, `siteRemote`, `l1`) are the visible proof; compare them before and after.

**M8. Email.**

- Moves: New module `email-ops.mjs`: the 20 functions of S12 (`emailOp` 1293 to `consumeEmailQueue` 1605; they include `domainOfAddress` 1515).
- State passed in: One `mail` state object made in `index.js`: `pending` (today `pendingEmails`, a `let` that four functions in four areas rebind), `tickMail`, `objStorage`, `inCronLeg`. `ENV` is rebound inside `consumeEmailQueue` (line 1606): the `queue` handler in the default export must set the capture before it calls the moved function. `cronRunSink` (1325) is only read by `handleMessage`; leave it where it is.
- Existing tests: 8 test files under `spikes/b2-wordpress/tests` that read `index.js` name something in this area: cron-idle, email-due-route, email-handoff, email-send-timing, mail-from, request-mail-fate, request-mail-hold, site-lock. (A name match, not proof of a dependency.)
- Risk: Medium to high. Mail has a loss history: the code cites #1057 (the durable retry store) and #1633 (mail is decided after the last failure point of a request). Keep the order of work at the request end. After the move, run a send, a retry and a queue consume on a throwaway site.

**M9. Object cache.**

- Moves: New module `object-cache-op.mjs`: `objectCacheOp` 267, `objectCacheClear` 196, `objectCacheDrop` 222, `ocReqBegin` 207, `ocReqForget` 208, `ocGroupOf` 230, `ocCount` 231, `countTable` 233, `ocL2Writer` 247, `ocL2On` 251, `ocTtlMs` 252, `ocKvKey` 253, `ocStore` 254.
- State passed in: One `createObjectCache({ getEnv, stats, isolateId, getUndoLog })` made once at load: `objectCache` (the Map), `objectCacheBytes`, `objectCacheCap`, `ocReq`, `ocL2W`, `ocvMissLogged`, `versionsGuard`. `ocCtx` is set by `handleInner` per request and read by the self-fetch and HTTP code (M11): give it a setter on the factory. Outside readers: `dropOptionsGroup` (S23), `ledgerSnapshot`, `handleInner`.
- Existing tests: 14 test files under `spikes/b2-wordpress/tests` that read `index.js` name something in this area: drop-runtime, fault-inject, http-nonblocking, install-keeps-runtime, object-cache-cap, oc-isolated, oc-l1, oc-l2-writer, ocv-missing, perf-line, r2-owned-prefix, self-fetch, undo-log, versions-guard. (A name match, not proof of a dependency.)
- Risk: Medium. The Map must stay one per isolate. Do not create the factory per request.

**M10. R2 bridge, upload staging, upload intent.**

- Moves: New module `r2-ops.mjs`: `r2op` 2674, `r2opInner` 2687, `r2RecordIfNew` 2781, `deleteFrameR2` 2791, `uploadIntentMark` 2815, `uploadSweepThrottled` 2825, `runMediaSweep` 2844, `releaseReservedKey` 2859, `stageFile` 721, `stageUpload` 730, and the size constants 692-696.
- State passed in: A `r2State` object: `reserveTableReady`, `uploadRun`, `uploadSweepAt`. Read-only inputs: `undoLog`, `sqlDb`, `runCallId`, `dbHandler`, `env`, `stats`. `deleteFrameR2` is also called from `abandonRun` (S08) and `undo` (S23): pass it as a dependency, so no module imports another by accident.
- Existing tests: 5 test files under `spikes/b2-wordpress/tests` that read `index.js` name something in this area: cron-wake, r2-owned-prefix, r2-reserve, upload-intent, write-loss. (A name match, not proof of a dependency.)
- Risk: Medium. Check the rolled-back-request cleanup (`deleteFrameR2`) with a forced failure on a throwaway site.

**M11. Outbound HTTP bridge and self-fetch.**

- Moves: New module `http-bridge.mjs`: `httpOp` 3098, `httpOpRun` 3109, `httpRefusal` 3067, `httpHop` 3075, `httpFirstHopRefusal` 3083, `isSelfHost` 2999, `selfFetchFromCache` 3008, `selfFetchCacheOrRefuse` 3036, `selfFetchOnPool` 3042, constant `HTTP_MAX_BYTES` 2998.
- State passed in: Inputs: `env`, `ocCtx`, `runCallId`, `bootOrigin`, `isolateId`, `dbHandler`, `undoLog`, `sqlDb`, `stats`. One counter is shared and written: `ovHeld` (declared at 586, written by `selfFetchOnPool` and `site.serve`). Make it a holder object. Calls back into `versionedPagesRequest` (S31), `toPhpObject` (S26) and `schedulePurge` (S18): pass them in.
- Existing tests: 4 test files under `spikes/b2-wordpress/tests` that read `index.js` name something in this area: http-nonblocking, overflow, php-lock, self-fetch. (A name match, not proof of a dependency.)
- Risk: Medium to high. Self-fetch holds a lock and counts held requests. Keep the accounting exact.

**M12. SQL bridge and fault state.**

- Moves: New module `sql-bridge.mjs`: `sqlStatement` 3335, `sqlRun` 3372.
- State passed in: The eleven fault-injection names of S02 (`faultPending`, `faultReq`, `sqlFailAt`, `sqlFailMsg`, `stallAt`, `stallAtMs`, `stallResumes`, `sqlFailCron`, `endFailOn`, `killMsg`, `faultHeld`) become one `fault` holder made in `index.js`; `PhpRuntime.fetch` and `handleMessage` write it. Also passed in: `stats`, `undoLog`, `sqlStorage`, `sqlDb`, `noteFailure`.
- Existing tests: 3 test files under `spikes/b2-wordpress/tests` that read `index.js` name something in this area: fault-inject, mem-ledger, undo-log. (A name match, not proof of a dependency.)
- Risk: Medium. This is the hot path of every statement in a Durable Object site. Check that the extra indirection costs nothing measurable with the same perf run that backs `docs/perf-dosql.md`.

**M13. Undo log glue and transactions.**

- Moves: New module `txn-ops.mjs`: `undo` 3229, `txnOp` 3235, `txnRecover` 3238, `txnEndStrict` 3252, `txnEnd` 3266, `dropOptionsGroup` 3210, `dbping` 3278. Needs M9 and M10 (they call `ocGroupOf`, `objectCacheDrop`, `ocL2On`, `ocL2Writer`, `deleteFrameR2`).
- State passed in: A `txn` holder: `undoLog` (rebound inside `undo`), `undoFailOn`. Read: `endFailOn`, `objectCache`, `stats`, `env`.
- Existing tests: 7 test files under `spikes/b2-wordpress/tests` that read `index.js` name something in this area: fault-inject, frame-probe, oc-l2-writer, r2-owned-prefix, request-mail-fate, undo-log, write-loss. (A name match, not proof of a dependency.)
- Risk: Medium to high. This is the rollback path (write-loss class). The design and tests are in `undo-log.mjs` and `undo-log.test.mjs`; this PR moves only the glue.

**M14. Instrumentation (ledger, heap, traces).**

- Moves: New module `instrument.mjs`: `memIdOf` 447, `heapSnap` 472, `ledgerSnapshot` 494, `headroomLedger` 505, `ledgerLog` 509, `heapOf` 466.
- State passed in: An `instrument` holder for the per-request state: `lastMemTrace`, `lastR2Trace`, `ledgerActive`, `ledgerId`, `ledgerInfl0`, `ledgerFailLogged`, `heapOk`, `qtrace`, `cronMoreGate`; `ledger`, `sqlMeter` and `heapReaders` are made once. `ledgerSnapshot` reads ten names from other areas (`lastBootedPhp`, `ISOLATE_ID`, `runtimeSerial`, `bootPromise`, `spare`, `lastSpareOffer`, `inflatedBytes`, `objectCacheBytes`, `stats`, `inflateArena`): pass one `sources()` function that returns them. Do this after M6, M9 and M16.
- Existing tests: 17 test files under `spikes/b2-wordpress/tests` that read `index.js` name something in this area: break_lib, call-id-a, cron-as-budget, drop-runtime, headroom, heap-gate, inflate-arena, mem-ledger, mem-trace, object-deadline, operator-headers, overflow, qtrace, r2-trace, remote-e2e, upload-intent, write-loss. (A name match, not proof of a dependency.)
- Risk: Medium. Operator-only output, but `handleInner`, `handleMessage` and `alarmRun` all write this state.

**M15. PHP lock glue and the run fence.**

- Moves: New module `php-run.mjs`: `withPhp` 659, `abandonRun` 643, `withRunCall` 616, `callTag` 626, `runEndedResponse` 632, `holdEndedRunMail` 640, `phpShedMs` 588, `phpShedResponse` 597, class `RunEnded` 574.
- State passed in: A `run` holder: `runEpoch`, `runCallId`, `runLockWaitMs`, `ovHeld`, `phpShedRefusedLogged`; `phpLock` stays a factory object. `abandonRun` and `withPhp` touch state of other areas: `pendingEmails` and `tickMail` (M8), `cronMoreGate` (M14), `undoLog` (M13), `sqlDb`, `sqlStorage`, `bootPromise`, `runtimeDrops`, `retirer`. Do this after M8 to M14 so each of those is already a passed-in holder.
- Existing tests: 21 test files under `spikes/b2-wordpress/tests` that read `index.js` name something in this area: alarm-arm, call-id-a, cron-deferred, db-lifecycle, drop-runtime, email-handoff, headroom, mysql-export, overflow, perf-line, php-lock, php-run-trace, release-runtime, request-mail-fate, runcron-lock, self-fetch, sqlimport-run-connection, start-by, template-boot, upload-intent, write-loss. (A name match, not proof of a dependency.)
- Risk: High. This is the run fence (#1571) that ends a stuck run. Test it with a forced stuck run on a throwaway site, and watch the guard fail first.

**M16. Runtime lifecycle.**

- Moves: New module `runtime-life.mjs`: `releaseRuntime` 353, `dropRuntime` 407, `dropRuntimeIdle` 418, `reuseActive` 392, `runtimeLive` 344, `bootGate` 2069, `handOff` 2081, `runSiteWpCli` 426, `siteOrigin` 543.
- State passed in: A `life` holder: `bootPromise`, `lastBootedPhp`, `bootGen`, `lastSpareOffer`, `reuseMismatchLogged`, `gateDecisions`, `instantiating`, `bootOrigin`, `runtimeSerial`, `runtimeDrops`, `runtimeServed`, `runtimeBootAt`, `runtimeBootBytes`. The factory objects `retirer`, `spare`, `gateClock`, `memOf`, `droppedAtSerial` are passed in.
- Existing tests: 22 test files under `spikes/b2-wordpress/tests` that read `index.js` name something in this area: a-purge, admin-password, boot-gate, boot-phases, build-evict, cron-deferred, cron-version, db-lifecycle, drop-runtime, email-handoff, heap-gate, install-keeps-runtime, mem-ledger, memory-reuse, overflow, php-run-trace, purge-after-php, release-runtime, remote-perf-boot, reuse-flag-off, runcron-lock, wp-cli-endpoint. (A name match, not proof of a dependency.)
- Risk: High. Memory release order (#566, #598, #705) is the point of this code. Prove it with the memory-reuse and boot-gate tests, then a live memory ledger reading.

**M17. wp-runtime.php defines (cut out of boot).**

- Moves: New module `wp-runtime-defines.mjs`: lines 2354-2510 of `boot` (the salts and 38 `define(` calls). Written as one async function `buildRuntimeDefines({ env, origin, hasDbHandler })` that returns the text of `wp-runtime.php`.
- State passed in: Reads only `ENV`, the `origin` and whether `dbHandler` is set. It uses `crypto.subtle` for the salts. It calls imported predicates (`cfBridgeEnabled`, `cachePurgeEnabled`, `pdfInvoiceEnabled`, `turnstileEnabled`, `analyticsEnabled`, `lockDefines`, `asyncEmailDefine`, `hposCacheDefine`).
- Existing tests: 5 test files under `spikes/b2-wordpress/tests` that read `index.js` name something in this area: oc-isolated, opcache-shm, php-source-guard, php-source-layers-e2e. (A name match, not proof of a dependency.)
- Risk: Low to medium. It is the purest part of `boot`. Prove the move: run the old block and the new function on one matrix of env values and compare the text byte for byte. The tests that name `wp-runtime.php` are in the Existing tests line above.

**M18. boot, what is left.**

- Moves: Split `boot` (2086-2562) in place into named steps (wait and gate, load the runtime, php.ini, mount files, defines, self-check, handler), as a separate PR with no move. Then move the steps to `boot.mjs`. Needs M6, M7, M16, M17.
- State passed in: The state that `boot` writes is by then in the holders of M6, M7 and M16. `boot` also calls `handleMessage` (the `php.onMessage` hook) and reads `runEpoch` and `RUN_ENDED_REPLY`: pass the hook in.
- Existing tests: Five test files read the text of `function boot` in `index.js`: boot-phases, drop-runtime, mem-ledger, reuse-flag-off, site-lock (a regex for `function boot`; measured with grep, not proof of what each asserts).
- Risk: High. One function, 477 lines, and every request on a cold isolate runs it.

**M19. Cron run and the alarm.**

- Moves: New module `cron-run.mjs`: `cronFrame` 4370, `runCron` 4396, `pruneDedupe` 4352. Then the bodies of `PhpRuntime.alarmRun` (3672-3870) and `PhpRuntime.cronIdle` (3874-3905) as functions in the same module.
- State passed in: `tickMail` and `cronMoreGate` (M8, M14 holders), `remotePacks`, `sitePacks`, `fetchBudget` (M7), `runEpoch`, `failureSeq`, `stats`, `ENV`. The class keeps its method names and calls the functions.
- Existing tests: 18 test files under `spikes/b2-wordpress/tests` that read `index.js` name something in this area: a-purge, alarm-arm, cron-bound, cron-cold, cron-deferred, cron-email-first, cron-health, cron-idle, cron-leg-due, cron-run-queue, cron-wake, db-lifecycle, email-handoff, idle-tick, import-hold, move-hold, runcron-lock, write-loss. (A name match, not proof of a dependency.)
- Risk: High. Many cron tests exist (see Existing tests above), and the alarm re-arm logic has a long incident history.

**M20. Front Worker routing.**

- Moves: New module `front-worker.mjs`: `phpObjectName` 4339, `preverifyTurnstile` 4577, `frameProbe` 4594, `frameProbeRaw` 4599, `toPhpObject` 4620, `toPhpObjectCall` 4625, `versionedPagesRequest` 5195, the `site` object (4827-5082), `serveInvoice` 2885, `d1ping` 2958, `d1pingRun` 2962, `checkoutContainer` 2953, `restRoute` 2945, `isCheckout` 2948. The `Pages` class and the default export stay in `index.js`.
- State passed in: `ENV` is rebound in `site.serve` (line 4837): return the env or pass a setter. `ovHeld` (M15 holder), `dbHandler`, `versionsGuard`, `ISOLATE_ID` are passed in.
- Existing tests: 18 test files under `spikes/b2-wordpress/tests` that read `index.js` name something in this area: cron-bound, cron-deferred, email-handoff, install-keeps-runtime, install-timezone, install-title, object-deadline, object-error, overflow, placement-probe, retry-body, runcron-lock, self-fetch, sqlimport-do, start-by, template-boot, turnstile, write-loss. (A name match, not proof of a dependency.)
- Risk: Medium. It is routing, but it is 246 lines of ordered checks (`site.serve`). Keep the order of the checks exactly.

**M21. PhpRuntime shell.**

- Moves: The class stays in `index.js` (the exported name is bound by `wrangler.toml`, and `index-a.js` and `index-a-lean.js` import from `index.js`). Its methods shrink to calls. `fetch` (3907-4333, 427 lines) is split into named steps first, in place.
- State passed in: The instance fields `this.mailNext` and `this.tickAt` stay on the instance. The module state it writes (`sqlDb`, `sqlStorage`, `phpPending`, `lastOrigin`, `lastSpikeEndAt`, `undoFailOn`, the fault names and others) is by then in holders.
- Existing tests: 11 test files under `spikes/b2-wordpress/tests` that read `index.js` name something in this area: a-cron-off, a-cron-wiring, a-purge, cron-leg-due, cron-version, frame-probe, overflow, placement-probe, purge-after-php, sqlimport-do, undo-log. (A name match, not proof of a dependency.)
- Risk: High. It is a Durable Object class: a rename or a move of the class itself would need a migration. Do not move the class.

**M22. handleInner.**

- Moves: Split `handleInner` (5212-5945, 734 lines) in place into named steps, then move the steps. Last, because it touches the state of every other area.
- State passed in: By then all of its inputs are holders.
- Existing tests: 3 test files under `spikes/b2-wordpress/tests` that read `index.js` name something in this area: admin-password, boot-gate, probe-trace. (A name match, not proof of a dependency.)
- Risk: High. It is 12 percent of the file by itself.


## Limits

What I could not classify, did not measure, or may have wrong. Nothing here is a guess; each item says what was and was not done.

1. **Static analysis only.** Nothing ran. No live site, no test and no build was run for this page. Each "Risk" line is a judgement from the coupling counts above, not a measurement.
2. **References are not calls.** The walker records where a name appears. A function passed as a callback (for example `handleMessage` inside the `php.onMessage` hook at line 2531) shows as a reader of the name, not as a call.
3. **Aliases are not followed.** `const toSend = pendingEmails;` (line 1509) is one alias I know of. A write through `toSend` does not show as a write to `pendingEmails`. I searched for aliases of seven names with one `grep` and read the hits; I did not search all 109.
4. **State inside factory objects is not tracked.** These hold their own state: `phpLock`, `retirer`, `spare`, `ledger`, `sqlMeter`, `versionsGuard`, `gateClock`, `fileTrace`, `heapReaders`, `turnstileSlot`, and the `undoLog` object made inside `undo`. Calls on them count as reads.
5. **Instance state is separate.** `PhpRuntime` keeps `this.mailNext` and `this.tickAt` on the instance. They are not module state and are not in the state list.
6. **Purity comes from the function's own body.** Calls into imported helper modules were not audited. `Response`, `Request`, `Headers`, `URL`, `TextEncoder`, `TextDecoder` and `Promise` were allowed. `console`, `Date`, `Math.random`, `crypto`, `fetch` and `setTimeout` were not. A function whose only impurity is a log line (tier E has two) could move earlier if the logger is passed in.
7. **Test coverage is a name match.** The "Existing tests" lines list test files under `spikes/b2-wordpress/tests` that name `index.js`, read files, and contain a name from the area. A name in a test is not proof that the test depends on it. The `tests/` and `deploy/` folders also name `index.js` in 111 files (`grep -rl 'index\.js' tests deploy | wc -l`; a different count from the 111 text readers); I did not scan those for function names. Python, shell and PHP tests that open `index.js` are in the scan.
8. **Section titles and some boundaries are my choice.** The line ranges are exact. The comment at lines 1281-1292 describes the bridge in general but sits above `emailOp`; I kept it in S12 as the file has it.
9. **The checkout Container path: not classified.** `WooCheckout` (2915-2932), `checkoutContainer` (2953-2955), `isCheckout` (2948-2950) and their uses at 4983-5000 and 5784-5786 were live code when this map was made, and `wrangler.toml` bound `WOO_CHECKOUT`. **Deleted in #1812** (the class, the three operator routes, the warm-up and the binding; migration v2 deletes the class in `[env.paid]`). The line numbers above describe the file before that change.
10. **Spike endpoints: not classified.** `d1ping`, `d1pingRun` and `dbping` are marked "Spike" in their comments. **Checked in #1812: alive, kept.** `deploy/deploy.sh` (the measure step, `/_d1ping` or `/_dbping?db=object`), `deploy/wfp/lib.sh` (`wait_site` probes `GET /_dbping`; only the `/_` gate answer is read), `tests/wfp/dosql.sh`, `deploy/summarize.py`, `deploy/wfp/tests/fake-site.py`, and `spikes/b2-wordpress/tests/db-lifecycle.test.mjs` (pins `d1pingRun`).
11. **Not measured:** the effect of a split on bundle size, cold start or request time. Wrangler bundles all the modules into one file, so I expect no change in what ships, but I did not build it. The extra call at each moved site was not timed.

## Reproduce

The grep commands in [Counts](#counts) reproduce every count that grep can give. The per-function numbers need a parser. Any ES module parser works. The steps, in order:

1. Parse `spikes/b2-wordpress/index.js` as a module.
2. List the top-level statements. Name each function, class, and variable declarator, with its first and last line.
3. For each one, walk its body. Track the names declared inside it (parameters, `var`, `let`, `const`, function and class names, catch variables) and skip a reference that one of them hides. Count each remaining reference to a top-level name as a read, a write or a mutation in place, as defined in Method.
4. Invert the result to get, for each top-level name, the list of readers and writers.
5. Cut the file into sections at the comment block above each first item named in [Sections](#sections-in-order). Check that no function crosses a boundary.

To list the tests that read `index.js` as text, run the second `grep` in Counts with `-l` and without `| wc -l`.
