# hb1202 cut 2: OPCACHE_SPLIT=1 with a smaller OPcache block (#1601), 2026-12-01

Rows of `tests/wfp/heap-owners.py` and `tests/wfp/admin-speed.py` (no body, cookie or token; scanned for the spike token, admin password, Cloudflare token, R2 secret: 0 hits). Site `hb1202`, big sample store. Settings of both arms: `OPCACHE_SPLIT=1 OPCACHE_REMOTE=0 SITE_REMOTE=0 LAZY_ARENA=off`, `PHP_INI` `opcache.memory_consumption`.
- `split32-*`: mc 32, build `1cdcea559599-e187d5fa1-wooprimed` (heap rows only; its speed arm did not run, the probe was not on that branch).
- `split48-*`: mc 48, build `18a82c267a68-e187d5fa1-wooprimed` (heap and speed).
Baseline (remote packs, mc 64): the #1591 rows, `tests/load/data/hb1202-heap-2026-12-01/`, and `hb1202-cut1-lazy-arena-2026-12-01/off-*` (PR #1600).
