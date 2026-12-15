# WfP kind a (wa-c100, box w6) against plain approach A (a-c100, box w4), c100 tier, guest cells, warm

Two different runs at different times on different boxes (w4, then w6). Same tier (100 max connections). Not one controlled A/B.

floor (edge probe p50): a-c100 21.7 ms, wa-c100 25.2 ms

| class | clients | cell | n | errors | error rate | p50 s | p95 s | p99 s | joined |
|---|---|---|---|---|---|---|---|---|---|
| guest-uncached | 1 | a-c100 | 573 | 0 | 0.0% | 0.410 | 0.638 | not in the report | 572 of 573 (100%) |
| guest-uncached | 1 | wa-c100 | 328 | 0 | 0.0% | 0.615 | 2.945 | not in the report | 318 of 328 (97%) |
| guest-uncached | 25 | a-c100 | 3785 | 0 | 0.0% | 0.450 | 2.838 | not in the report | 3444 of 3785 (91%) |
| guest-uncached | 25 | wa-c100 | 2775 | 0 | 0.0% | 0.630 | 3.745 | not in the report | 2648 of 2775 (95%) |
| guest-uncached | 50 | a-c100 | 6061 | 0 | 0.0% | 0.547 | 2.912 | not in the report | 4943 of 6061 (82%) |
| guest-uncached | 50 | wa-c100 | 4966 | 0 | 0.0% | 0.666 | 3.902 | not in the report | 4239 of 4966 (85%) |
| guest-uncached | 100 | a-c100 | 6536 | 0 | 0.0% | 0.920 | 3.096 | not in the report | 4255 of 6536 (65%) |
| guest-uncached | 100 | wa-c100 | 6438 | 0 | 0.0% | 0.857 | 3.916 | not in the report | 5241 of 6438 (81%) |
| guest-cached | 1 | a-c100 | 2029 | 0 | 0.0% | 0.061 | 0.120 | not in the report | 0 of 2029 (0%) |
| guest-cached | 1 | wa-c100 | 1888 | 0 | 0.0% | 0.069 | 0.125 | not in the report | 0 of 1888 (0%) |
| guest-cached | 100 | a-c100 | 4203 | 0 | 0.0% | 0.505 | 1.395 | not in the report | 0 of 4203 (0%) |
| guest-cached | 100 | wa-c100 | 4147 | 0 | 0.0% | 0.552 | 1.417 | not in the report | 0 of 4147 (0%) |

## Cause split, guest-uncached, warm (share of the band mean; unatt. = unattributed)

| clients | cell | band | b | db | queue | php | boot | send | network | unatt. | p50 ms: db, php, queue |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | a-c100 | p50 | 115 | 38% | 0% | 1% | 0% | 3% | 5% | 52% | 157, 6, 0 |
| 1 | a-c100 | p95 | 35 | 30% | 0% | 6% | 2% | 4% | 3% | 56% | 245, 52, 0 |
| 1 | wa-c100 | p50 | 66 | 34% | 0% | 1% | 0% | 2% | 4% | 58% | 210, 9, 0 |
| 1 | wa-c100 | p95 | 21 | 19% | 0% | 31% | 5% | 2% | 1% | 43% | 523, 871, 0 |
| 25 | a-c100 | p50 | 758 | 35% | 3% | 1% | 0% | 3% | 5% | 53% | 158, 6, 12 |
| 25 | a-c100 | p95 | 229 | 22% | 2% | 15% | 8% | 1% | 1% | 53% | 640, 444, 45 |
| 25 | wa-c100 | p50 | 556 | 33% | 2% | 1% | 0% | 2% | 4% | 57% | 210, 8, 15 |
| 25 | wa-c100 | p95 | 168 | 17% | 3% | 36% | 6% | 0% | 1% | 37% | 682, 1425, 104 |
| 50 | a-c100 | p50 | 1215 | 33% | 5% | 1% | 0% | 3% | 4% | 54% | 182, 6, 27 |
| 50 | a-c100 | p95 | 364 | 20% | 1% | 14% | 7% | 1% | 1% | 57% | 608, 412, 29 |
| 50 | wa-c100 | p50 | 995 | 32% | 2% | 1% | 0% | 2% | 4% | 59% | 212, 8, 17 |
| 50 | wa-c100 | p95 | 299 | 17% | 1% | 35% | 6% | 0% | 1% | 39% | 710, 1439, 44 |
| 100 | a-c100 | p50 | 1310 | 23% | 8% | 1% | 0% | 6% | 2% | 60% | 213, 5, 74 |
| 100 | a-c100 | p95 | 393 | 16% | 4% | 8% | 4% | 2% | 1% | 66% | 498, 242, 120 |
| 100 | wa-c100 | p50 | 1288 | 27% | 2% | 1% | 0% | 4% | 3% | 62% | 237, 8, 21 |
| 100 | wa-c100 | p95 | 388 | 16% | 3% | 27% | 4% | 1% | 1% | 49% | 626, 1063, 106 |

## Server counters read by the box (mysql-status-wa-c100.txt)

- 72 status reads, 0 answered ERROR 1226, Aborted_connects seen 19306 to 19306, Max_used_connections seen 65 to 65.

Notes:
- w6 has no Azure metrics file, so no per rep aborted-connection or CPU series exists for wa-c100.
- Join rate (rows with a Workers Logs perf line) is below 100 percent in wa-c100 (see the joined column); read unattributed as an upper bound.
- p99 is printed only if the attrib.py report carries it.
