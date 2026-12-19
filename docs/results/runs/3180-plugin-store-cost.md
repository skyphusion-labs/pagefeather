## #3180 plugin store: the runtime cost of Rank Math in the isolate (sprint mp1219)

Run 2026-12-19 UTC on a local workerd. No Cloudflare account was used. The build is a worktree of the #2779 prototype commit `255b83932d8836e671a94dc77d9d25a8cb1384bf` (build id `255b83932d88-e43d4cb15`, `WOO=0`, empty OPcache pack). The full design comparison is the [#3180 comment](https://github.com/skyphusion-labs/pagefeather/issues/3180#issuecomment-7865858027). #458 stays in effect.

This is not production headroom. WooCommerce was not active, the OPcache pack was not primed, and the JavaScript heap cannot be read in Workers (`process.memoryUsage` is a stub).

| Id | Plan | Date (UTC) | Wrangler | Command | Result |
| --- | --- | --- | --- | --- | --- |
| #3180 plugin store runtime cost | local workerd only | 2026-12-19 | 4.107.0 | In a worktree of `255b8393`: `PLUGIN_SQLITE_PROBE=on WOO=0 ./build.sh`, then a fixed request sequence with `DEV_VARS='CODE_LOCK:off PLUGIN_SQLITE_PROBE:on HEAP_PROBE:on MEM_LEDGER:on'` on a site with Rank Math 1.0.285 active and on a site with no plugin. Readings come from `x-perf` and `/_heap`. | Rank Math active against none: 88 more scripts compiled on the cold request, OPcache +1.69 MiB, memfs +3.3 MiB. After the sequence: WASM 73.13 against 70.94 MiB (+2.2), OPcache +2.12 MiB, memfs +4.1 MiB. Peak request WASM 73 against 71 MiB. The install request itself peaked at 81 MiB WASM. No WooCommerce-active run and no primed pack. Cold-boot time was not separable on a loaded box. |
