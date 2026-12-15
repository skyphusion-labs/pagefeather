# Error cause at load: 20 max connections (c20) against 100 (c100), guest-uncached, warm

Same box, same head (PF_SHA 9a25aaec), same client, same cell order; only the database user differs. c20 ran first, then c100.

## Client side (results-*.json)

| clients | db | n | errors | error rate | status counts | p50 s | p95 s |
|---|---|---|---|---|---|---|---|
| 1 | a-c20 | 553 | 0 | 0.0% | {"200": 553} | 0.385 | 0.971 |
| 1 | a-c100 | 573 | 0 | 0.0% | {"200": 573} | 0.410 | 0.638 |
| 25 | a-c20 | 3963 | 120 | 3.0% | {"200": 3843, "404": 28, "500": 91, "503": 1} | 0.434 | 2.612 |
| 25 | a-c100 | 3785 | 0 | 0.0% | {"200": 3785} | 0.450 | 2.838 |
| 50 | a-c20 | 5190 | 414 | 8.0% | {"200": 4776, "404": 72, "500": 323, "503": 19} | 0.534 | 3.921 |
| 50 | a-c100 | 6061 | 0 | 0.0% | {"200": 6061} | 0.547 | 2.912 |
| 100 | a-c20 | 4893 | 498 | 10.2% | {"200": 4395, "500": 415, "404": 53, "503": 30} | 0.775 | 12.206 |
| 100 | a-c100 | 6536 | 0 | 0.0% | {"200": 6536} | 0.920 | 3.096 |

## Azure server side (azure-metrics-rc1212.json, PT1M, per rep window; minute buckets, adjacent reps share edge minutes)

| cell | clients | db | aborted conns per rep | CPU max % | active conns max |
|---|---|---|---|---|---|
| guest-cached | 1 | a-c20 | 4 to 18 | 10 to 23 | 24 |
| guest-cached | 1 | a-c100 | 0 | 10 to 25 | 37 |
| guest-cached | 100 | a-c20 | 1 to 4 | 10 to 11 | 24 |
| guest-cached | 100 | a-c100 | 0 | 9 to 10 | 37 |
| guest-uncached | 1 | a-c20 | 0 to 1 | 13 to 16 | 23 |
| guest-uncached | 1 | a-c100 | 0 | 16 to 28 | 27 to 35 |
| guest-uncached | 25 | a-c20 | 73 to 668 | 25 to 52 | 24 |
| guest-uncached | 25 | a-c100 | 0 | 17 to 48 | 32 to 43 |
| guest-uncached | 50 | a-c20 | 931 to 1688 | 54 to 70 | 25 to 28 |
| guest-uncached | 50 | a-c100 | 0 | 52 to 75 | 43 to 56 |
| guest-uncached | 100 | a-c20 | 1672 to 2083 | 70 to 71 | 25 |
| guest-uncached | 100 | a-c100 | 0 | 83 to 86 | 64 |

## Server counters read by the box (mysql-status-*.txt, whole server since start, not per user)

- a-c20: 60 status reads, 47 answered `ERROR 1226 max_user_connections (current value: 20)` (the status read used that run database user), Aborted_connects seen 12064 to 19306, Max_used_connections seen 61 to 61.
- a-c100: 60 status reads, 0 answered `ERROR 1226 max_user_connections (current value: 20)` (the status read used that run database user), Aborted_connects seen 19306 to 19306, Max_used_connections seen 61 to 65.

Notes:
- The raw rows were not kept: no error body, so the error TEXT per request is not in w4 data. Only the status code counts are.
- Status 404 and 500 and 503 appear only on c20.
