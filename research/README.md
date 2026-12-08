# research

`spikes/` is now `research/` (#1841).

Research prototypes and research gates. Each one answered a question about running WordPress on Cloudflare, and its findings are written up in `docs/`. These are not the product; the product is the Pagefeather framework (`deploy/provision` and `deploy/wfp`, documented in [docs/guide/framework.md](../docs/guide/framework.md)).

- `b1-boot` can PHP compiled to WebAssembly boot and run in a Worker, and reach D1. Findings: [docs/research/approach-b.md](../docs/research/approach-b.md).
- `c1-woo-container` stock WordPress plus WooCommerce in a Cloudflare Container, SQLite on disk replicated to R2 by Litestream, for real checkout. Retired (#214), but `VARIANT=c1` still deploys it; see its README. Findings: [docs/research/approach-c1.md](../docs/research/approach-c1.md).
- `wp-cli-1258` a local harness that checks whether the real `wp-cli.phar` runs in the PHP runtime (issue #1258). Write-up: [docs/research/spikes/wp-cli-1258.md](../docs/research/spikes/wp-cli-1258.md).
- `tx` and `http` two research gates (SQL transactions through `$wpdb`, issue #60; the HTTP bridge). They need a built site and, for the HTTP gate, an echo server. Findings: [docs/research/approach-b.md](../docs/research/approach-b.md).

The WordPress runtime that these prototypes grew into is `runtime/` (it was `spikes/b2-wordpress`).
