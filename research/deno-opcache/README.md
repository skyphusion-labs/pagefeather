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
