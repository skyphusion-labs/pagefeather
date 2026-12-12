# OPcache in the local Deno runtime

Does precompiled PHP reduce the first home page time without increasing memory
too much? This benchmark uses the installed default WordPress site and the
pinned Pagefeather engine.

Prepare the [local Deno build](../../runtime/deno/README.md). Run the benchmark
from the repository root.

```sh
python3 -I research/deno-opcache/benchmark.py --samples 7
```

The benchmark installs one disposable site. A fresh Deno process boots a copy
of that site for each sample. It calls the same PHP request handler directly
for two home page requests. Boot timings start before loading the engine
inside Deno and omit process startup and the HTTP listener. The test records
process resident memory at boot and after the first request and reports the
Wasm heap size after that request. Process resident memory does not measure
Bunny isolate memory.

In the priming process, the first home page generates the archive entries.
The benchmark includes only compiled WordPress PHP files. It excludes the
generated runtime configuration, WordPress configuration, and the eval script.
The cache is private scratch data. The benchmark uses the same engine and
source ZIP throughout the run and deletes its scratch data on exit.

## Local results

Seven samples per mode on macOS arm64 with Deno 2.9.9 and PHP 8.3.36 used the
same WordPress database and produced byte-identical first responses. Each
archive held 574 files. The compressed archive was 7.22 MiB. The stored ZIP
was 25.70 MiB. Both archive modes read all 574 cache files on the first page.

| Mode | Boot + first page median | Second page median | RSS after first page median | Wasm heap after first page |
| --- | ---: | ---: | ---: | ---: |
| Default Deno settings | 662 ms | 305 ms | 263.2 MiB | 49.7 MiB |
| Shared OPcache | 859 ms | 104 ms | 297.5 MiB | 68.9 MiB |
| OPcache with an empty file cache | 927 ms | 103 ms | 323.4 MiB | 68.9 MiB |
| Prebuilt compressed archive | 1,116 ms | 94 ms | 323.4 MiB | 73.0 MiB |
| Prebuilt stored archive | 509 ms | 108 ms | 350.0 MiB | 73.0 MiB |

The stored archive reduced time through the first page and increased memory.
Shared OPcache used less memory than either archive and improved the second
request. It lengthened the first request. These results cover the default home
page locally. A deployment needs its own memory and latency measurements.

## Shared cache size sweep

These runs use shared OPcache without an archive. The benchmark reads
OPcache's script count and full flag after the second request. It reads these
values after timing and memory sampling. With `--mixed-routes`, the probe
reads the login page and the REST post collection before recording cache
occupancy and final Wasm heap size.

```sh
python3 -I research/deno-opcache/benchmark.py --samples 7 --shared-mib 8 12 16 24 32 48
python3 -I research/deno-opcache/benchmark.py --samples 5 --shared-mib 24 25 26 28 30 32
python3 -I research/deno-opcache/benchmark.py --samples 3 --shared-mib 25 28 32 48 --mixed-routes
```

The broad sweep used seven fresh Deno processes per mode. All first home
page responses were byte-identical.

| Shared cache | Boot + first page median | Second page median | RSS after first page median | Wasm heap after first page | Scripts cached | Full samples |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Default Deno settings | 703 ms | 323 ms | 265.6 MiB | 49.7 MiB | 0 | 0/7 |
| 8 MiB | 764 ms | 272 ms | 270.7 MiB | 52.9 MiB | 77 | 7/7 |
| 12 MiB | 772 ms | 246 ms | 269.9 MiB | 50.9 MiB | 129 | 7/7 |
| 16 MiB | 830 ms | 202 ms | 270.2 MiB | 49.4 MiB | 188 | 7/7 |
| 24 MiB | 897 ms | 119 ms | 270.6 MiB | 49.0 MiB | 539 | 7/7 |
| 32 MiB | 892 ms | 111 ms | 270.4 MiB | 52.9 MiB | 575 | 0/7 |
| 48 MiB | 918 ms | 108 ms | 294.7 MiB | 68.9 MiB | 575 | 0/7 |

The narrower sweep found that 25 MiB was the smallest tested size that kept
all 575 home page scripts in every sample. Its median boot plus first page
was 883 ms and its second page was 107 ms. The paired default was 686 ms
and 323 ms. Median process memory after the first page was 266.6 MiB at
25 MiB and 267.3 MiB with the default.

The mixed-route run exercised both home requests, the login page, and the
REST post collection. All routes passed their response checks.

| Shared cache | Boot + first page median | Second home page median | Final Wasm heap | Scripts cached | Full samples |
| --- | ---: | ---: | ---: | ---: | ---: |
| Default Deno settings | 732 ms | 371 ms | 53.9 MiB | 0 | 0/3 |
| 25 MiB | 1,009 ms | 105 ms | 45.9 MiB | 575 | 0/3 |
| 28 MiB | 879 ms | 104 ms | 48.9 MiB | 576 | 0/3 |
| 32 MiB | 892 ms | 113 ms | 52.9 MiB | 576 | 0/3 |
| 48 MiB | 883 ms | 104 ms | 68.9 MiB | 576 | 0/3 |

28 MiB was the smallest tested size that retained all 576 scripts in the
mixed-route run. The test covers a default site. A larger site or a different
mix of PHP scripts can need a larger cache. The Deno settings remain at their
existing defaults outside the benchmark.
