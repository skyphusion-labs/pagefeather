# pq1210-db-clock-probe

Research probe for sprint pq1210 (epic #2098, issue #2099, question in #2083, corrected by #2112). Not the product. CI does not deploy it.

## The measured clock model (#2112)

On Cloudflare, `Date.now()` moves only at I/O. Measured in production (a scratch Worker on placement `aws:us-east-1`; `Date.now()` deltas, ms):

- One awaited self-fetch alone: 1 to 7.
- The same fetch after, or while, a CPU spin of about 20 to 55 ms: mostly 1 to 10. **The CPU is not in the delta.**
- Rare jumps of 0.5 to 3 s, in requests whose real time per spin was seconds: real stalls of the isolate, not CPU work.
- `setTimeout(0)`: delta 0 every time. `setTimeout(1)` and `scheduler.wait(1)`: +1.

So the naive wait of a MySQL statement (`dbMs` in the perf line) is the I/O wait plus rare stalls. JS and PHP CPU between statements is not in it, and a zero timer cannot make the clock catch up. The first model of this probe (naive = CPU plus round trip, split by a tick) was wrong. Its K sweep and its spin calibration could never work, because they needed the clock to see CPU. They are gone.

## The two modes

`/noop` is public. It returns an empty 200 without a token.

One door, one secret, `GET /?mode=<clock|shapes>`, header `x-probe-token: <the probe secret>`. No valid token (missing, wrong, empty, or in the URL): **404, before any parse, connect or spin**. A missing or unknown `mode` is a 400.

### `?mode=clock` (no database)

Proves what `Date.now()` does and does not include across an await. Per rep, with a self-fetch to `/noop` on this same Worker (an empty 200 that does nothing else and needs no token):

- **A**: await one self-fetch.
- **B**: spin `n` iterations, then await a self-fetch.
- **C**: start a self-fetch, spin `n`, then await it.

The answer is `{ ok, mode, n, reps, a: [...], b: [...], c: [...] }`: the `Date.now()` deltas in ms, one per rep. If B and C read like A, the spin is not in the clock (the measured result above). `n` is 1 to 200000000 (default 5000000), `reps` 1 to 30 (default 10); out of bounds is a 400. Pick `n` so one spin takes tens of ms of real time, and read the request's wall time from a tail or from the client to know what the spin really cost.

### `?mode=shapes` (read-only database)

The floor of each statement shape. One connection with the lean client the product uses (`runtime/mysql-lean.js`), then each of a FIXED list of read-only statements `n` times (`n` 1 to 60, default 20), in this order: `ping` (`SELECT 1`), `option` (one `options` row by name), `autoload` (the autoload read), `post` (one `posts` row by id), `postmeta` (the `postmeta` of the 20 newest posts), `terms` (a `terms` and `term_taxonomy` join). The answer is `{ ok, mode, n, connectMs, stats }` and `stats[label]` is `{ median, min, max, rows, bytes }` (ms, row count, byte count of the first run). The connection is closed with `destroy()`.

The statements are constants in `probe.mjs`; the table prefix is the `TABLE_PREFIX` var, checked against `[A-Za-z0-9_]{1,32}`. No SQL comes from the request. The credential must be read-only as well (below). No row value is returned or logged: counts only.

An error answers a class word (`connect`, `query` or `fetch`) and an errno, never the error text. A non-200 self-fetch also reports its HTTP status and stops the clock measurement.

## How to deploy (the lead; nothing here runs in CI)

1. Make a **read-only** database user for the probe and a Hyperdrive config of its own (caching off, name starting `pq1210`). Do not use the site's credential.
2. `cp wrangler.toml.template wrangler.toml` and fill the two placeholders (`<PLACEMENT_REGION>`, `<HYPERDRIVE_CONFIG_ID>`). `wrangler.toml` must not be committed: the repo's `.gitignore` for this folder lists it. This folder holds no account id, no Hyperdrive id, no database name and no host.
3. Set the secret from a mode-600 file, never on argv: `wrangler secret put PROBE_TOKEN < file`.
4. The clock mode self-fetches over workers.dev, so deploy with `workers_dev = true` (the template does). Call each mode from the same vantage as the arm it is compared with, and keep the answers in scratch.
5. In the same session as the last run, delete the Worker, the Hyperdrive config, the database user and the token file. Check that each is gone.

## Test

`node --test research/pq1210-db-clock-probe/probe.test.mjs` (a ci step). It runs `probe.mjs` with an injected clock, spin, self-fetch and connection: the 404 and 400 gates with zero connects, spins and fetches, `/noop`, the A/B/C runner on a model isolate whose clock moves only at I/O (and on one that sees CPU, so the instrument can read the other result), the fixed read-only SQL, numbers-only answers and logs, and an error that names no user or host.
