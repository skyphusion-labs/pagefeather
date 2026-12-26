# Latency run cq0xa2: date 2026-12-26, main d9a4694f574217bc309f7d81cb0f8a57c1879f5e, mode canary, 60 s per step
| Tier | Route | Clients | p50 ms | p95 ms | Requests | 4xx | 5xx | Timeouts | State |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| w-b-dosql | browse | 1 | 55 | 86 | 620 | 0 | 0 | 0 | MEASURED |
| w-b-dosql | browse | 100 | 886 | 2125 | 2428 | 0 | 0 | 0 | MEASURED |
| w-b-dosql | cached | 1 | 40 | 68 | 755 | 0 | 0 | 0 | MEASURED |
| w-b-dosql | cached | 100 | 951 | 2565 | 2329 | 0 | 0 | 0 | MEASURED |
| w-b-dosql | uncached | 1 | 472 | 620 | 117 | 0 | 0 | 0 | MEASURED |
| w-b-dosql | uncached | 100 | 27001 | 31532 | 304 | 0 | 0 | 0 | MEASURED |
