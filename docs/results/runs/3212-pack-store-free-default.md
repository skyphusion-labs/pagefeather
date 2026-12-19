## PACK_STORE default on Workers Free, live (#3212)

| Id | Plan | Date (UTC) | Wrangler | Command | Result |
| --- | --- | --- | --- | --- | --- |
| #3212 default on Free | Workers Free (account test2) | 2026-12-19 | 4.107.0 (the pin, deploy/tools/package.json:6, run by deploy/wr) | `VARIANT=b-dosql MEDIA=1 BENCH=0 WOO_ACTIVE=1 NAME=mp1219-dflt ./deploy/deploy.sh` (PACK_STORE unset), from PR #3216 head 54348189 | plan probe: Free (code 100328, nothing made); printed `PACK_STORE default: on, because the plan is Workers Free`; WooCommerce active on try 1; binding `PACK_STORE` read back from the settings API: `on` |
| #3212 operator off | Workers Free | 2026-12-19 | 4.107.0 (the pin, deploy/tools/package.json:6, run by deploy/wr) | the same with `PACK_STORE=off NAME=mp1219-optout` | printed `PACK_STORE=off: set by the operator, so the plan is not probed`; no probe call; binding reads `off`; WooCommerce did not activate in 4 of 4 tries (`Cannot load the body of ... Manifest_Reader::__construct()`), deploy exit 1, as pagefeather#3196 measured with the store off |
| #3212 bogus value | Workers Free | 2026-12-19 | 4.107.0 (the pin, deploy/tools/package.json:6, run by deploy/wr) | `PACK_STORE=bogus NAME=mp1219-bogus` | exit 2, `PACK_STORE must be on, off or unset, not bogus`; the Worker and bucket lists were empty before and after |

Cold `/shop/` pages on the three default sites (each `POST /_evict`, 12 s, then `GET /shop/?nocache=N`, `x-perf` read with the spike token). `rf` and `rs` are remote and site fetches; `ps` are store hit, put and bad.

| Site | Page | HTTP | rf | rs | psHit | psPut | psBad |
| --- | --- | --- | --- | --- | --- | --- | --- |
| mp1219-dflt | 1 | 200 | 43 | 1 | 0 | 0 | 88 |
| mp1219-dflt | 2 | 200 | 2 | 0 | 264 | 2 | 0 |
| mp1219-dflt | 3 | 200 | 0 | 0 | 266 | 0 | 0 |
| mp1219-dflt | 4, 5, 6 | 200 | 0 | 0 | 267 | 0 | 0 |
| mp1219-dflt2 | 1 | 503 after 46.7 s | no x-perf | | | | |
| mp1219-dflt2 | 2 | 500 after 7.8 s | no x-perf | | | | |
| mp1219-dflt2 | 3 | 200 | 9 | 0 | 265 | 9 | 0 |
| mp1219-dflt2 | 4, 5, 6, 7 | 200 | 0 | 0 | 263, 263, 65, 263 | 0 | 0 |
| mp1219-dflt3 | 1 | 200 | 2 | 0 | 40 | 2 | 0 |
| mp1219-dflt3 | 2, 3 | 200 | 0 | 0 | 267 | 0 | 0 |

No page counted more than 44 fetches (rf plus rs), under the Free cap of 50; no `rfFail`, no `rsFail`, and no "Too many subrequests" line in the three `wrangler tail` captures (mp1219-dflt pages 4 to 6, mp1219-dflt2 pages 4 to 7, mp1219-dflt3 pages 1 to 3). The failed pages of mp1219-dflt2 were not tailed.

### Not clean: the first pages after a fresh deploy
Two of three default sites had trouble on their first cold `/shop/` page: mp1219-dflt answered 200 but with `psBad` 88 (stored packs failed their check and were fetched again, 43 fetches); mp1219-dflt2 answered 503 and then 500 before it settled. I did not keep the body or a tail of those requests, so I cannot say whether the store caused them or a fresh Free deploy does, and I did not run the same sequence with the store off (the off site never activates WooCommerce, so it has no `/shop/` to compare). Every later page on all three sites was 200 with `psBad` 0. pagefeather#3196 saw no such page on two sites. Treat this as an open question for the default, not a pass.

### Limits
- Paid and unknown-plan defaults are covered by unit tests only (`deploy/tests/plan-check-test.sh`); there is no Paid test account outside conformance.
- Free is detected by the one probe upload (Cloudflare code 100328); I did not test a plan-read failure live.
- Durable Object rows were not measured (see pagefeather#3196).
- Wall times are from one laptop and one colo.
- Teardown with `destroy.sh` (`DESTROY_MEDIA=1`) for mp1219-dflt, -dflt2, -dflt3, -optout: each Worker and each `-media` bucket read back 404, and the Worker and bucket lists were empty.
