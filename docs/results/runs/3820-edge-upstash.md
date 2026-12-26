## Direct Upstash Redis on Wasmer and FastEdge (#3820)

| Id | Plan | Date (UTC) | Wrangler | Command | Result |
| --- | --- | --- | --- | --- | --- |
| #3820 | Private Wasmer MySQL site and Gcore FastEdge PAYG fixtures | 2026-12-21 | n/a | Wasmer deploy-example.py prepare and FastEdge fastedge-live.py with `--redis-config` | Wasmer populated and rebuilt two fields. FastEdge had one peer hit but failed the complete probe in both regions. |

The optional research setting takes a private JSON file owned by the
operator (mode 0600) with UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN.
Use the sensitive redis_environment Terraform output or equivalent. Use
a dedicated database that supports HSETEX. Keep the file outside the checkout.
Omit the option for the existing path. No Worker or KV was used on these runs.

Only salted theme_json entries can persist for up to 300 seconds. The hash
belongs to one Wasmer site and release or one FastEdge probe pair.
Invalidation deletes fields or that hash. WordPress data stays in SQL.
A Redis error suppresses further reads and fills for that PHP request.
The edge host itself can terminate a request before PHP can recover.

### Wasmer

WordPress 7.2 on PHP 8.3.36 with managed MySQL over TLS used release
5af0918cde77264318d42580 and the v0.7.1 WASIX engine input
`69c1e8cd304ea90ce90d434cc410f6fd694d1df1c1e61a0cdcca871dfc6f3c9f`.
From the operator client, HLEN on the eu-west-1 hash went from zero to
two after rendering. Field TTLs fell from 297006 and 299322 ms to
294257 and 296573 ms across another render. This shows reuse without
a rewrite. There was no direct hit counter. Deleting only this hash and
rendering restored both fields. After database removal the site returned
HTTP 200 with the expected title and 83586 bytes. The app and its disposable
MySQL database were removed.

### Gcore

The two-app theme probe remains experimental. A first build returned 502
because the packaged PHP adapter was missing. With the adapter staged,
the component SHA-256 was
`c7a712a4a58c8d9e9c027dbd6ef9ebc9e9926a42eb9c7b972ce87c57b8a26463`.
One eu-west-1 run returned 532 cold. On a repeat, app one recorded
one miss and one write. App two recorded one hit and no write.
Both returned the same 10510-byte stylesheet. A dynamic theme filter
bypassed Redis. Flush returned 200 and the rebuild returned 532.
In us-east-1 both the normal and binary seed returned 532 cold.
The binary build was
`7c00579ec0e6a8a8951844a21210260e9cf4771593dbffbe77df0d7af3a0f237`.
The cause remains open. These builds predate the final namespace guard.
Provider inventory showed zero apps, binaries and secrets after cleanup.
Both dedicated Redis databases were removed.

### CLI compatibility

The packed 0.7.2 candidate at fc46e9c8 passed tests/wasix-edge/npm-prepare-smoke.sh
against the modified operator with a local asset response and test pin.
The checks covered archive refusal, both MySQL preparations and backup and
restore. The Redis option belongs to the research scripts. It adds no flag
to the CLI. These are functional checks, outside the conformance rounds.
