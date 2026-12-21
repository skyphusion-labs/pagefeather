## Gcore FastEdge homepage revision checks (#3808)

| Id | Plan | Date (UTC) | Wrangler | Command | Result |
| --- | --- | --- | --- | --- | --- |
| #3810 public homepage | FastEdge PAYG with a D1 snapshot bridge | 2026-12-21 | n/a | `fastedge-live.py --site --public-site --binary-seed --site-cache` as below | Passed the post edit, invalidation, six bypasses and cleanup. |

The macOS arm64 client ran the [site fixture](../../../research/wasi-edge/README.md)
at `7fb5ef5b342ba8d868953f88099b7650690cd17a` with WordPress 7.2,
the SQLite binary seed, PHPX 2.9.8, WASI SDK 33, FastEdge cache and secret
imports, and build ID `7fb5ef5b342b`. The component passed wasm-tools 1.264.0
validation. Its 49,805,328 bytes had SHA-256
`275e8247533a254e3bb70aa555f2985debac128264707bb014af9205079f4b77`.

```sh
python3 research/wasi-edge/fastedge-live.py "$component" "$runfile" \
  --token-file "$token_file" --durable-config "$bridge" \
  --site --public-site --binary-seed --site-cache
```

Exit 0. The site created a post, read it, updated it and read it again.
A second edit invalidated the cached homepage. The next three guest
responses had the same updated body hash. Login and cart cookies,
authorization, no-cache, a query and the admin redirect bypassed the cache.

| Guest request | Cache | Elapsed ms |
| --- | --- | ---: |
| Before the second edit | HIT | 188.3 |
| First after edit | MISS | 620.2 |
| Repeat | HIT | 228.5 |
| After six bypasses | HIT | 290.8 |

These are single requests with no baseline or load comparison. The native
C test separately counted one HEAD and no snapshot GET on a hit. A miss
adds a HEAD before the GET. The hosted run did not count bridge calls.

Read-back found zero FastEdge apps, binaries and secrets. The temporary
Worker and D1 database were absent and token revocation was verified.
This fixture does not run upstream conformance.
