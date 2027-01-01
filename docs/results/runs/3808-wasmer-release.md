## Wasmer Edge packaged PHP and release recovery (#3808)

| Id | Plan | Date (UTC) | Wrangler | Command | Result |
| --- | --- | --- | --- | --- | --- |
| #3809 private release | Wasmer Edge, managed MySQL in fr-roub1 | 2026-12-21 | n/a | `deploy-example.py` sequence below | First deploy timed out. Diagnostics, resume, update, rollback and removal passed. |

The macOS arm64 client used Wasmer CLI 7.6.0, the deployment code at
`0d5f19d0c3652cf2432babc4086d22a4b7f4fcd2` and the v0.7.1 WASIX
php.wasm with SHA-256
`69c1e8cd304ea90ce90d434cc410f6fd694d1df1c1e61a0cdcca871dfc6f3c9f`.
The private app had no upload volume or custom hostname.

```sh
operator=research/wasmer-edge/deploy-example.py
for dir in "$site" "$candidate"; do
  python3 "$operator" prepare "$dir" --engine "$engine" --owner "$owner" \
    --name "$name" --admin-email operator@example.com --managed-mysql \
    --region fr-roub1 --woocommerce
done
python3 "$operator" deploy "$site"
python3 "$operator" check "$site" --diagnose
python3 "$operator" deploy "$site"
python3 "$operator" update "$site" "$candidate"
python3 "$operator" check "$site"
python3 "$operator" rollback "$site"
python3 "$operator" check "$site"
```

The first deploy exited 1 with a read timeout. The stage was unknown.
Diagnostics returned HTTP 200 for the runtime, database and WordPress.
The second deploy resumed the existing app. It verified PHP 8.3.36,
WordPress 7.2, WooCommerce 11.2.1, the stored origin and MySQL 8.4.13-13
over TLS. The release marker changed from `4938fe200e9b801bc929c1a1`
to `5bb3762a85f8b12d696d889c` and back. All checks after the timeout
exited 0. The packages used the same PHP binary and separate release markers.

For #3814, a client wrapper at `21eea0f7cf26ef3409f8359f53c4ffd13e8cf18f`
discarded the successful install reply on the restored site and raised
TimeoutError. The operator verified the original release with one status
read. Ping, database, install and status each ran once and returned 200.
This controlled loss on an already installed site does not identify the
cause of the first timeout.

The operator removed the disposable app with
`remove "$site" --confirm "$owner/$name" --discard-database`. Read-back
found no app or app database listing. The local WASIX test measured
script reuse. The hosted checks did not measure OPcache hits, latency,
checkout or upstream conformance.
