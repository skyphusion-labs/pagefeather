## Pack store memory on live Workers Free, store on vs off (#3212)

Run 2026-12-19 UTC (18:02Z to 18:41Z) on account teststrummer (`a35944b9`, Workers Free with R2, workers.dev). Six sites, one at a time: `mp1219-mem-on1`, `-on2`, `-on3` with `PACK_STORE=on`, and `mp1219-mem-off1`, `-off2`, `-off3` with `PACK_STORE=off`, all `VARIANT=b-dosql MEDIA=1 BENCH=0 WOO_ACTIVE=1`. Build `57ddc9015746-dirty-e43d4cb15-wooprimed`: PR #3255 head `57ddc9015746e5c751b89b24da0e3614dd0de0bd` plus LOCAL instrumentation that was never committed (so the build is `-dirty`):
- `runtime/mem-probe.mjs`, a new file;
- `runtime/remote-packs.mjs`, the bytes and reads of each store hit, and one `{"m":"mem-probe","at":"first-store-error"}` line per request, carrying that request's rf/rs Hit, Put and N counts and the store bytes read so far;
- `runtime/index/object-request.mjs`, one `{"m":"mem-probe","at":"entry"}` line per object request, carrying the ledger snapshot (rt, wasmMiB, runtimes, inflate) and `process.memoryUsage()`;
- `deploy/render-conf.sh`, two lines that render `PACK_STORE` and `HEADROOM_PROBE` (`deploy.sh` renders neither for `b-dosql` in that tree).

The question was whether the store raises memory on a cold page enough to cause the Durable Object memory reset of #1572. The answer is no. The store adds memory on a cold page: in the 3 reset requests it read 21.7 MB, 34.1 MB and 22.7 MB from storage before the first store error. But the reset has another precondition: an isolate that still holds the runtime `/_evict` dropped. The reset also happened with the store off (off2). On a fresh isolate, the cold store-on WooCommerce `/shop/` passed 3 of 3.

**Method.** `wrangler tail <site> --format json` started as soon as the Worker existed, and ran 20 s before the deploy's first site request. A run-harness curl shim held every site request until then. After the deploy, each site ran:
- **A:** `POST /_evict`, 12 s wait, then `GET /shop/?nocache=N` three times (A1 to A3);
- **B:** `GET /_headroom` after A3;
- **C:** `GET /_headroom` on a fresh isolate (each `/_headroom` ends its isolate);
- **D:** one cold `GET /shop/` on a fresh isolate (D1), then `GET /_headroom`.

`/_headroom` (`HEADROOM_PROBE=on`, `runtime/index/object-request.mjs`, `runtime/headroom.mjs`) allocates held 1 MiB buffers until the isolate dies. It streams `mib N`, so the last `mib N` line is how far the isolate could still grow. Its first line is the memory ledger at that moment (wasmMiB, live and retired runtimes). `gc` read false on every site, so no forced collection ran. "Retired" below is the ledger's `retiredMem`/`retiredMemMiB`: the runtime `/_evict` dropped, still live (`memCollected 0`).

| Id | Plan | Date (UTC) | Wrangler | Command | Result |
| --- | --- | --- | --- | --- | --- |
| #3212 mem on1 | Workers Free (teststrummer) | 2026-12-19 | 4.107.0 (deploy, the deploy/tools pin); tail 4.176.0 | `PACK_STORE=on HEADROOM_PROBE=on THROWAWAY=1 VARIANT=b-dosql MEDIA=1 BENCH=0 WOO_ACTIVE=1 NAME=mp1219-mem-on1 ./deploy/deploy.sh`, then A to D | Deploy exit 0, WooCommerce active. Reset: yes, on A1, the first PHP page after evict, in an isolate with a retired 91.0 MiB runtime. Before the first store error in that request: 68 store reads, 21.7 MB (rfHit 67, rsHit 1, rfN 1, rfPut 0). First `/shop/`: A1 500, A2 200 (psHit 287, psPut 11), A3 200. D1 200 (psHit 265, psPut 0, psBad 0). Headroom B 117 MiB (wasm 101.7), C 239, D 99 (wasm 97.8). |
| #3212 mem on2 | Workers Free (teststrummer) | 2026-12-19 | 4.107.0 (deploy, the deploy/tools pin); tail 4.176.0 | the same with `NAME=mp1219-mem-on2` | Deploy exit 0, WooCommerce active. Reset: yes, on A2, in an isolate with a retired 91.1 MiB runtime. A1 was a 503 shed after 46 s: a deploy-time `GET /` held the PHP lock for 60 s across the evict. Before the first store error: 119 store reads, 34.1 MB (rfHit 118, rsHit 1, rfN 1). First `/shop/`: A1 503, A2 500, A3 200 (psHit 289, psPut 8). D1 200 (psHit 264). Headroom B 122 (wasm 101.7), C 239, D 99 (wasm 97.8). |
| #3212 mem on3 | Workers Free (teststrummer) | 2026-12-19 | 4.107.0 (deploy, the deploy/tools pin); tail 4.176.0 | the same with `NAME=mp1219-mem-on3` | Deploy exit 0, WooCommerce active. Reset: yes, on A2, in an isolate with a retired 91.1 MiB runtime. A1 was a 503 shed after 47 s, as on on2. Before the first store error: 68 store reads, 22.7 MB (rfHit 67, rsHit 1, rfN 1). First `/shop/`: A1 503, A2 500, A3 200 (psHit 287, psPut 11). D1 200 (psHit 265). Headroom B 122 (wasm 101.7), C 239, D 129 (wasm 97.8). |
| #3212 mem off1 | Workers Free (teststrummer) | 2026-12-19 | 4.107.0 (deploy, the deploy/tools pin); tail 4.176.0 | `PACK_STORE=off`, otherwise the same, `NAME=mp1219-mem-off1` | Deploy exit 1: WooCommerce did not activate after 4 attempts (`Too many subrequests`). Reset: no. The evict landed on a fresh isolate with no retired runtime. First `/shop/`: A1 404 (no WooCommerce; rfN 48, rsN 2), A2 404, A3 404. D1 404 (rfN 48). Headroom B 124 (wasm 86.9), C 240, D 145 (wasm 86.9). |
| #3212 mem off2 | Workers Free (teststrummer) | 2026-12-19 | 4.107.0 (deploy, the deploy/tools pin); tail 4.176.0 | the same with `NAME=mp1219-mem-off2` | Deploy exit 1: install failed. **Reset: yes, with the store off**, on A1, in an isolate with a retired 89 MiB runtime: `frame-stranded` and `frame-rollback-failed` with "Durable Object's isolate exceeded its memory limit and was reset." First `/shop/`: A1 500, A2 404 (rfN 47), A3 404. D1 404 (rfN 32). Headroom B 132 (wasm 89), C 240, D 127 (wasm 86.9). |
| #3212 mem off3 | Workers Free (teststrummer) | 2026-12-19 | 4.107.0 (deploy, the deploy/tools pin); tail 4.176.0 | the same with `NAME=mp1219-mem-off3` | Deploy exit 1: WooCommerce did not activate after 4 attempts. Reset: no. A1 passed (404, rt 2, rfN 46) in an isolate with a retired 82.8 MiB runtime. A2 ran on a new isolate with no reset logged. First `/shop/`: A1 404, A2 404 (rfN 48), A3 404. D1 404 (rfN 48). Headroom B 143 (wasm 86.9), C 240, D 144 (wasm 86.9). |

**What it shows.**
- All 4 resets (on1, on2, on3, off2) came on the first PHP page after `/_evict`, in an isolate that still held the dropped runtime (82.8 to 91.1 MiB of wasm, `memCollected 0`), while a new runtime booted beside it.
- In each store-on reset request, the first store error was a WRITE (`write: Durable Object's isolate exceeded its memory limit and was reset.`), so the reset came at or before that call. The request then logged 155 to 164 store errors and 4 to 8 `Too many subrequests`.
- After one cold page on a fresh isolate, the memory held outside the wasm heap (C reach minus D reach minus D wasm) was 42.2, 42.2 and 12.2 MiB with the store on (62.2 to 62.4 MB read from storage, 264 to 265 reads), and 8.1, 26.1 and 9.1 MiB with it off. So the store-on cold page leaves more garbage. The pages are not the same: store-on pages are WooCommerce, store-off pages are 404s.

**Could not measure.**
- The same WooCommerce `/shop/` page with the store off. No store-off site got WooCommerce running on Free: off1 and off3 hit the subrequest cap, and off2 failed at install. Every store-off page was a 404.
- The JS heap. `process.memoryUsage()` exists in the runtime, but it returned 0 for every field on every request.
- Why off3's A2 ran on a new isolate with no reset logged.
- Billed rows, storage latency, and more than one colo or one run per site.

**Found, not fixed (pagefeather#3294).**
1. After `/_evict`, the dropped runtime was still live on the next one or two requests, and the next boot ran beside it. This is the #1572 precondition seen here, with the store on or off.
2. `POST /_evict` answered 500 (`error code: 1101`) on all 6 sites. The `ctx.abort()` in `waitUntil` throws into the request, but the evict itself takes effect.
3. On on2 and on3, a deploy-time `GET /` held the PHP lock for 60 s across the evict (`frame-stranded`: "Cannot perform I/O on behalf of a different Durable Object"), so A1 shed with a 503.

**Teardown.** `DESTROY_MEDIA=1 NAME=<site> ./deploy/destroy.sh` exited 0 for each site. Then the Worker read back 10007, the `-media` bucket 10006, and the Terraform workspace was gone. The account had 0 Workers and 0 R2 buckets after each teardown. The token used was revoked afterwards.

### Tail extract per site
The lines the run harness extracted from each `wrangler tail` (summary.txt), less the events with no reset, cap, fatal or store error, and with the all-zero `process.memoryUsage()` dropped. An ENTRY line is the object's request entry: `isoStoreBytes`/`reads` are the store bytes and reads in that isolate so far, then `rt`, `wasmMiB` and the isolate's inflate MiB. A FIRST-STORE-ERR line gives `req[...]`, the request's counts up to that first store error.

mp1219-mem-on1:

```text
events 26
  ENTRY iso=46wlot req=3 POST /_install isoStoreBytes=0 reads=0 rt=1 wasmMiB=76.6 infl=8.3
  PACK-STORE {"m":"pack-store","handle":2,"obj":"php-0"}
  ENTRY iso=46wlot req=4 POST /_activate isoStoreBytes=12142864 reads=24 rt=1 wasmMiB=88.9 infl=50.1
EV 7 POST /_evict outcome=aborted status=None resets=0 caps=0 fatal=0 storeErr=0 firstReset=None exc=['evict for a new build (issue #35)']
  ENTRY iso=46wlot req=5 POST /_evict isoStoreBytes=42573249 reads=135 rt=1 wasmMiB=91 infl=90.3
EV 8 POST /_evict outcome=exception status=500 resets=0 caps=0 fatal=0 storeErr=0 firstReset=None exc=['evict for a new build (issue #35)']
EV 9 GET /shop/?nocache=10146A1 outcome=ok status=500 resets=167 caps=8 fatal=1 storeErr=164 firstReset=(4, 'mem-probe', 'rf', False) exc=[]
  ENTRY iso=46wlot req=6 GET /shop/ isoStoreBytes=42573249 reads=135 rt=1 wasmMiB=None infl=90.3
  PACK-STORE {"m":"pack-store","handle":1,"obj":"php-0"}
  FIRST-STORE-ERR iso=46wlot req=6 path=/shop/ kind=rf reqStoreBytes=21728444 reqStoreReads=68 isoStoreBytes=64301693 req[rfHit=67 rfPut=0 rfN=1 rsHit=1 rsPut=0 rsN=0 rfBytes=21698227] err=write: Durable Object's isolate exceeded its memory limit and was rese
  ENTRY iso=w8874j req=1 GET /_frame isoStoreBytes=0 reads=0 rt=0 wasmMiB=None infl=0
  ENTRY iso=w8874j req=2 GET /shop/ isoStoreBytes=0 reads=0 rt=0 wasmMiB=None infl=0
  PACK-STORE {"m":"pack-store","handle":1,"obj":"php-0"}
  PERF /shop/ status? ps[Hit=287 Put=11 Bad=0] rfN=11 rsN=0 rt=1
  ENTRY iso=w8874j req=3 GET /shop/ isoStoreBytes=69994437 reads=292 rt=1 wasmMiB=101.7 infl=133.1
  PERF /shop/ status? ps[Hit=3 Put=0 Bad=0] rfN=0 rsN=0 rt=1
EV 16 GET /_headroom outcome=exceededMemory status=None resets=2 caps=0 fatal=0 storeErr=0 firstReset=None exc=["Durable Object's isolate exceeded its memory limit and was reset."]
  ENTRY iso=w8874j req=4 GET /_headroom isoStoreBytes=72511971 reads=306 rt=1 wasmMiB=101.7 infl=134.5
EV 17   outcome=exceededMemory status=None resets=1 caps=0 fatal=0 storeErr=0 firstReset=None exc=["Durable Object's isolate exceeded its memory limit and was reset."]
EV 20 GET /_headroom outcome=exceededMemory status=None resets=2 caps=0 fatal=0 storeErr=0 firstReset=None exc=["Durable Object's isolate exceeded its memory limit and was reset."]
  ENTRY iso=a184f9 req=1 GET /_headroom isoStoreBytes=0 reads=0 rt=0 wasmMiB=None infl=0
  ENTRY iso=tf0d3j req=1 GET /shop/ isoStoreBytes=0 reads=0 rt=0 wasmMiB=None infl=0
  PACK-STORE {"m":"pack-store","handle":1,"obj":"php-0"}
  PERF /shop/ status? ps[Hit=265 Put=0 Bad=0] rfN=0 rsN=0 rt=1
EV 24 GET /_headroom outcome=exceededMemory status=None resets=2 caps=0 fatal=0 storeErr=0 firstReset=None exc=["Durable Object's isolate exceeded its memory limit and was reset."]
  ENTRY iso=tf0d3j req=2 GET /_headroom isoStoreBytes=62416455 reads=265 rt=1 wasmMiB=97.8 infl=121.3
PAGE A1.hdr HTTP/2 500 {}
PAGE A2.hdr HTTP/2 200 {'rfN': '11', 'rsN': '0', 'rsFail': '0', 'rsCapped': '0', 'rfFail': '0', 'rfCapped': '0', 'psHit': '287', 'psPut': '11', 'psBad': '0'}
PAGE A3.hdr HTTP/2 200 {'rsN': '0', 'rsFail': '0', 'rsCapped': '0', 'rfN': '0', 'rfFail': '0', 'rfCapped': '0', 'psHit': '3', 'psPut': '0', 'psBad': '0'}
HEADROOM B-after-A3.txt lines 126 first {"m":"headroom","build":"57ddc9015746-dirty-e43d4cb15-wooprimed","gc":false,"at":"headroom","iso":"lqxwb9","rt":1,"wasmMiB":101.7,"runtimes":{"booted":1,"live":1,"collected":0,"finalizer":true,"currentMiB":101.7,"retired":0,"retiredMiB":0,"memLive":1,"memColle
HEADROOM C-before-D1.txt lines 255 first {"m":"headroom","build":"57ddc9015746-dirty-e43d4cb15-wooprimed","gc":false,"at":"headroom","iso":"g98i41","rt":0,"wasmMiB":null,"runtimes":{"booted":0,"live":0,"collected":0,"finalizer":true,"currentMiB":0,"retired":0,"retiredMiB":0,"memLive":0,"memCollected
HEADROOM D-after-D1.txt lines 107 first {"m":"headroom","build":"57ddc9015746-dirty-e43d4cb15-wooprimed","gc":false,"at":"headroom","iso":"rsh8mb","rt":1,"wasmMiB":97.8,"runtimes":{"booted":1,"live":1,"collected":0,"finalizer":true,"currentMiB":97.8,"retired":0,"retiredMiB":0,"memLive":1,"memCollect
PAGE D1.hdr HTTP/2 200 {'rfN': '0', 'rsN': '0', 'rsFail': '0', 'rsCapped': '0', 'rfFail': '0', 'rfCapped': '0', 'psHit': '265', 'psPut': '0', 'psBad': '0'}
```

mp1219-mem-on2:

```text
events 44
  ENTRY iso=i3kyo0 req=1 GET / isoStoreBytes=0 reads=0 rt=0 wasmMiB=None infl=0
  PACK-STORE {"m":"pack-store","handle":1,"obj":"php-0"}
  PERF / status? ps[Hit=0 Put=17 Bad=0] rfN=16 rsN=1 rt=1
  ENTRY iso=i3kyo0 req=2 GET / isoStoreBytes=0 reads=0 rt=1 wasmMiB=76.6 infl=8.2
  PERF / status? ps[Hit=1 Put=0 Bad=0] rfN=0 rsN=0 rt=1
  ENTRY iso=i3kyo0 req=3 GET /wp-admin/install.php isoStoreBytes=139761 reads=1 rt=1 wasmMiB=76.6 infl=8.3
  PERF /wp-admin/install.php status? ps[Hit=0 Put=1 Bad=0] rfN=0 rsN=1 rt=1
  ENTRY iso=i3kyo0 req=4 GET /favicon.ico isoStoreBytes=139761 reads=1 rt=1 wasmMiB=76.6 infl=8.3
  PERF /favicon.ico status? ps[Hit=0 Put=0 Bad=0] rfN=0 rsN=0 rt=1
  ENTRY iso=i3kyo0 req=5 GET /wp-admin/install.php isoStoreBytes=139761 reads=1 rt=1 wasmMiB=76.6 infl=8.3
  PERF /wp-admin/install.php status? ps[Hit=0 Put=0 Bad=0] rfN=0 rsN=0 rt=1
  ENTRY iso=i3kyo0 req=6 GET /robots.txt isoStoreBytes=139761 reads=1 rt=1 wasmMiB=76.6 infl=8.3
  PERF /robots.txt status? ps[Hit=0 Put=0 Bad=0] rfN=0 rsN=0 rt=1
  ENTRY iso=i3kyo0 req=7 GET /wp-admin/install.php isoStoreBytes=139761 reads=1 rt=1 wasmMiB=76.6 infl=8.3
  PERF /wp-admin/install.php status? ps[Hit=0 Put=0 Bad=0] rfN=0 rsN=0 rt=1
  ENTRY iso=i3kyo0 req=8 POST /_install isoStoreBytes=139761 reads=1 rt=1 wasmMiB=76.6 infl=8.3
  ENTRY iso=i3kyo0 req=9 POST /_activate isoStoreBytes=10849937 reads=22 rt=1 wasmMiB=89 infl=50.2
EV 22 GET / outcome=aborted status=None resets=0 caps=0 fatal=0 storeErr=0 firstReset=None exc=['evict for a new build (issue #35)']
  ENTRY iso=i3kyo0 req=10 GET / isoStoreBytes=41168179 reads=133 rt=1 wasmMiB=91.1 infl=90.4
EV 23 POST /_evict outcome=aborted status=None resets=0 caps=0 fatal=0 storeErr=0 firstReset=None exc=['evict for a new build (issue #35)']
  ENTRY iso=i3kyo0 req=11 POST /_evict isoStoreBytes=50638557 reads=165 rt=1 wasmMiB=91.1 infl=97.2
EV 24 POST /_evict outcome=exception status=500 resets=0 caps=0 fatal=0 storeErr=0 firstReset=None exc=['evict for a new build (issue #35)']
EV 25 GET / outcome=exception status=None resets=0 caps=0 fatal=0 storeErr=0 firstReset=None exc=['evict for a new build (issue #35)']
  ENTRY iso=i3kyo0 req=12 GET /shop/ isoStoreBytes=50638557 reads=165 rt=1 wasmMiB=91.1 infl=97.2
EV 30 GET /shop/?nocache=8677A2 outcome=ok status=500 resets=159 caps=4 fatal=0 storeErr=156 firstReset=(7, 'mem-probe', 'rf', False) exc=[]
  ENTRY iso=i3kyo0 req=13 GET /shop/ isoStoreBytes=50638557 reads=165 rt=1 wasmMiB=91.1 infl=97.2
  PACK-STORE {"m":"pack-store","handle":1,"obj":"php-0"}
  FIRST-STORE-ERR iso=i3kyo0 req=13 path=/shop/ kind=rf reqStoreBytes=34149694 reqStoreReads=119 isoStoreBytes=84788251 req[rfHit=118 rfPut=0 rfN=1 rsHit=1 rsPut=0 rsN=0 rfBytes=34119477] err=write: Durable Object's isolate exceeded its memory limit and was rese
  ENTRY iso=85gj39 req=1 GET /_frame isoStoreBytes=0 reads=0 rt=0 wasmMiB=None infl=0
  ENTRY iso=85gj39 req=2 GET /shop/ isoStoreBytes=0 reads=0 rt=0 wasmMiB=None infl=0
  PACK-STORE {"m":"pack-store","handle":1,"obj":"php-0"}
  PERF /shop/ status? ps[Hit=289 Put=8 Bad=0] rfN=8 rsN=0 rt=1
EV 35   outcome=exceededMemory status=None resets=1 caps=0 fatal=0 storeErr=0 firstReset=None exc=["Durable Object's isolate exceeded its memory limit and was reset."]
EV 36 GET /_headroom outcome=exceededMemory status=None resets=2 caps=0 fatal=0 storeErr=0 firstReset=None exc=["Durable Object's isolate exceeded its memory limit and was reset."]
  ENTRY iso=85gj39 req=3 GET /_headroom isoStoreBytes=70213031 reads=294 rt=1 wasmMiB=101.7 infl=133.1
EV 38 GET /_headroom outcome=exceededMemory status=None resets=2 caps=0 fatal=0 storeErr=0 firstReset=None exc=["Durable Object's isolate exceeded its memory limit and was reset."]
  ENTRY iso=stkn1s req=1 GET /_headroom isoStoreBytes=0 reads=0 rt=0 wasmMiB=None infl=0
  ENTRY iso=g1lngl req=1 GET /shop/ isoStoreBytes=0 reads=0 rt=0 wasmMiB=None infl=0
  PACK-STORE {"m":"pack-store","handle":1,"obj":"php-0"}
  PERF /shop/ status? ps[Hit=264 Put=0 Bad=0] rfN=0 rsN=0 rt=1
EV 42 GET /_headroom outcome=exceededMemory status=None resets=2 caps=0 fatal=0 storeErr=0 firstReset=None exc=["Durable Object's isolate exceeded its memory limit and was reset."]
  ENTRY iso=g1lngl req=2 GET /_headroom isoStoreBytes=62242867 reads=264 rt=1 wasmMiB=97.8 infl=121.6
PAGE A1.hdr HTTP/2 503 {}
PAGE A2.hdr HTTP/2 500 {}
PAGE A3.hdr HTTP/2 200 {'rfN': '8', 'rsN': '0', 'rsFail': '0', 'rsCapped': '0', 'rfFail': '0', 'rfCapped': '0', 'psHit': '289', 'psPut': '8', 'psBad': '0'}
HEADROOM B-after-A3.txt lines 131 first {"m":"headroom","build":"57ddc9015746-dirty-e43d4cb15-wooprimed","gc":false,"at":"headroom","iso":"a1b14y","rt":1,"wasmMiB":101.7,"runtimes":{"booted":1,"live":1,"collected":0,"finalizer":true,"currentMiB":101.7,"retired":0,"retiredMiB":0,"memLive":1,"memColle
HEADROOM C-before-D1.txt lines 255 first {"m":"headroom","build":"57ddc9015746-dirty-e43d4cb15-wooprimed","gc":false,"at":"headroom","iso":"e2iv0j","rt":0,"wasmMiB":null,"runtimes":{"booted":0,"live":0,"collected":0,"finalizer":true,"currentMiB":0,"retired":0,"retiredMiB":0,"memLive":0,"memCollected
HEADROOM D-after-D1.txt lines 107 first {"m":"headroom","build":"57ddc9015746-dirty-e43d4cb15-wooprimed","gc":false,"at":"headroom","iso":"iaf8ot","rt":1,"wasmMiB":97.8,"runtimes":{"booted":1,"live":1,"collected":0,"finalizer":true,"currentMiB":97.8,"retired":0,"retiredMiB":0,"memLive":1,"memCollect
PAGE D1.hdr HTTP/2 200 {'rfN': '0', 'rsN': '0', 'rsFail': '0', 'rsCapped': '0', 'rfFail': '0', 'rfCapped': '0', 'psHit': '264', 'psPut': '0', 'psBad': '0'}
```

mp1219-mem-on3:

```text
events 44
  ENTRY iso=i9v7n0 req=1 GET / isoStoreBytes=0 reads=0 rt=0 wasmMiB=None infl=0
  PACK-STORE {"m":"pack-store","handle":1,"obj":"php-0"}
  PERF / status? ps[Hit=0 Put=17 Bad=0] rfN=16 rsN=1 rt=1
  ENTRY iso=i9v7n0 req=2 GET / isoStoreBytes=0 reads=0 rt=1 wasmMiB=76.6 infl=8.2
  PERF / status? ps[Hit=1 Put=0 Bad=0] rfN=0 rsN=0 rt=1
  ENTRY iso=i9v7n0 req=3 GET /wp-admin/install.php isoStoreBytes=139761 reads=1 rt=1 wasmMiB=76.6 infl=8.3
  PERF /wp-admin/install.php status? ps[Hit=0 Put=1 Bad=0] rfN=0 rsN=1 rt=1
  ENTRY iso=i9v7n0 req=4 GET /favicon.ico isoStoreBytes=139761 reads=1 rt=1 wasmMiB=76.6 infl=8.3
  PERF /favicon.ico status? ps[Hit=0 Put=0 Bad=0] rfN=0 rsN=0 rt=1
  ENTRY iso=i9v7n0 req=5 GET /wp-admin/install.php isoStoreBytes=139761 reads=1 rt=1 wasmMiB=76.6 infl=8.3
  PERF /wp-admin/install.php status? ps[Hit=0 Put=0 Bad=0] rfN=0 rsN=0 rt=1
  ENTRY iso=i9v7n0 req=6 GET /robots.txt isoStoreBytes=139761 reads=1 rt=1 wasmMiB=76.6 infl=8.3
  PERF /robots.txt status? ps[Hit=0 Put=0 Bad=0] rfN=0 rsN=0 rt=1
  ENTRY iso=i9v7n0 req=7 GET /wp-admin/install.php isoStoreBytes=139761 reads=1 rt=1 wasmMiB=76.6 infl=8.3
  PERF /wp-admin/install.php status? ps[Hit=0 Put=0 Bad=0] rfN=0 rsN=0 rt=1
  ENTRY iso=i9v7n0 req=8 POST /_install isoStoreBytes=139761 reads=1 rt=1 wasmMiB=76.6 infl=8.3
  ENTRY iso=i9v7n0 req=9 POST /_activate isoStoreBytes=12280020 reads=25 rt=1 wasmMiB=89 infl=50.2
EV 22 GET / outcome=aborted status=None resets=0 caps=0 fatal=0 storeErr=0 firstReset=None exc=['evict for a new build (issue #35)']
  ENTRY iso=i9v7n0 req=10 GET / isoStoreBytes=42718171 reads=136 rt=1 wasmMiB=91.1 infl=90.4
EV 23 POST /_evict outcome=aborted status=None resets=0 caps=0 fatal=0 storeErr=0 firstReset=None exc=['evict for a new build (issue #35)']
  ENTRY iso=i9v7n0 req=11 POST /_evict isoStoreBytes=48717389 reads=151 rt=1 wasmMiB=91.1 infl=91.8
EV 24 POST /_evict outcome=exception status=500 resets=0 caps=0 fatal=0 storeErr=0 firstReset=None exc=['evict for a new build (issue #35)']
EV 25 GET / outcome=exception status=None resets=0 caps=0 fatal=0 storeErr=0 firstReset=None exc=['evict for a new build (issue #35)']
  ENTRY iso=i9v7n0 req=12 GET /shop/ isoStoreBytes=48717389 reads=151 rt=1 wasmMiB=91.1 infl=91.8
EV 30 GET /shop/?nocache=10466A2 outcome=ok status=500 resets=158 caps=4 fatal=1 storeErr=155 firstReset=(7, 'mem-probe', 'rf', False) exc=[]
  ENTRY iso=i9v7n0 req=13 GET /shop/ isoStoreBytes=48717389 reads=151 rt=1 wasmMiB=91.1 infl=91.8
  PACK-STORE {"m":"pack-store","handle":1,"obj":"php-0"}
  FIRST-STORE-ERR iso=i9v7n0 req=13 path=/shop/ kind=rf reqStoreBytes=22654153 reqStoreReads=68 isoStoreBytes=71371542 req[rfHit=67 rfPut=0 rfN=1 rsHit=1 rsPut=0 rsN=0 rfBytes=22623936] err=write: Durable Object's isolate exceeded its memory limit and was rese
  ENTRY iso=2ybxa1 req=1 GET /_frame isoStoreBytes=0 reads=0 rt=0 wasmMiB=None infl=0
  ENTRY iso=2ybxa1 req=2 GET /shop/ isoStoreBytes=0 reads=0 rt=0 wasmMiB=None infl=0
  PACK-STORE {"m":"pack-store","handle":1,"obj":"php-0"}
  PERF /shop/ status? ps[Hit=287 Put=11 Bad=0] rfN=11 rsN=0 rt=1
EV 35   outcome=exceededMemory status=None resets=1 caps=0 fatal=0 storeErr=0 firstReset=None exc=["Durable Object's isolate exceeded its memory limit and was reset."]
EV 36 GET /_headroom outcome=exceededMemory status=None resets=2 caps=0 fatal=0 storeErr=0 firstReset=None exc=["Durable Object's isolate exceeded its memory limit and was reset."]
  ENTRY iso=2ybxa1 req=3 GET /_headroom isoStoreBytes=69987476 reads=292 rt=1 wasmMiB=101.7 infl=133.1
EV 38 GET /_headroom outcome=exceededMemory status=None resets=2 caps=0 fatal=0 storeErr=0 firstReset=None exc=["Durable Object's isolate exceeded its memory limit and was reset."]
  ENTRY iso=xtgjtr req=1 GET /_headroom isoStoreBytes=0 reads=0 rt=0 wasmMiB=None infl=0
  ENTRY iso=1mukby req=1 GET /shop/ isoStoreBytes=0 reads=0 rt=0 wasmMiB=None infl=0
  PACK-STORE {"m":"pack-store","handle":1,"obj":"php-0"}
  PERF /shop/ status? ps[Hit=265 Put=0 Bad=0] rfN=0 rsN=0 rt=1
EV 42 GET /_headroom outcome=exceededMemory status=None resets=2 caps=0 fatal=0 storeErr=0 firstReset=None exc=["Durable Object's isolate exceeded its memory limit and was reset."]
  ENTRY iso=1mukby req=2 GET /_headroom isoStoreBytes=62408014 reads=265 rt=1 wasmMiB=97.8 infl=121.6
PAGE A1.hdr HTTP/2 503 {}
PAGE A2.hdr HTTP/2 500 {}
PAGE A3.hdr HTTP/2 200 {'rfN': '11', 'rsN': '0', 'rsFail': '0', 'rsCapped': '0', 'rfFail': '0', 'rfCapped': '0', 'psHit': '287', 'psPut': '11', 'psBad': '0'}
HEADROOM B-after-A3.txt lines 131 first {"m":"headroom","build":"57ddc9015746-dirty-e43d4cb15-wooprimed","gc":false,"at":"headroom","iso":"iqjjnp","rt":1,"wasmMiB":101.7,"runtimes":{"booted":1,"live":1,"collected":0,"finalizer":true,"currentMiB":101.7,"retired":0,"retiredMiB":0,"memLive":1,"memColle
HEADROOM C-before-D1.txt lines 255 first {"m":"headroom","build":"57ddc9015746-dirty-e43d4cb15-wooprimed","gc":false,"at":"headroom","iso":"g8ntyd","rt":0,"wasmMiB":null,"runtimes":{"booted":0,"live":0,"collected":0,"finalizer":true,"currentMiB":0,"retired":0,"retiredMiB":0,"memLive":0,"memCollected
HEADROOM D-after-D1.txt lines 139 first {"m":"headroom","build":"57ddc9015746-dirty-e43d4cb15-wooprimed","gc":false,"at":"headroom","iso":"22ka6z","rt":1,"wasmMiB":97.8,"runtimes":{"booted":1,"live":1,"collected":0,"finalizer":true,"currentMiB":97.8,"retired":0,"retiredMiB":0,"memLive":1,"memCollect
PAGE D1.hdr HTTP/2 200 {'rfN': '0', 'rsN': '0', 'rsFail': '0', 'rsCapped': '0', 'rfFail': '0', 'rfCapped': '0', 'psHit': '265', 'psPut': '0', 'psBad': '0'}
```

mp1219-mem-off1:

```text
events 50
  ENTRY iso=gv5867 req=1 GET / isoStoreBytes=0 reads=0 rt=0 wasmMiB=None infl=0
  PERF / status? ps[Hit=None Put=None Bad=None] rfN=16 rsN=1 rt=1
  ENTRY iso=gv5867 req=2 GET / isoStoreBytes=0 reads=0 rt=1 wasmMiB=76.6 infl=8.2
  PERF / status? ps[Hit=None Put=None Bad=None] rfN=1 rsN=0 rt=1
  ENTRY iso=gv5867 req=3 GET /wp-admin/install.php isoStoreBytes=0 reads=0 rt=1 wasmMiB=76.6 infl=8.3
  PERF /wp-admin/install.php status? ps[Hit=None Put=None Bad=None] rfN=0 rsN=1 rt=1
  ENTRY iso=gv5867 req=4 GET /favicon.ico isoStoreBytes=0 reads=0 rt=1 wasmMiB=76.6 infl=8.3
  PERF /favicon.ico status? ps[Hit=None Put=None Bad=None] rfN=0 rsN=0 rt=1
  ENTRY iso=gv5867 req=5 GET /wp-admin/install.php isoStoreBytes=0 reads=0 rt=1 wasmMiB=76.6 infl=8.3
  PERF /wp-admin/install.php status? ps[Hit=None Put=None Bad=None] rfN=0 rsN=0 rt=1
  ENTRY iso=gv5867 req=6 GET /robots.txt isoStoreBytes=0 reads=0 rt=1 wasmMiB=76.6 infl=8.3
  PERF /robots.txt status? ps[Hit=None Put=None Bad=None] rfN=0 rsN=0 rt=1
  ENTRY iso=gv5867 req=7 GET /wp-admin/install.php isoStoreBytes=0 reads=0 rt=1 wasmMiB=76.6 infl=8.3
  PERF /wp-admin/install.php status? ps[Hit=None Put=None Bad=None] rfN=0 rsN=0 rt=1
  ENTRY iso=gv5867 req=8 POST /_install isoStoreBytes=0 reads=0 rt=1 wasmMiB=76.6 infl=8.3
EV 21 POST /_activate?plugin=woocommerce/woocommerce.php outcome=ok status=500 resets=0 caps=4 fatal=0 storeErr=0 firstReset=None exc=[]
  ENTRY iso=gv5867 req=9 POST /_activate isoStoreBytes=0 reads=0 rt=1 wasmMiB=89 infl=50.2
EV 23 POST /_activate?plugin=woocommerce/woocommerce.php outcome=ok status=500 resets=0 caps=4 fatal=1 storeErr=0 firstReset=None exc=[]
  ENTRY iso=gv5867 req=10 POST /_activate isoStoreBytes=0 reads=0 rt=1 wasmMiB=None infl=62.6
  ENTRY iso=s5w2if req=1 POST /_activate isoStoreBytes=0 reads=0 rt=0 wasmMiB=None infl=0
EV 26 GET / outcome=ok status=503 resets=0 caps=12 fatal=0 storeErr=0 firstReset=None exc=[]
  ENTRY iso=s5w2if req=2 GET / isoStoreBytes=0 reads=0 rt=1 wasmMiB=74.5 infl=2.3
EV 30 POST /_activate?plugin=woocommerce/woocommerce.php outcome=ok status=500 resets=0 caps=4 fatal=1 storeErr=0 firstReset=None exc=[]
  ENTRY iso=iafk0v req=1 POST /_activate isoStoreBytes=0 reads=0 rt=0 wasmMiB=None infl=0
EV 31   outcome=exception status=None resets=3 caps=0 fatal=0 storeErr=0 firstReset=(2, None, None, False) exc=["Durable Object's isolate exceeded its memory limit and was reset."]
EV 32 POST /_evict outcome=aborted status=None resets=0 caps=0 fatal=0 storeErr=0 firstReset=None exc=['evict for a new build (issue #35)']
  ENTRY iso=mwunhl req=1 POST /_evict isoStoreBytes=0 reads=0 rt=0 wasmMiB=None infl=0
EV 33 POST /_evict outcome=exception status=500 resets=0 caps=0 fatal=0 storeErr=0 firstReset=None exc=['evict for a new build (issue #35)']
  ENTRY iso=mwunhl req=2 GET /shop/ isoStoreBytes=0 reads=0 rt=0 wasmMiB=None infl=0
  PERF /shop/ status? ps[Hit=None Put=None Bad=None] rfN=48 rsN=2 rt=1
  ENTRY iso=mwunhl req=3 GET /shop/ isoStoreBytes=0 reads=0 rt=1 wasmMiB=86.9 infl=79.9
  PERF /shop/ status? ps[Hit=None Put=None Bad=None] rfN=2 rsN=1 rt=1
  ENTRY iso=mwunhl req=4 GET /shop/ isoStoreBytes=0 reads=0 rt=1 wasmMiB=86.9 infl=80.6
  PERF /shop/ status? ps[Hit=None Put=None Bad=None] rfN=0 rsN=1 rt=1
EV 42 GET /_headroom outcome=exceededMemory status=None resets=2 caps=0 fatal=0 storeErr=0 firstReset=None exc=["Durable Object's isolate exceeded its memory limit and was reset."]
  ENTRY iso=mwunhl req=5 GET /_headroom isoStoreBytes=0 reads=0 rt=1 wasmMiB=86.9 infl=80.7
EV 44 GET /_headroom outcome=exceededMemory status=None resets=2 caps=0 fatal=0 storeErr=0 firstReset=None exc=["Durable Object's isolate exceeded its memory limit and was reset."]
  ENTRY iso=j6nuyi req=1 GET /_headroom isoStoreBytes=0 reads=0 rt=0 wasmMiB=None infl=0
  ENTRY iso=evyp3t req=1 GET /shop/ isoStoreBytes=0 reads=0 rt=0 wasmMiB=None infl=0
  PERF /shop/ status? ps[Hit=None Put=None Bad=None] rfN=48 rsN=2 rt=1
EV 48 GET /_headroom outcome=exceededMemory status=None resets=2 caps=0 fatal=0 storeErr=0 firstReset=None exc=["Durable Object's isolate exceeded its memory limit and was reset."]
  ENTRY iso=evyp3t req=2 GET /_headroom isoStoreBytes=0 reads=0 rt=1 wasmMiB=86.9 infl=73.4
PAGE A1.hdr HTTP/2 404 {'rfN': '48', 'rsN': '2', 'rsFail': '0', 'rsCapped': '0', 'rfFail': '0', 'rfCapped': '0'}
PAGE A2.hdr HTTP/2 404 {'rsN': '1', 'rsFail': '0', 'rsCapped': '0', 'rfN': '2', 'rfFail': '0', 'rfCapped': '0'}
PAGE A3.hdr HTTP/2 404 {'rsN': '1', 'rsFail': '0', 'rsCapped': '0', 'rfN': '0', 'rfFail': '0', 'rfCapped': '0'}
HEADROOM B-after-A3.txt lines 133 first {"m":"headroom","build":"57ddc9015746-dirty-e43d4cb15-wooprimed","gc":false,"at":"headroom","iso":"w1qow9","rt":1,"wasmMiB":86.9,"runtimes":{"booted":1,"live":1,"collected":0,"finalizer":true,"currentMiB":86.9,"retired":0,"retiredMiB":0,"memLive":1,"memCollect
HEADROOM C-before-D1.txt lines 257 first {"m":"headroom","build":"57ddc9015746-dirty-e43d4cb15-wooprimed","gc":false,"at":"headroom","iso":"3km25i","rt":0,"wasmMiB":null,"runtimes":{"booted":0,"live":0,"collected":0,"finalizer":true,"currentMiB":0,"retired":0,"retiredMiB":0,"memLive":0,"memCollected
HEADROOM D-after-D1.txt lines 156 first {"m":"headroom","build":"57ddc9015746-dirty-e43d4cb15-wooprimed","gc":false,"at":"headroom","iso":"u6p9tr","rt":1,"wasmMiB":86.9,"runtimes":{"booted":1,"live":1,"collected":0,"finalizer":true,"currentMiB":86.9,"retired":0,"retiredMiB":0,"memLive":1,"memCollect
PAGE D1.hdr HTTP/2 404 {'rfN': '48', 'rsN': '2', 'rsFail': '0', 'rsCapped': '0', 'rfFail': '0', 'rfCapped': '0'}
```

mp1219-mem-off2:

```text
events 41
  ENTRY iso=j9xkza req=1 GET / isoStoreBytes=0 reads=0 rt=0 wasmMiB=None infl=0
  PERF / status? ps[Hit=None Put=None Bad=None] rfN=16 rsN=1 rt=1
  ENTRY iso=j9xkza req=2 GET / isoStoreBytes=0 reads=0 rt=1 wasmMiB=76.6 infl=8.2
  PERF / status? ps[Hit=None Put=None Bad=None] rfN=1 rsN=0 rt=1
  ENTRY iso=j9xkza req=3 GET /wp-admin/install.php isoStoreBytes=0 reads=0 rt=1 wasmMiB=76.6 infl=8.3
  PERF /wp-admin/install.php status? ps[Hit=None Put=None Bad=None] rfN=0 rsN=1 rt=1
  ENTRY iso=j9xkza req=4 GET /favicon.ico isoStoreBytes=0 reads=0 rt=1 wasmMiB=76.6 infl=8.3
  PERF /favicon.ico status? ps[Hit=None Put=None Bad=None] rfN=0 rsN=0 rt=1
  ENTRY iso=j9xkza req=5 GET /wp-admin/install.php isoStoreBytes=0 reads=0 rt=1 wasmMiB=76.6 infl=8.3
  PERF /wp-admin/install.php status? ps[Hit=None Put=None Bad=None] rfN=0 rsN=0 rt=1
  ENTRY iso=j9xkza req=6 GET /robots.txt isoStoreBytes=0 reads=0 rt=1 wasmMiB=76.6 infl=8.3
  PERF /robots.txt status? ps[Hit=None Put=None Bad=None] rfN=0 rsN=0 rt=1
  ENTRY iso=j9xkza req=7 GET /wp-admin/install.php isoStoreBytes=0 reads=0 rt=1 wasmMiB=76.6 infl=8.3
  PERF /wp-admin/install.php status? ps[Hit=None Put=None Bad=None] rfN=0 rsN=0 rt=1
EV 18 POST /_install outcome=ok status=200 resets=0 caps=2 fatal=2 storeErr=0 firstReset=None exc=[]
  ENTRY iso=j9xkza req=8 POST /_install isoStoreBytes=0 reads=0 rt=1 wasmMiB=76.6 infl=8.3
EV 20 POST /_evict outcome=aborted status=None resets=0 caps=0 fatal=0 storeErr=0 firstReset=None exc=['evict for a new build (issue #35)']
  ENTRY iso=j9xkza req=9 POST /_evict isoStoreBytes=0 reads=0 rt=1 wasmMiB=89 infl=49.4
EV 21 POST /_evict outcome=exception status=500 resets=0 caps=0 fatal=0 storeErr=0 firstReset=None exc=['evict for a new build (issue #35)']
EV 22 GET /shop/?nocache=19998A1 outcome=ok status=500 resets=2 caps=0 fatal=0 storeErr=0 firstReset=(3, 'frame-stranded', None, False) exc=[]
  ENTRY iso=j9xkza req=10 GET /shop/ isoStoreBytes=0 reads=0 rt=1 wasmMiB=None infl=49.4
  ENTRY iso=7xy7ys req=1 GET /_frame isoStoreBytes=0 reads=0 rt=0 wasmMiB=None infl=0
  ENTRY iso=7xy7ys req=2 GET /shop/ isoStoreBytes=0 reads=0 rt=0 wasmMiB=None infl=0
  ENTRY iso=7xy7ys req=3 GET / isoStoreBytes=0 reads=0 rt=1 wasmMiB=80.7 infl=23.8
  PERF /shop/ status? ps[Hit=None Put=None Bad=None] rfN=47 rsN=2 rt=1
  PERF / status? ps[Hit=None Put=None Bad=None] rfN=21 rsN=1 rt=1
  ENTRY iso=7xy7ys req=4 GET /shop/ isoStoreBytes=0 reads=0 rt=1 wasmMiB=89 infl=90.5
  PERF /shop/ status? ps[Hit=None Put=None Bad=None] rfN=0 rsN=1 rt=1
EV 32 GET /_headroom outcome=exceededMemory status=None resets=2 caps=0 fatal=0 storeErr=0 firstReset=None exc=["Durable Object's isolate exceeded its memory limit and was reset."]
  ENTRY iso=7xy7ys req=5 GET /_headroom isoStoreBytes=0 reads=0 rt=1 wasmMiB=89 infl=90.6
EV 34 GET /_headroom outcome=exceededMemory status=None resets=2 caps=0 fatal=0 storeErr=0 firstReset=None exc=["Durable Object's isolate exceeded its memory limit and was reset."]
  ENTRY iso=b4lat5 req=1 GET /_headroom isoStoreBytes=0 reads=0 rt=0 wasmMiB=None infl=0
  ENTRY iso=0c5usg req=1 GET /shop/ isoStoreBytes=0 reads=0 rt=1 wasmMiB=82.8 infl=37.4
  PERF /shop/ status? ps[Hit=None Put=None Bad=None] rfN=32 rsN=1 rt=1
EV 39 GET /_headroom outcome=exceededMemory status=None resets=2 caps=0 fatal=0 storeErr=0 firstReset=None exc=["Durable Object's isolate exceeded its memory limit and was reset."]
  ENTRY iso=0c5usg req=2 GET /_headroom isoStoreBytes=0 reads=0 rt=1 wasmMiB=86.9 infl=75.7
PAGE A1.hdr HTTP/2 500 {}
PAGE A2.hdr HTTP/2 404 {'rfN': '47', 'rsN': '2', 'rsFail': '0', 'rsCapped': '0', 'rfFail': '0', 'rfCapped': '0'}
PAGE A3.hdr HTTP/2 404 {'rsN': '1', 'rsFail': '0', 'rsCapped': '0', 'rfN': '0', 'rfFail': '0', 'rfCapped': '0'}
HEADROOM B-after-A3.txt lines 142 first {"m":"headroom","build":"57ddc9015746-dirty-e43d4cb15-wooprimed","gc":false,"at":"headroom","iso":"pfr0nz","rt":1,"wasmMiB":89,"runtimes":{"booted":1,"live":1,"collected":0,"finalizer":true,"currentMiB":89,"retired":0,"retiredMiB":0,"memLive":1,"memCollected":
HEADROOM C-before-D1.txt lines 257 first {"m":"headroom","build":"57ddc9015746-dirty-e43d4cb15-wooprimed","gc":false,"at":"headroom","iso":"svmn6w","rt":0,"wasmMiB":null,"runtimes":{"booted":0,"live":0,"collected":0,"finalizer":true,"currentMiB":0,"retired":0,"retiredMiB":0,"memLive":0,"memCollected
HEADROOM D-after-D1.txt lines 136 first {"m":"headroom","build":"57ddc9015746-dirty-e43d4cb15-wooprimed","gc":false,"at":"headroom","iso":"pk6n1d","rt":1,"wasmMiB":86.9,"runtimes":{"booted":1,"live":1,"collected":0,"finalizer":true,"currentMiB":86.9,"retired":0,"retiredMiB":0,"memLive":1,"memCollect
PAGE D1.hdr HTTP/2 404 {'rsN': '1', 'rsFail': '0', 'rsCapped': '0', 'rfN': '32', 'rfFail': '0', 'rfCapped': '0'}
```

mp1219-mem-off3:

```text
events 46
  ENTRY iso=fc8n3y req=2 GET / isoStoreBytes=0 reads=0 rt=1 wasmMiB=76.6 infl=8.2
  PERF / status? ps[Hit=None Put=None Bad=None] rfN=1 rsN=0 rt=1
  ENTRY iso=fc8n3y req=3 GET /wp-admin/install.php isoStoreBytes=0 reads=0 rt=1 wasmMiB=76.6 infl=8.3
  PERF /wp-admin/install.php status? ps[Hit=None Put=None Bad=None] rfN=0 rsN=1 rt=1
  ENTRY iso=fc8n3y req=4 GET /favicon.ico isoStoreBytes=0 reads=0 rt=1 wasmMiB=76.6 infl=8.3
  PERF /favicon.ico status? ps[Hit=None Put=None Bad=None] rfN=0 rsN=0 rt=1
  ENTRY iso=fc8n3y req=5 GET /wp-admin/install.php isoStoreBytes=0 reads=0 rt=1 wasmMiB=76.6 infl=8.3
  PERF /wp-admin/install.php status? ps[Hit=None Put=None Bad=None] rfN=0 rsN=0 rt=1
  ENTRY iso=fc8n3y req=6 GET /robots.txt isoStoreBytes=0 reads=0 rt=1 wasmMiB=76.6 infl=8.3
  PERF /robots.txt status? ps[Hit=None Put=None Bad=None] rfN=0 rsN=0 rt=1
  ENTRY iso=fc8n3y req=7 GET /wp-admin/install.php isoStoreBytes=0 reads=0 rt=1 wasmMiB=76.6 infl=8.3
  PERF /wp-admin/install.php status? ps[Hit=None Put=None Bad=None] rfN=0 rsN=0 rt=1
EV 16 POST /_install outcome=ok status=200 resets=0 caps=2 fatal=0 storeErr=0 firstReset=None exc=[]
  ENTRY iso=fc8n3y req=8 POST /_install isoStoreBytes=0 reads=0 rt=1 wasmMiB=76.6 infl=8.3
EV 18 POST /_activate?plugin=woocommerce/woocommerce.php outcome=ok status=500 resets=0 caps=4 fatal=0 storeErr=0 firstReset=None exc=[]
  ENTRY iso=fc8n3y req=9 POST /_activate isoStoreBytes=0 reads=0 rt=1 wasmMiB=89 infl=50.1
EV 19 POST /_activate?plugin=woocommerce/woocommerce.php outcome=ok status=500 resets=0 caps=4 fatal=1 storeErr=0 firstReset=None exc=[]
  ENTRY iso=fc8n3y req=10 POST /_activate isoStoreBytes=0 reads=0 rt=1 wasmMiB=None infl=62.3
  ENTRY iso=t2maom req=1 GET / isoStoreBytes=0 reads=0 rt=0 wasmMiB=None infl=0
  PERF / status? ps[Hit=None Put=None Bad=None] rfN=48 rsN=2 rt=1
EV 24 POST /_activate?plugin=woocommerce/woocommerce.php outcome=ok status=500 resets=0 caps=4 fatal=0 storeErr=0 firstReset=None exc=[]
  ENTRY iso=t2maom req=2 POST /_activate isoStoreBytes=0 reads=0 rt=1 wasmMiB=88.9 infl=83.8
EV 27 POST /_activate?plugin=woocommerce/woocommerce.php outcome=ok status=500 resets=0 caps=2 fatal=1 storeErr=0 firstReset=None exc=[]
  ENTRY iso=t2maom req=3 POST /_activate isoStoreBytes=0 reads=0 rt=1 wasmMiB=None infl=99.5
EV 29 POST /_evict outcome=aborted status=None resets=0 caps=0 fatal=0 storeErr=0 firstReset=None exc=['evict for a new build (issue #35)']
  ENTRY iso=yp12jf req=1 POST /_evict isoStoreBytes=0 reads=0 rt=1 wasmMiB=82.8 infl=37.5
EV 30 POST /_evict outcome=exception status=500 resets=0 caps=0 fatal=0 storeErr=0 firstReset=None exc=['evict for a new build (issue #35)']
  ENTRY iso=yp12jf req=2 GET /shop/ isoStoreBytes=0 reads=0 rt=1 wasmMiB=None infl=37.5
  PERF /shop/ status? ps[Hit=None Put=None Bad=None] rfN=46 rsN=2 rt=2
  ENTRY iso=jaqo1r req=1 GET /shop/ isoStoreBytes=0 reads=0 rt=0 wasmMiB=None infl=0
  PERF /shop/ status? ps[Hit=None Put=None Bad=None] rfN=48 rsN=2 rt=1
  ENTRY iso=jaqo1r req=2 GET /shop/ isoStoreBytes=0 reads=0 rt=1 wasmMiB=86.9 infl=73.4
  PERF /shop/ status? ps[Hit=None Put=None Bad=None] rfN=2 rsN=1 rt=1
EV 37 GET /_headroom outcome=exceededMemory status=None resets=2 caps=0 fatal=0 storeErr=0 firstReset=None exc=["Durable Object's isolate exceeded its memory limit and was reset."]
  ENTRY iso=jaqo1r req=3 GET /_headroom isoStoreBytes=0 reads=0 rt=1 wasmMiB=86.9 infl=74.2
EV 39 GET /_headroom outcome=exceededMemory status=None resets=2 caps=0 fatal=0 storeErr=0 firstReset=None exc=["Durable Object's isolate exceeded its memory limit and was reset."]
  ENTRY iso=ufb65h req=1 GET /_headroom isoStoreBytes=0 reads=0 rt=0 wasmMiB=None infl=0
  ENTRY iso=83o8tx req=1 GET /shop/ isoStoreBytes=0 reads=0 rt=0 wasmMiB=None infl=0
  PERF /shop/ status? ps[Hit=None Put=None Bad=None] rfN=48 rsN=2 rt=1
EV 43 GET /_headroom outcome=exceededMemory status=None resets=2 caps=0 fatal=0 storeErr=0 firstReset=None exc=["Durable Object's isolate exceeded its memory limit and was reset."]
  ENTRY iso=83o8tx req=2 GET /_headroom isoStoreBytes=0 reads=0 rt=1 wasmMiB=86.9 infl=73.4
PAGE A1.hdr HTTP/2 404 {'rfN': '46', 'rsN': '2', 'rsFail': '0', 'rsCapped': '0', 'rfFail': '0', 'rfCapped': '0'}
PAGE A2.hdr HTTP/2 404 {'rfN': '48', 'rsN': '2', 'rsFail': '0', 'rsCapped': '0', 'rfFail': '0', 'rfCapped': '0'}
PAGE A3.hdr HTTP/2 404 {'rsN': '1', 'rsFail': '0', 'rsCapped': '0', 'rfN': '2', 'rfFail': '0', 'rfCapped': '0'}
HEADROOM B-after-A3.txt lines 153 first {"m":"headroom","build":"57ddc9015746-dirty-e43d4cb15-wooprimed","gc":false,"at":"headroom","iso":"pxbc1o","rt":1,"wasmMiB":86.9,"runtimes":{"booted":1,"live":1,"collected":0,"finalizer":true,"currentMiB":86.9,"retired":0,"retiredMiB":0,"memLive":1,"memCollect
HEADROOM C-before-D1.txt lines 257 first {"m":"headroom","build":"57ddc9015746-dirty-e43d4cb15-wooprimed","gc":false,"at":"headroom","iso":"3o93nd","rt":0,"wasmMiB":null,"runtimes":{"booted":0,"live":0,"collected":0,"finalizer":true,"currentMiB":0,"retired":0,"retiredMiB":0,"memLive":0,"memCollected
HEADROOM D-after-D1.txt lines 155 first {"m":"headroom","build":"57ddc9015746-dirty-e43d4cb15-wooprimed","gc":false,"at":"headroom","iso":"ivkr6a","rt":1,"wasmMiB":86.9,"runtimes":{"booted":1,"live":1,"collected":0,"finalizer":true,"currentMiB":86.9,"retired":0,"retiredMiB":0,"memLive":1,"memCollect
PAGE D1.hdr HTTP/2 404 {'rfN': '48', 'rsN': '2', 'rsFail': '0', 'rsCapped': '0', 'rfFail': '0', 'rfCapped': '0'}
```
