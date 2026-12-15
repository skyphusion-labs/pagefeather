# Share of the p95 band by part, guest-uncached, warm

Parts sorted by share. `unattributed` is time no channel read (see the limits in guest-tables.md); it ranks like a part but names no cause.

- a-c20, 25 clients, p95 2.612 s, p95-band mean 2.718 s, b=232: unattributed 77% (2079 ms); db 11% (286 ms); php 7% (186 ms); boot 4% (101 ms); queue 1% (26 ms); network 1% (24 ms); send 1% (15 ms)
- a-c20, 50 clients, p95 3.921 s, p95-band mean 4.150 s, b=288: unattributed 33% (1361 ms); queue 31% (1295 ms); db 19% (809 ms); php 10% (402 ms); boot 6% (243 ms); network 1% (24 ms)
- a-c20, 100 clients, p95 12.206 s, p95-band mean 12.489 s, b=265: queue 90% (11263 ms); db 8% (976 ms); unattributed 2% (196 ms)
- a-c100, 25 clients, p95 2.838 s, p95-band mean 2.973 s, b=229: unattributed 53% (1576 ms); db 22% (640 ms); php 15% (444 ms); boot 8% (231 ms); queue 2% (45 ms); network 1% (22 ms); send 1% (16 ms)
- a-c100, 50 clients, p95 2.912 s, p95-band mean 3.026 s, b=364: unattributed 57% (1728 ms); db 20% (608 ms); php 14% (412 ms); boot 7% (205 ms); queue 1% (29 ms); network 1% (22 ms); send 1% (22 ms)
- a-c100, 100 clients, p95 3.096 s, p95-band mean 3.155 s, b=393: unattributed 66% (2069 ms); db 16% (498 ms); php 8% (242 ms); boot 4% (135 ms); queue 4% (120 ms); send 2% (70 ms); network 1% (22 ms)
