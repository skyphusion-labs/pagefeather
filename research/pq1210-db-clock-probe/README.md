# pq1210-db-clock-probe

Research probe for sprint pq1210 (epic #2098, issue #2099, question in #2083). Not the product. CI does not deploy it.

## The question it answers

On Cloudflare, `Date.now()` moves only at I/O. PHP does no I/O between two statements. So the naive time of a MySQL statement (`dbMs` in the perf line) is the PHP CPU since the last I/O, PLUS the round trip. Two vendors, two regions, gave the same 14 to 16 ms per statement, with a network floor of 6 to 10 ms (`SELECT 1`) in #2083.

This probe asks: **how much of a statement's naive time is the round trip, and how much is "CPU that ran before the statement"?** It runs the same fixed statements through the same lean client the product uses (`runtime/mysql-lean.js`), and times each one two ways:

- **naive**: the stamp before the statement is the clock as it stands after the CPU (stale, as in the product). Read: CPU plus round trip.
- **ticked**: one zero timer first (`runtime/db-clock.mjs`, the code the product mode uses). Read: `gap` (CPU plus the timer) and `rtt` (the round trip alone).

Before each statement the probe runs **K ms of synthetic CPU**, K in 0, 2, 5, 10. The sweep over K shows how the naive time grows with PHP CPU while `rtt` stays flat. If `rtt` at K = 0 is near the product's `dbMs / dbN`, the per-statement cost is the round trip. If it is much lower, the rest is CPU that ran before the statement, and the fix is in PHP.

The spin is calibrated inside the request with a ticked clock (a loop does not move `Date.now()` in a Worker). The answer reports `spin.iterPerMs` and the calibration time, so a reader can see that K ms was K ms.

## Request

```
GET /?n=<1..100>&k=<0|2|5|10>
x-probe-token: <the probe secret>
```

- `n` rounds (default 20). Each round runs two statements, each timed naive and ticked: up to 400 statements.
- `k` ms of synthetic CPU before each statement (default 0). Any other value is a 400.
- No valid token (missing, wrong, empty, or in the URL): **404, before any connect and before any CPU loop**.

The answer is JSON, numbers only: `connectMs`, `spin`, and per statement (`ping`, `option`) the lists `naive`, `gap` and `rtt` in ms, with `stats` (p50, p90, max). Logs hold the same kind of numbers, one line per request. An error answers a class word (`connect` or `query`) and an errno, never the error text.

## The statements (constants in `probe.mjs`)

1. `SELECT 1`
2. `SELECT option_value FROM <prefix>options WHERE option_name = 'siteurl'` (an indexed read; the prefix is the `TABLE_PREFIX` var, checked against `[A-Za-z0-9_]{1,32}`)

No SQL comes from the request. The credential should be read-only as well (below). No row value is returned or logged.

## How to deploy (the lead; nothing here runs in CI)

1. Make a **read-only** database user for the probe and a Hyperdrive config of its own (caching off, name starting `pq1210`). Do not use the site's credential.
2. `cp wrangler.toml.template wrangler.toml` and fill the two placeholders (`<PLACEMENT_REGION>`, `<HYPERDRIVE_CONFIG_ID>`). `wrangler.toml` must not be committed: the repo's `.gitignore` for this folder lists it. This folder holds no account id, no Hyperdrive id, no database name and no host.
3. Set the secret from a mode-600 file, never on argv: `wrangler secret put PROBE_TOKEN < file`.
4. Call it from the same vantage as the arm it is compared with, once per K, and keep the answers in scratch.
5. Teardown: delete the Worker, the Hyperdrive config, the database user and the token file; read each back.

## Test

`node --test research/pq1210-db-clock-probe/probe.test.mjs` (a ci step). It runs `probe.mjs` with an injected clock and connection: the 404 and 400 gates with a connect count of 0, constant SQL, numbers-only answers and logs, an error that names no user or host, and the K sweep on a model isolate whose clock moves only at I/O.
