# hb1202 cut 3a: the SQL driver's AST cache (#1603), 2026-12-02

Rows of `tests/wfp/heap-owners.py` and `tests/wfp/admin-speed.py` plus one console transcript; no body, cookie or token (scanned for the spike token, admin password, Cloudflare token, R2 secret: 0 hits). Site `hb1202`, shipped defaults (remote packs, no split, no arena), big sample store. The sha in each file name is the build id prefix read back from `/_build` on every row, all clean and pushed on branch `issue-1603-batch-heap`.
- `marks-578da66`: batch5 with per-hook marks (heap mode). `ab-ast-on/off-578da66`: batch5 with and without the cache (`x-ast-cache-off`). `ab-front-dash-*`: front page and dashboard, same A/B.
- `ast-counts-b04a5fd`, `ast-verbs-2b73fdd`: cache hits, misses, entries held, and entries by statement verb.
- `cut-*-e1f0beb`: the cut (cache skipped on admin and REST paths): heap rows, admin-speed rows, and the dashboard control (right after evict, same runtime, after 130 s idle).
