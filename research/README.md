# research

`spikes/` is now `research/` (#1841).

Research prototypes and research gates. Each one answered a question about running WordPress on Cloudflare, and its findings are written up in `docs/`. These are not the product; the product is the Pagefeather framework (`deploy/provision` and `deploy/wfp`, documented in [docs/guide/framework.md](../docs/guide/framework.md)).

- `b1-boot` can PHP compiled to WebAssembly boot and run in a Worker, and reach D1. Findings: [docs/research/approach-b.md](../docs/research/approach-b.md).
- `c1-woo-container` stock WordPress plus WooCommerce in a Cloudflare Container, SQLite on disk replicated to R2 by Litestream, for real checkout. Retired (#214), but `VARIANT=c1` still deploys it; see its README. Findings: [docs/research/approach-c1.md](../docs/research/approach-c1.md).
- `wp-cli-1258` a local harness that checks whether the real `wp-cli.phar` runs in the PHP runtime (issue #1258). Write-up: [docs/research/spikes/wp-cli-1258.md](../docs/research/spikes/wp-cli-1258.md).
- `bq1211-boot-stmt-probe` why a statement on a boot request costs 2.5x a warm one (#2202, sprint bq1211): a token-gated probe Worker, a runner that deploys, samples, tears down and reads every resource back 404, and a seed. The lead runs it; nothing here runs in CI except its offline tests.
- [bunny-edge](bunny-edge/README.md) tests whether the Pagefeather engine can serve WordPress with Bunny Database and fit the Edge Scripting limits.
- [wasi-edge](wasi-edge/README.md) checks PHP and WordPress core code in a standard WASI HTTP component.
- [cold-start](cold-start/README.md) asks where the time goes when a page has to start PHP, and which change removes the most of it. Method only, no results yet.
- `tx` and `http` two research gates (SQL transactions through `$wpdb`, issue #60; the HTTP bridge). They need a built site and, for the HTTP gate, an echo server. Findings: [docs/research/approach-b.md](../docs/research/approach-b.md).

The WordPress runtime that these prototypes grew into is `runtime/` (it was `spikes/b2-wordpress`).
