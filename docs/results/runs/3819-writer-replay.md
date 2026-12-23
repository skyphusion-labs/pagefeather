## Eight-product writer replay, 22 December 2026 (#3819)

This is an experiment for [#3819](https://github.com/skyphusion-labs/pagefeather/issues/3819).
It does not qualify the replica or establish capacity. The four earlier writes remain unexplained. A later load found two engine leaks that make requests fail the same way: see [the 23 December runs](#two-engine-leaks-23-december-2026).

| Id | Plan | Date (UTC) | Wrangler | Command | Result |
| --- | --- | --- | --- | --- | --- |
| #3819 Standalone 1 | Workers Paid, b-dosql | 2026-12-22 | 4.107.0 | `load.py` with woo 100 45 twice, wide 100 120 | 10257 of 10274 validated, 1384 writes passed |
| #3819 WfP 1 | Workers Paid, b-dosql | 2026-12-22 | 4.107.0 | `load.py` with woo 100 45 twice, wide 100 120 | 10984 of 11014 validated, 1483 writes passed |
| #3819 Standalone 2 | Workers Paid, b-dosql | 2026-12-22 | 4.107.0 | `load.py` with wide 100 120 twice | 10740 of 10765 validated, 1613 writes passed |
| #3819 WfP 2 | Workers Paid, b-dosql | 2026-12-22 | 4.107.0 | `load.py` with wide 100 120 twice | 12599 of 12632 validated, 1669 writes passed |

### What ran

- The [runtime and fixture](https://github.com/skyphusion-labs/pagefeather/tree/2448cd24/research/replica) came from the original experiment. The Worker ran PHP Lean with WordPress 7.2, WooCommerce 11.2.1, 160 products, b-dosql, 16 readers, the in-memory object cache and request frames. The diagnostic wrapper below was the only change to the request path. No scheduling change from the later branch ran.
- Each path had its own store. Anonymous requests and direct requests for the private site archive returned 404 before the store was seeded. Each store passed the commit, rollback and savepoint smoke checks. Priming sent 96 reads and saw all 16 readers.
- The standalone version was `678e4ca9-ec7a-47a7-b84b-392a1e232f16`. The Workers for Platforms (WfP) dispatcher was `667c8197-75a2-4abe-b812-35043f4327f4` and its user Worker was `c9d709b5-3f26-45b6-994f-0b9b2282df04`.
- A fresh four-vCPU, 8 GB Vultr client in Chicago ran each series. It measured CPU busy time from one-second differences in the first eight counters in `/proc/stat`, treating idle and I/O wait as idle. The table gives the largest sample, including drain time. Drain is the time from the end of admission to the last completion.
- Use [load.py](https://github.com/skyphusion-labs/pagefeather/blob/c87b461b/research/replica/load.py) with 96 Store API readers and four writers. Each series starts at the UTC time in the table. The first plan on each path was `woo 100 45`, `woo 100 45`, `wide 100 120`. The second used two `wide 100 120` windows on the same store. Reset all eight slots to Version6 before **each** wide window, including the first window of the second plan. Wait for the prior window to drain. Do not retry a failed operation.
- Run `python3 research/replica/check_history.py RESULT.json` at `2448cd24` on each window separately. The checker starts at Version6, follows unique writes per product, checks aborts, and rejects impossible time order. A two-event commit and read passed locally. Both an omitted event and a stale read after a completed commit failed. The client also rejected a mismatched title and content pair.

### Client inputs

The table gives the workload arguments. The runner supplied a Python preamble before the client source. It sent the combined file to each disposable client and ran `python3 -I load.py`. The file held the load credential and temporary result URLs, so it stayed private. The equivalent inputs below use the fixture's hostname without a scheme, its nine product IDs in slot order and its load key. Use separate, short-lived PUT URLs for each series. Never give the client the operator token.

```python
hosts = {"woo": hostname, "wide": hostname}
product_ids = ids
product_id = ids[0]
reader_count = 16
key = load_key
urls = {name: put_urls[name] for name in ("start", "progress", "result", "error")}
plan = [["woo", 100, 45], ["woo", 100, 45], ["wide", 100, 120]]
```

For the second series, set `plan = [["wide", 100, 120], ["wide", 100, 120]]`. In that copy of the client only, change `if results['runs'] and mode in ('wide','woo'):` to `if mode in ('wide','woo'):`. This calls `reset_store(mode)` before **both** windows. It sends `POST /commit/6/0` through `POST /commit/6/7` in order and checks for HTTP 200 and `Version6` after each. The original guard skips the first reset when the results list is empty.

### Results

| Path | Series UTC | Window | Seconds | Valid / admitted | Valid writes / attempted | Peak CPU % | Drain s | Full history |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| Standalone | 08:47:37 | 1 | 45 | 2337 / 2337 | 300 / 300 | 13.3 | 2.07 | Pass |
| Standalone | 08:47:37 | 2 | 45 | 2317 / 2317 | 296 / 296 | 12.3 | 1.59 | Pass |
| Standalone | 08:47:37 | 3 | 120 | 5603 / 5620 | 788 / 788 | 7.5 | 7.26 | Fail |
| WfP | 08:52:58 | 1 | 45 | 2266 / 2266 | 319 / 319 | 14.5 | 2.33 | Pass |
| WfP | 08:52:58 | 2 | 45 | 2657 / 2657 | 336 / 336 | 13.2 | 2.71 | Pass |
| WfP | 08:52:58 | 3 | 120 | 6061 / 6091 | 828 / 828 | 14.0 | 4.82 | Fail |
| Standalone | 08:58:38 | 1 | 120 | 5590 / 5590 | 840 / 840 | 9.0 | 3.51 | Pass |
| Standalone | 08:58:38 | 2 | 120 | 5150 / 5175 | 773 / 773 | 13.5 | 6.94 | Fail |
| WfP | 09:04:55 | 1 | 120 | 6460 / 6460 | 859 / 859 | 16.8 | 3.08 | Pass |
| WfP | 09:04:55 | 2 | 120 | 6139 / 6172 | 810 / 810 | 14.8 | 3.5 | Fail |

All 44,685 natural requests returned HTTP 200. Of those, 44,580 passed validation, including all 6,149 writes. Each of the six wide windows included both savepoints (1130 and 1127 on slot 2), the commit (1279 on slot 0) and the abort (90305 on slot 5) exactly once. The abort restored the prior value. This comparison matches inputs, not the ordering or timing of the original failures.

All four single-product windows and two of the six wide windows passed the full checker. In the other four wide windows, 42 standalone and 63 WfP reads passed the product check but lacked a reader ID and the required calls metric. No failed read was removed to get a passing history. The original gateway can fall through to the primary on either an empty replica result or an exception. Missing headers do not distinguish those paths. See [#3989](https://github.com/skyphusion-labs/pagefeather/issues/3989).

### Induced failure after the load

These controls ran the recovery code at `2448cd24`. Recovery on main changed in #3830 and #3874. These measurements do not establish a defect on current main.

On the standalone store I deployed a separate control version, `cf7e2089-b0e1-464a-b5ba-96b7ce11f151`. Only the operator could select the existing frame-close failure in `runtime/fault-inject.mjs`. The load key could still perform a normal commit with the same control header. The first two attempts at version 7101 returned 200. They do not establish that the fault fired.

On a later 7101 attempt and fresh savepoints 7201 and 7301, the object and client returned 500. Each had an unknown write outcome and a matching open frame with zero points and zero undone. The next commit saw the failed request's version as its prior value. For 7301 I also restarted the primary **after** the frame lookup and checked that its object identity changed before the next commit. A new object can share an isolate. This check does not establish what a cold isolate would recover. See [#3990](https://github.com/skyphusion-labs/pagefeather/issues/3990).

On WfP user version `f7f16c47-0079-4bea-81af-ef1fa5d4d9eb` the same three induced savepoint failures returned 500 with an unknown outcome and open frame. The following writes again saw versions 7101, 7201 and 7301 respectively. The object identity changed before the last check. This demonstrates a way to produce a 500 on both paths. It does not identify the four original failures.

### Cleanup

All four client and firewall deletions returned 204. Inventory checks found none of their IDs. After removing the two Workers, dispatch script and namespace, KV namespace and empty temporary bucket, I checked for the exact resources and both Durable Object namespace IDs. None remained. I revoked the run token and checked that the provider no longer returned it.

### Capture the next failure

The December replay accepted only `kept`, `open` and `rolled-back`. It would have reported `ended-at-reset` as `unavailable`. For the next run the helper below also records `ended-at-reset` (#3992). At `2448cd24`, `relabelEnded` in `runtime/undo-log.mjs` can mark an open frame this way during recovery. The state alone does not establish rollback.

On the private research fixture only, in the harness subclass of `PhpRuntime.fetch`, copy the synthetic write's `x-pf-req` from the object request to the response when present. Add `x-trial-status` from the object response status alongside `x-trial-timing`. After `site.fetch`, call the following helper only for commit, abort and savepoint. Keep the normal response unchanged for other operations.

```js
export async function explain(response,env) {
 if (response.status < 500) return response;
 const id = response.headers.get('x-pf-req');
 if (!id) return response;
 const out = new Response(response.body,response);
 let marker='unavailable';
 try {
  const stub=env.PHP_RUNTIME.get(env.PHP_RUNTIME.idFromName('php-0'));
  const check=await stub.fetch(new Request('https://php-object/_frame?id='+encodeURIComponent(id)));
  if(check.ok) {
   const {frame}=await check.json();
   if(frame===null) marker='absent';
   else if(frame.req===id && ['kept','open','rolled-back','ended-at-reset'].includes(frame.state) && Number.isInteger(frame.points) && Number.isInteger(frame.undone)) {
    marker=[frame.state,frame.points,frame.undone].join('/');
   }
  }
 } catch {}
 out.headers.set('x-trial-frame',marker);
 return out;
}
```

For a failed operation, retain the operation, slot, version, start and end, validation stage, object status, frame result, SQL, write-loss and reset headers. Keep request IDs and edge trace IDs private. The client also stopped on quota responses. The probe ran only after an error response with a request ID. A frame lookup can run recovery. It reports the state at lookup time. A null result does not prove that the request never ran. A kept frame can include an intentional abort.

Local controls checked matching kept and rolled-back records, a null record, a different request ID and a missing frame field. They preserved the status, body and write-loss marker. A 200 and a 500 without an ID made no probe call.

Before using the revised helper, save it as `probe.mjs` and run this local check beside it with `node check.mjs`. The matching reset row must retain its counts. A row for a different request must still fail the check for identity.

```js
import assert from 'node:assert/strict';
import { explain } from './probe.mjs';

for (const [req, expected] of [['q', 'ended-at-reset/2/1'], ['other', 'unavailable']]) {
  const frame = { req, state: 'ended-at-reset', points: 2, undone: 1 };
  const stub = { fetch: async () => Response.json({ frame }) };
  const env = { PHP_RUNTIME: { idFromName: name => name, get: () => stub } };
  const failed = new Response(null, { status: 500, headers: { 'x-pf-req': 'q' } });
  const result = await explain(failed, env);
  assert.equal(result.headers.get('x-trial-frame'), expected);
}
```

For the next load run, use the [durable receipts experiment](https://github.com/skyphusion-labs/pagefeather/pull/3833) to join the intent to object entry, PHP result, frame close and client receipt even when no response arrives. Keep those stages separate. The old experiment cannot recover missing receipts after teardown.

### Two engine leaks, 23 December 2026

These runs used the same runtime (`2448cd24`) with extra log lines, on one standalone Worker on Workers Paid. The client was a laptop with the same mix: 96 Store API readers and four writers on eight products. Each window lasted 75 or 90 seconds. For the two rows with the guard, the open-file guard was added to that same older runtime. "Extra reads" are product reads sent straight to the primary object, one at a time.

| Engine | Load | HTTP 200 | HTTP 500 | What stopped it |
| --- | --- | --- | --- | --- |
| Today's (`engine-lean-43d4cb15`) | 3 windows, on a runtime that extra reads had filled to 114 MiB | 10,897 | 4 | The isolate passed its memory limit and was reset |
| Memory fix only | 3 windows, with extra reads | 12,449 | 268 | No free file descriptors from run 2,037 of the runtime |
| Memory fix, and files closed in the loader | 4 windows, with 801 extra reads | 15,310 | 0 | Nothing. One runtime served 2,722 runs, with 63.9 MiB of heap in the last three windows |
| Today's, with the open-file guard | 5 windows, no extra reads | 20,104 | 0 | Nothing. The guard replaced the runtime twice, at 3,073 open files and about 1,528 runs |
| The next engine (`engine-lean-b640f58b`, both fixes), with the guard | 4 windows, with 812 extra reads | 17,404 | 0 | Nothing. One runtime served the whole run at 63.9 MiB of heap, and the guard did not act |

- In the row for today's engine with the guard, 57 answers had status 200 but failed the client's check, because the reader evidence was missing ([#3989](https://github.com/skyphusion-labs/pagefeather/issues/3989)). The first row had 30 of these. The rows with the memory fix had none.
- When the guard replaces a runtime, requests that need PHP wait for the new one. The slowest answers took about 4 s.
- These runs did not check the full write history. They count HTTP answers and the client's own checks.
- They do not prove what caused the four failures of the first run.
