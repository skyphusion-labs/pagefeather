# hb1202 cut 1b: LAZY_ARENA on by default (#1607), 2026-12-02

Rows of `tests/wfp/heap-owners.py` and `tests/wfp/admin-speed.py`, the dashboard control transcript and a read-back; no body, cookie or token (scanned for the spike token, admin password, Cloudflare token, R2 secret: 0 hits). Site `hb1202`, big sample store, the setting dropped from the record (`DROP_SETTINGS=LAZY_ARENA`, nothing exported), so the arena is on by the new default: the read-back shows `inflate.arena {mib: 2}` in the ledger on build `d7829cd56283-e187d5fa1-wooprimed` (clean, pushed on `issue-1607-arena-default`).
- `ref-cut-only-speed-e1f0beb`: the AST gate alone (build e1f0bebce244). `ref-baseline-speed-defe4dd`: the baseline before any cut (arena off, build defe4dd85d07). Same probe, same store.
