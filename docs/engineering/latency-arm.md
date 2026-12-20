# The latency arm of a conformance round (#2996)

The arm adds latency numbers to a conformance round. It is an arm of four existing jobs (`p-approach-a`, `p-paid-dosql`, `w-kind-a`, `w-b-dosql`), never a job of its own and never part of the upgrade or import jobs. The rules come from the threat model TM-LT1218 (epic #2998). The tests are `tests/conformance/round/latency_test.py` and `tests/conformance/latency_arm_test.py`; each test that answers a MUST has `MUST n:` in its name.

## What the arm sends

After the last suite arm, on one site the job added (see the next section), `tests/conformance/latency_arm.py` runs six steps one after the other: three routes, each with 1 client and 100 clients, 60 s per step (360 s of load). Each step is one run of `tests/load/load.py` with a fixed profile. Every request is an anonymous GET; which pages depends on the tier (next section).

| Route | load.py mode | What it sends |
| --- | --- | --- |
| `browse` | `cached-sbjs` | no query buster, plus the order attribution cookies a real browser sends; a cache that varies on the Cookie header misses |
| `cached` | `cached` | no query buster, no cookie; the page cache may answer |
| `uncached` | `nocache` | a unique `?nocache=` on every request; the page cache is bypassed and the request reaches PHP and the database |

The profile has no login, no POST, no cart, no checkout and no admin page (`SETUP=0 BUYERS=0 ADMINS=0 CLEANUP=0`, `ERRLOG` unset). Each step stops at 30000 started requests (`MAX_REQUESTS`) or at its seconds, whichever comes first. `load.py` follows no redirect. The ceiling counts the profile's own requests. It does not count the products read (1 request, on the `WOO=1` path) or the `resolve_plain` hops before each `load.py` run (30 at most); those are small and are outside `MAX_REQUESTS`. `load.py` also refuses a product permalink whose path does not start with `/`, and `req()` refuses any URL whose host and port are not those of the target.

The target is built from the site name this job added and the workers subdomain, then held to one regex (`https://<label>.<subdomain>.workers.dev`, first label the site). The child process has a clean environment: the target, the fixed profile and PATH.

## Which site and which pages each tier measures

The arm ALWAYS measures the STORE site (`SITE_STORE`, `<SITE_TAG>d`, the sample store) and never a compatibility site (the wp, wc and wc-api sites; pagefeather#3555: baseline compatibility checks are not latency checks). A job that names `latency` therefore always adds the store site and loads its store, whatever else its ARMS name. The arm always sets `WOO` for `load.py` (`0` or `1`, never unset, so the site never decides): `box-job.sh` sets `WOO=1` when the job's tier runs a `wc` suite (WooCommerce supported: the shop pages are measured) and `WOO=0` otherwise (plain pages). That word picks the page set only, never the site. If the store site was not added or its store is not ready, the arm runs nothing (the cells read `ARM_NOT_RUN`); it never falls back to another site, which would be other pages under the same tier name. A store failure is a STORE code (exit 26) and never touches the wc row.

| Tier | Site | WOO | Pages (anonymous GET) |
| --- | --- | --- | --- |
| `p-approach-a` | `SITE_STORE` (the sample store) | 1 | home page, shop page, one product page (a purchasable product that is in stock and has no stock limit) |
| `w-kind-a` | `SITE_STORE` (the sample store) | 1 | the same three pages |
| `p-paid-dosql` | `SITE_STORE` (the sample store) | 0 | plain WordPress pages: `/`, `/?p=1`, `/?page_id=2`, `/?s=hello`, `/?cat=1`, `/?feed=rss2` |
| `w-b-dosql` | `SITE_STORE` (the sample store) | 0 | the same six plain pages |

The arm runs after the store arms on a store that nothing else has touched except serial and cache when the job names them, so every tier is measured on the same kind of site.

The two `WOO=1` tiers need a product the Store API lists as purchasable; if the site has none, `load.py` ends and all six cells read `ARM_FAILED` (an honest "not measured", not a number). The pinned sample store has none, so a job whose ARMS name `wc` and `latency` runs the load tool's own `SETUP=1` prep ONCE on the store site first (`latency_store_prep` in `box-job.sh`, after the db update, serial and cache; 5 Load Mug products, cash on delivery on, coming soon off), then asks `products()` how many qualify. A failed prep, or a readback of 0, is a STORE failure (exit 26, the wp and wc rows stand) with its own short line, and the latency arm does not run. The arm itself still runs `SETUP=0`. The `WOO=0` tiers ask the Store API nothing.

## Which pages are measured, and the 4xx of each (#3318)

The suite arms run first and can delete content (the wp suite deletes posts and pages). A fixed page that is gone answers 404, and that 404 is the suite's, not the site's. So the plain profile (`WOO=0`) asks each of its six pages once before the load, after `resolve_plain` has followed the redirects (`PLAIN_PROBE=1`, set by the arm). A page whose settled answer is not 2xx is dropped from the profile, and `load.py` prints one `plain-probe` line that names it with the status it gave. If no page answers 2xx, nothing is measured and the cells read `ARM_FAILED`; the dropped pages are still named. The WooCommerce pages (`WOO=1`) are not probed (the arm refuses a store with no product already).

Every page has a fixed label, a constant of the repo, never text from the site: `home`, `p1` (`/?p=1`), `page2` (`/?page_id=2`), `search`, `cat`, `feed`, and for the store `home`, `shop`, `product` (`PATH_LABELS` in `round/latency.py`; a test compares it with `load.py`). `load.py` counts the 4xx answers of each label (`p4xx` in a step). A step whose per-label counts do not add up to its 4xx column is not a cell.

## What ships and what COLLECT does

The box ships one file, `latency.txt`, 4 KiB at most: one `cell <route> <clients> <p50 ms> <p95 ms> <requests> <4xx> <5xx> <timeouts>` line per measured cell at most one `p4xx <label> <count>` line per page (the 4xx answers of that page over the measured cells), at most one `drop <label> <status or EXC>` line per page the profile left out, and at most one `state ARM_TIMEOUT` or `state ARM_FAILED` line. A label named twice, a label that is not in the closed list, or more 4xx named by page than the cells count refuses the whole file (code `PARSE` for every cell). `round/latency.py` reads it after the output scan released it, one fullmatch regex per line. "Timeouts" counts requests that got no answer (a timeout or a broken connection).

A cell with no valid numbers reads `not measured` with a code (`ARM_NOT_RUN`, `ARM_TIMEOUT`, `ARM_FAILED`, `LOW_SAMPLE`, `PARSE`, `SCAN_HOLD`, `DEADLINE`). The page lines go into the stored verdict of the box (`paths`); the run file form does not carry them yet (follow-up issue). COLLECT writes `docs/results/latency/<tag>.md` in the row form of `docs/engineering/latency-rows.md` whenever the round carried the arm. The results PR creates that file (create only: the path must be absent at the head of `main`, and the commit has no `sha`).

## Failure channel and time

The arm never calls `jobfail`. A failed or killed arm leaves a `state` line in `latency.txt`; the suite verdict of the box is the same with and without the arm. The bound is 900 s, written in three places that a test compares: `kinds.ARM_BOUND_S["latency"]`, the `XTRA` term of the budget in `box-job.sh` (and `preflight.py`), and the `tmo -k 30 900` around the arm.

The worst case of one round is 4 jobs x 3 routes x 2 levels x 30000 requests; that number is `kinds.LATENCY_ROUND_REQ_MAX`.
