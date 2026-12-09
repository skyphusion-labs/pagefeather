# Cloudflare API calls from the deploy scripts

Every Cloudflare API call under `deploy/` goes through one retrying helper (#2078). On 2026-12-09, one transient answer stopped three install paths: a settings PATCH answered Cloudflare error 10002, a dispatcher read-back answered HTTP 500, and a teardown read-back failed once (#2065). Each call was made once.

## The helpers

| Language | Helper | Use |
| --- | --- | --- |
| Shell | `cf_curl` in [deploy/lib/cf-api.sh](../../deploy/lib/cf-api.sh); `api()` in [deploy/wfp/lib.sh](../../deploy/wfp/lib.sh) calls it | In place of `curl -q`. It adds the token itself, from a mode-600 file. |
| Python | `cf_retry.urlopen` in [deploy/lib/cf_retry.py](../../deploy/lib/cf_retry.py) | In place of `urllib.request.urlopen`. |
| Node | `cfFetch` and `cfRetryFetch` in [deploy/provision/cf.mjs](../../deploy/provision/cf.mjs) | `cfFetch` retries; `cfRetryFetch` is in place of `fetch`. |

All three pass the same cases, [deploy/lib/cf-retry-vectors.json](../../deploy/lib/cf-retry-vectors.json).

## The rule

- A call is retried on HTTP 5xx, on Cloudflare error code 10002 in any answer, on HTTP 429, on a dropped connection, on a timeout, and when no connection was made.
- A call is not retried on any other 4xx.
- There are 4 tries in all. The waits are 2, 4 and 8 s. A 429 waits for its `Retry-After`, up to 60 s.
- GET, HEAD, PUT, DELETE and OPTIONS are retried. A POST or a PATCH is retried only when the caller marks it idempotent (it sets the same values, or the caller reads it back). A POST or a PATCH that is not marked is still retried on a 429 and when no connection was made, because Cloudflare did not act on it.
- Each retry prints one line: the method, the path (the account id masked, no query string), the code, and the try number. The line never holds the token.
- When the tries run out, the caller gets the last answer, and its own failure path runs as before.
- `CF_RETRY_TRIES` (4, at most 10), `CF_RETRY_BASE_S` (2) and `CF_RETRY_AFTER_MAX_S` (60) change the numbers. Each takes digits only.

`cf_curl` refuses (exit 2, nothing sent) a form it cannot read safely: a clustered option that carries the method or a body (`-sX POST`), a body on stdin other than `-d @-`, a caller's own `Authorization` header or `-K`, and a host other than `api.cloudflare.com` (a loopback host is allowed for test stand-ins).

## The audit

[deploy/tests/cf-api-audit.py](../../deploy/tests/cf-api-audit.py) fails CI on a raw HTTP call in a deploy file that talks to the Cloudflare API. Each call that is not a Cloudflare API call (a call to the site, an R2 S3 call, a printed hint) is in [deploy/tests/cf-api-allowlist.txt](../../deploy/tests/cf-api-allowlist.txt), with its reason and its count of lines.

## Limits

- A call can take up to 14 s more before it fails (three waits). Four 429 answers can add up to 180 s.
- A POST or a PATCH that is not marked idempotent is not retried on a 5xx or a timeout. The PR for #2078 lists each one and why.
- Calls made through Wrangler are outside this rule. Wrangler retries on its own, and `wrangler_deploy` retries 3 times.
- The audit checks `deploy/` only. Calls with the token in `tests/`, `tools/box/` and `runtime/` are not checked. The follow-up is named on the epic (#2080).
- Inside a Worker (the one-click site manager), the Node helper uses the same 4 tries and has no environment to lower them. The follow-up is named on the epic (#2080).
