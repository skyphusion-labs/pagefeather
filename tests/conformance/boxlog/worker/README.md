# pf-box-log

The conformance box log ingest Worker (pagefeather #3322, epic #3327, ernst TM-BS1219). A conformance box posts its own
fixed-form log lines to `POST /v1/lines/<stem>` with its own bearer. Each good line becomes one `console.log` event in
Workers Logs on the conformance paid account (7 days at most). `src/index.js` is the whole Worker; it has no runtime dependency.

Run the checks from this directory: `npm ci --ignore-scripts && npm run typecheck && npm test`, then
`python3 -I ../worker_static_test.py` from the repo root. CI runs all of them.

## Byte ceiling (TM-BS1219 N7)

The most one stem can write in 24 hours is a product of repo constants, so it is a fixed number:
12 requests per 60 s x 1440 minutes = 17280 requests; x 50 lines; x (240 bytes of line + 84 bytes of event envelope).

    BYTE_CEILING_24H = 279072000

That is 0.28 GB per stem per day, about $0.07 at the Workers Logs price of $0.25 per GB ingested (Cloudflare Observability
pricing, read 2026-12-19; the first 50 GB a month are inside the Workers Paid allowance). The envelope is the size of the
JSON of `{k, stem, run, seq, line}` at its longest; Workers Logs adds its own metadata on top, which pf#3326 measures.
`worker_static_test.py` computes the number from `tests/conformance/boxlog/contract.py` and fails when it differs from the
number written here: a change to a limit forces a change here, in a PR a reviewer reads. The KV expiration (24 h at most)
ends a stem's bearer when teardown never runs.
