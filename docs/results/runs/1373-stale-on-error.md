## Stale guest copy on a forced 500 or throw (#1373): not measured on `b-dosql`

The question: does `stale-if-error=0` on the stored guest page stop the edge from giving that copy to a cart request when the Worker answers 500 or throws? The run first had to show a forced cart request getting the copy without the directive. No forced cart request got it, so the run stopped. Guests did get the stale copy (control D). **The effect of `stale-if-error=0` is not measured, and this is not a "safe" result.** Full report: [the issue comment](https://github.com/skyphusion-labs/pagefeather/issues/1373#issuecomment-7943864023).

| Id | Plan | Date (UTC) | Wrangler | Command | Result |
| --- | --- | --- | --- | --- | --- |
| #1373 arm A, no directive | Workers Free (account teststrummer `a35944b9`, workers.dev) | 2026-12-22 | 4.107.0 | branch `strummer/1373-probe-sie` at `cfe0f8c8` (a probe, not for merge); `NAME=pf1373p VARIANT=b-dosql MEDIA=0 BENCH=0 PACK_STORE=on PAGE_CACHE_TTL=10 FORCE_ERROR=on ./deploy/deploy.sh`, then `docs/results-raw/1373-stale-on-error/run.py A quick` and `run.py A one650` | **NOT MEASURED**: no forced cart request got the stored copy (13 of 13 cases got our own 500 or error 1101), so there was no positive control. Guests did get the stale copy (control D) |

### Cart-cookie cases

Each case had its own URL. A second guest GET repeated the stamp of the first. The stored copy carried `max-age=10, stale-while-revalidate=600`.

| Age of the copy | Forced | Cases | Answer to the cart request | Guest GET 2 s later |
| --- | --- | --- | --- | --- |
| under 5 s | 500 | 3 | our own 500 | `HIT`, same stamp |
| under 5 s | throw | 3 | error 1101 | `HIT`, same stamp |
| 60 s | 500 | 3 | our own 500 | `UPDATING`, same stamp |
| 60 s | throw | 3 | error 1101 | `UPDATING`, same stamp |
| 650 s | 500 | 1 | our own 500 | `EXPIRED`, new stamp |

No cart response had a `cf-cache-status` header, also the unforced one, where the plan expected `BYPASS`.

### Controls

| Control | Request | Result |
| --- | --- | --- |
| A | cart request, not forced, on a stored URL, 3 rounds | 200 with no render stamp (not the stored copy) and no `cf-cache-status`, 3 of 3 |
| B | forced cart request on a URL never fetched, 500 and throw, 3 rounds | our own 500 or error 1101, 6 of 6 |
| C | forced guest 500 on a URL never fetched, 3 rounds | our own 500 with `BYPASS`, 3 of 3 |
| C | forced guest throw on a URL never fetched, 3 rounds | 500 with `BYPASS` and an empty body, not error 1101, 3 of 3 |
| D | guest request, not forced, on a copy 60 s old, 3 rounds | `UPDATING` with the stored stamp, then `HIT` with a new stamp, 3 of 3 |

### 12 forced requests with no tail line

The first stage sent 24 forced requests (12 cases and 12 controls). 12 of them have no line in `wrangler tail`:

| Round | Forced requests with no line | Sent (UTC) |
| --- | --- | --- |
| 1 | controls B and C (500 and throw), cases under 5 s (500 and throw) | 08:29:21 to 08:29:22 |
| 2 | control B (500 and throw), cases under 5 s (500 and throw) | 08:29:24 to 08:29:25 |
| 3 | throw case under 5 s | 08:29:28 |
| 3 | throw case at 60 s | 08:30:28 |

11 of these are from the 18 forced requests sent from 08:29:21 to 08:29:28. A likely cause is that the tail was still attaching; that is not proven. The log does not prove those 12. The client saw our marker or error 1101. The forced request at 650 s is in the tail. The list of requests with no line was counted before the raw tails were removed, so it cannot be counted again. The raw client answers are not committed. The request runner is `docs/results-raw/1373-stale-on-error/run.py`. One change after the run (#3987): a failed request now records only the exception type.

### Not run, and not measured

- Arm B (`stale-if-error=0` on the copy) and arm A2 (the return to arm A) were not run.
- Guest requests on a stored copy with a forced error were not run.
- A forced 503 on `b-dosql`, approach A with a 500 or a throw, a reset of the Worker, a custom domain, other locations and a logged-in cookie are not measured.
- One site, one location (DTW), one day.

The Worker was destroyed at 08:43 and read back as gone. The next step is a run on approach A, where a forced 503 must show the stale copy first (#1373).
