# FastEdge WASI TCP socket check

The two standard WASI HTTP components returned HTTP 204 on a hosted
FastEdge PAYG account. The HTTP control returned
`X-Pagefeather-Sockets: control`. The component that calls
`wasi:sockets/tcp-create-socket` returned
`X-Pagefeather-Sockets: access-denied`. The same result appeared in the
FastEdge local runner. Both temporary apps and binaries were removed.
[Change request #2727](https://github.com/skyphusion-labs/pagefeather/issues/2727)

The check tests socket creation before any network connection. A
direct MySQL driver needs a host that grants socket access. The
current PHP WASI SDK also has no built-in MySQL extension.
[SDK extension list](https://github.com/swoole/typephp/blob/master/docs/en/WASI_BUILD.md)

Build the two components using
[the socket probe script](../../research/wasi-edge/socket-probe.sh)
with the toolchain in [the research build notes](../../research/wasi-edge/README.md).
Each component reports the result in the response header on a GET.
[Raw results](../results-raw/wasi-gcore-sockets-2026-12-16.json)
