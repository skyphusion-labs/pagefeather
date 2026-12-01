# hb1202 heap owners, 2026-12-01 (#1591)

Raw rows of `tests/wfp/heap-owners.py` (one JSON per measured request: statuses, three headers, the operator trace and the heap at rest; no body, no cookie, no token). Scanned before the push for the spike token, the admin password, the Cloudflare token and the R2 secret: 0 hits.

- Site: throwaway `hb1202` (WfP, b-dosql, WooCommerce primed), the 2,609 product and 900 order sample store (REST read back: 899 orders with status any, 2,629 products after the batch runs added 20). Build id on every row: `5e2aa598e9ed-e187d5fa1-wooprimed` (read from `/_build` just before each row). Engine: lean `e187d5fa1`.
- `r1.jsonl`: boot-rest (3), boot (3), dashboard (3, answers 302 to the setup wizard: onboarding was not skipped yet; ignore those), batch5 (3 fresh + 3 hot).
- `r2.jsonl`: dashboard after the onboarding was skipped by REST (`wc-admin/onboarding/profile` skipped=true), 5 fresh + 5 same runtime.
- `r3.jsonl`: batch5, 5 fresh + 5 same runtime.
- `r4.jsonl`: front page with `x-mem-off: woo` (3), the WooCommerce share of a first request.
- Rows with `after: null` or `{"booted": false}`: the runtime was already dropped when `/_heap` ran.
