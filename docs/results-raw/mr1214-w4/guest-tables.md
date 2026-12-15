# Guest cells, boxes w4 and w6, share of the p50 and p95 bands per part

Source: results-a-c20.json and results-a-c100.json (box w4) and, when given, results-wa-c100.json (box w6); attrib.py report. Run count = reps (a rep is one timed window); n = rows.
p50 band = rows between the 40th and 60th percentile of total time; p95 band = 92nd to 98th. `b` is the band row count.
`joined` = rows with a Workers Logs perf line. A row without one puts its whole server time in `unattributed`.

## a-c20 (box w4, plain approach A, 20 max connections)

floor (edge probe p50): 24.4 ms

| class | clients | phase | reps | n | errors | joined | p50 s | p95 s | band | b | network | queue | boot | php | db | worker | send | unattributed | p50 ms: db, php, queue |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| guest-cached | 1 | warm | 3 | 2055 | 0 | 0 of 2055 (0%) | 0.061 | 0.117 | p50 | 418 | 40% | 0% | 0% | 0% | 0% | 0% | 10% | 50% | 0, 0, 0 |
| guest-cached | 1 | warm | 3 | 2055 | 0 | 0 of 2055 (0%) | 0.061 | 0.117 | p95 | 124 | 20% | 0% | 0% | 0% | 0% | 0% | 23% | 56% | 0, 0, 0 |
| guest-cached | 100 | warm | 3 | 4208 | 0 | 0 of 4208 (0%) | 0.520 | 1.259 | p50 | 842 | 5% | 0% | 0% | 0% | 0% | 0% | 24% | 71% | 0, 0, 0 |
| guest-cached | 100 | warm | 3 | 4208 | 0 | 0 of 4208 (0%) | 0.520 | 1.259 | p95 | 253 | 2% | 0% | 0% | 0% | 0% | 0% | 33% | 65% | 0, 0, 0 |
| guest-uncached | 1 | cold | 1 | 20 | 0 | 0 of 20 (0%) | 1.807 | 3.701 | p50 | 5 | 2% | 0% | 0% | 0% | 0% | 0% | 1% | 97% | 0, 0, 0 |
| guest-uncached | 1 | cold | 1 | 20 | 0 | 0 of 20 (0%) | 1.807 | 3.701 | p95 | 2 | 1% | 0% | 0% | 0% | 0% | 0% | 0% | 99% | 0, 0, 0 |
| guest-uncached | 1 | warm | 3 | 553 | 0 | 553 of 553 (100%) | 0.385 | 0.971 | p50 | 111 | 6% | 0% | 0% | 2% | 36% | 0% | 3% | 53% | 139, 6, 0 |
| guest-uncached | 1 | warm | 3 | 553 | 0 | 553 of 553 (100%) | 0.385 | 0.971 | p95 | 34 | 2% | 0% | 5% | 14% | 20% | 0% | 2% | 56% | 264, 186, 0 |
| guest-uncached | 25 | warm | 3 | 3963 | 120 | 2024 of 3843 (53%) | 0.434 | 2.612 | p50 | 770 | 6% | 1% | 0% | 1% | 21% | 0% | 3% | 68% | 90, 4, 6 |
| guest-uncached | 25 | warm | 3 | 3963 | 120 | 2024 of 3843 (53%) | 0.434 | 2.612 | p95 | 232 | 1% | 1% | 4% | 7% | 11% | 0% | 1% | 77% | 286, 186, 26 |
| guest-uncached | 50 | warm | 3 | 5190 | 414 | 4062 of 4776 (85%) | 0.534 | 3.921 | p50 | 956 | 5% | 5% | 0% | 1% | 33% | 0% | 3% | 53% | 178, 6, 30 |
| guest-uncached | 50 | warm | 3 | 5190 | 414 | 4062 of 4776 (85%) | 0.534 | 3.921 | p95 | 288 | 1% | 31% | 6% | 10% | 19% | 0% | 0% | 33% | 809, 402, 1295 |
| guest-uncached | 100 | warm | 3 | 4893 | 498 | 4387 of 4395 (100%) | 0.775 | 12.206 | p50 | 880 | 3% | 24% | 0% | 1% | 35% | 0% | 3% | 34% | 303, 9, 204 |
| guest-uncached | 100 | warm | 3 | 4893 | 498 | 4387 of 4395 (100%) | 0.775 | 12.206 | p95 | 265 | 0% | 90% | 0% | 0% | 8% | 0% | 0% | 2% | 976, 10, 11263 |

## a-c100 (box w4, plain approach A, 100 max connections)

floor (edge probe p50): 21.7 ms

| class | clients | phase | reps | n | errors | joined | p50 s | p95 s | band | b | network | queue | boot | php | db | worker | send | unattributed | p50 ms: db, php, queue |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| guest-cached | 1 | warm | 3 | 2029 | 0 | 0 of 2029 (0%) | 0.061 | 0.120 | p50 | 409 | 35% | 0% | 0% | 0% | 0% | 0% | 10% | 55% | 0, 0, 0 |
| guest-cached | 1 | warm | 3 | 2029 | 0 | 0 of 2029 (0%) | 0.061 | 0.120 | p95 | 123 | 18% | 0% | 0% | 0% | 0% | 0% | 28% | 55% | 0, 0, 0 |
| guest-cached | 100 | warm | 3 | 4203 | 0 | 0 of 4203 (0%) | 0.505 | 1.395 | p50 | 842 | 4% | 0% | 0% | 0% | 0% | 0% | 20% | 75% | 0, 0, 0 |
| guest-cached | 100 | warm | 3 | 4203 | 0 | 0 of 4203 (0%) | 0.505 | 1.395 | p95 | 253 | 2% | 0% | 0% | 0% | 0% | 0% | 35% | 63% | 0, 0, 0 |
| guest-uncached | 1 | cold | 1 | 20 | 0 | 0 of 20 (0%) | 0.911 | 2.818 | p50 | 5 | 2% | 0% | 0% | 0% | 0% | 0% | 1% | 98% | 0, 0, 0 |
| guest-uncached | 1 | cold | 1 | 20 | 0 | 0 of 20 (0%) | 0.911 | 2.818 | p95 | 2 | 1% | 0% | 0% | 0% | 0% | 0% | 1% | 99% | 0, 0, 0 |
| guest-uncached | 1 | warm | 3 | 573 | 0 | 572 of 573 (100%) | 0.410 | 0.638 | p50 | 115 | 5% | 0% | 0% | 1% | 38% | 0% | 3% | 52% | 157, 6, 0 |
| guest-uncached | 1 | warm | 3 | 573 | 0 | 572 of 573 (100%) | 0.410 | 0.638 | p95 | 35 | 3% | 0% | 2% | 6% | 30% | 0% | 4% | 56% | 245, 52, 0 |
| guest-uncached | 25 | warm | 3 | 3785 | 0 | 3444 of 3785 (91%) | 0.450 | 2.838 | p50 | 758 | 5% | 3% | 0% | 1% | 35% | 0% | 3% | 53% | 158, 6, 12 |
| guest-uncached | 25 | warm | 3 | 3785 | 0 | 3444 of 3785 (91%) | 0.450 | 2.838 | p95 | 229 | 1% | 2% | 8% | 15% | 22% | 0% | 1% | 53% | 640, 444, 45 |
| guest-uncached | 50 | warm | 3 | 6061 | 0 | 4943 of 6061 (82%) | 0.547 | 2.912 | p50 | 1215 | 4% | 5% | 0% | 1% | 33% | 0% | 3% | 54% | 182, 6, 27 |
| guest-uncached | 50 | warm | 3 | 6061 | 0 | 4943 of 6061 (82%) | 0.547 | 2.912 | p95 | 364 | 1% | 1% | 7% | 14% | 20% | 0% | 1% | 57% | 608, 412, 29 |
| guest-uncached | 100 | warm | 3 | 6536 | 0 | 4255 of 6536 (65%) | 0.920 | 3.096 | p50 | 1310 | 2% | 8% | 0% | 1% | 23% | 0% | 6% | 60% | 213, 5, 74 |
| guest-uncached | 100 | warm | 3 | 6536 | 0 | 4255 of 6536 (65%) | 0.920 | 3.096 | p95 | 393 | 1% | 4% | 4% | 8% | 16% | 0% | 2% | 66% | 498, 242, 120 |

## wa-c100 (box w6, WfP approach A kind a behind the dispatch namespace, 100 max connections)

floor (edge probe p50): 25.2 ms

| class | clients | phase | reps | n | errors | joined | p50 s | p95 s | band | b | network | queue | boot | php | db | worker | send | unattributed | p50 ms: db, php, queue |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| guest-cached | 1 | warm | 3 | 1888 | 0 | 0 of 1888 (0%) | 0.069 | 0.125 | p50 | 382 | 37% | 0% | 0% | 0% | 0% | 0% | 9% | 54% | 0, 0, 0 |
| guest-cached | 1 | warm | 3 | 1888 | 0 | 0 of 1888 (0%) | 0.069 | 0.125 | p95 | 115 | 19% | 0% | 0% | 0% | 0% | 0% | 29% | 52% | 0, 0, 0 |
| guest-cached | 100 | warm | 3 | 4147 | 0 | 0 of 4147 (0%) | 0.552 | 1.417 | p50 | 832 | 5% | 0% | 0% | 0% | 0% | 0% | 25% | 71% | 0, 0, 0 |
| guest-cached | 100 | warm | 3 | 4147 | 0 | 0 of 4147 (0%) | 0.552 | 1.417 | p95 | 250 | 2% | 0% | 0% | 0% | 0% | 0% | 36% | 62% | 0, 0, 0 |
| guest-uncached | 1 | cold | 1 | 20 | 0 | 0 of 20 (0%) | 0.974 | 4.991 | p50 | 5 | 2% | 0% | 0% | 0% | 0% | 0% | 1% | 98% | 0, 0, 0 |
| guest-uncached | 1 | cold | 1 | 20 | 0 | 0 of 20 (0%) | 0.974 | 4.991 | p95 | 2 | 0% | 0% | 0% | 0% | 0% | 0% | 0% | 99% | 0, 0, 0 |
| guest-uncached | 1 | warm | 3 | 328 | 0 | 318 of 328 (97%) | 0.615 | 2.945 | p50 | 66 | 4% | 0% | 0% | 1% | 34% | 0% | 2% | 58% | 210, 9, 0 |
| guest-uncached | 1 | warm | 3 | 328 | 0 | 318 of 328 (97%) | 0.615 | 2.945 | p95 | 21 | 1% | 0% | 5% | 31% | 19% | 0% | 2% | 43% | 523, 871, 0 |
| guest-uncached | 25 | warm | 3 | 2775 | 0 | 2648 of 2775 (95%) | 0.630 | 3.745 | p50 | 556 | 4% | 2% | 0% | 1% | 33% | 0% | 2% | 57% | 210, 8, 15 |
| guest-uncached | 25 | warm | 3 | 2775 | 0 | 2648 of 2775 (95%) | 0.630 | 3.745 | p95 | 168 | 1% | 3% | 6% | 36% | 17% | 0% | 0% | 37% | 682, 1425, 104 |
| guest-uncached | 50 | warm | 3 | 4966 | 0 | 4239 of 4966 (85%) | 0.666 | 3.902 | p50 | 995 | 4% | 2% | 0% | 1% | 32% | 0% | 2% | 59% | 212, 8, 17 |
| guest-uncached | 50 | warm | 3 | 4966 | 0 | 4239 of 4966 (85%) | 0.666 | 3.902 | p95 | 299 | 1% | 1% | 6% | 35% | 17% | 0% | 0% | 39% | 710, 1439, 44 |
| guest-uncached | 100 | warm | 3 | 6438 | 0 | 5241 of 6438 (81%) | 0.857 | 3.916 | p50 | 1288 | 3% | 2% | 0% | 1% | 27% | 0% | 4% | 62% | 237, 8, 21 |
| guest-uncached | 100 | warm | 3 | 6438 | 0 | 5241 of 6438 (81%) | 0.857 | 3.916 | p95 | 388 | 1% | 3% | 4% | 27% | 16% | 0% | 1% | 49% | 626, 1063, 106 |

Notes:
- Users 5: only the warm-up rep (rep 0) ran; attrib.py report drops rep 0 by design. No 5-client row exists in w4.
- Cold: only guest-uncached at 1 client, 1 rep, n=20, no joined log line (sources none). Cold at 5, 25, 50, 100 clients was not run.
- guest-cached: the answer comes from the cache, no Worker timing line exists (sources none): only network, send and the lump `unattributed` (server and edge, not split) are readable.
- `worker` reads 0 in every cell (in the sampled log lines wallMs equals boot plus php, so the Worker own non-PHP time is 0 by construction and is not readable).
- p95 band row counts under 100 hold few rows: read those shares as rough.
