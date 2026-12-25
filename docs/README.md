# Docs

This page is the map. The repository holds a framework you run on your own Cloudflare account, and the research behind that framework.

**[Pagefeather 0.7.2](https://github.com/skyphusion-labs/pagefeather/releases/tag/v0.7.2) is out** (pre-alpha, 2026-12-21). Start with [WordPress on Workers Free](guide/start-here.md) or [MySQL on Workers Paid](guide/start-paid.md). See the [release test results](results/runs/3756-cli-candidate.md) for the install and restore cases tested before publication.

## Two paths

| Path | Who it is for | Landing page |
| --- | --- | --- |
| **WordPress / LAMP** | Install a site, log in, day-2 work, plain limits and cost | [Guide](guide/README.md) |
| **Engineering** | Workers, Durable Objects, Hyperdrive, conformance, measured results, IaC | [Engineering](engineering/README.md) |

Start with the [CLI and platform list](../README.md#where-it-runs). The guides below cover the checkout tools and platform requirements. The
[Bunny deployment guide](../deploy/bunny/README.md) covers Bunny.net Edge Scripting.
The [Wasmer Edge guide](../research/wasmer-edge/README.md) covers the WASIX engine on
Wasmer. The [FastEdge CLI guide](../deploy/fastedge/README.md) covers the deployment steps. The [standard WASI guide](../research/wasi-edge/README.md) covers Gcore
FastEdge. The [Azion CLI guide](../deploy/azion/README.md) covers private WordPress
and WooCommerce staging with SQLite or managed MySQL. The [local Deno runtime](../runtime/deno/README.md) runs one site on a loopback
address. Each guide states its measured limits.

Friendly never means selling. Each capability states its limit next to it. Measured figures link to [results.md](results.md) or the evidence page they came from.

## WordPress / LAMP (easy path)

- [guide/start-here.md](guide/start-here.md). Install one site with the built-in database, log in, and know the limits.
- [guide/start-here-mysql.md](guide/start-here-mysql.md). The MySQL option for a WooCommerce store (#1077). Pagefeather is pre-alpha: test with it, and do not run a real shop on it yet.
- [guide/move-to-azure.md](guide/move-to-azure.md). Move a Free blog to an approach A site on Azure MySQL (tested from Paid only, #1750).
- [guide/from-lamp.md](guide/from-lamp.md). A LAMP WordPress host, mapped onto this stack.
- [guide/adopt-existing-site.md](guide/adopt-existing-site.md). Move an existing WordPress site from a LAMP host to an approach A site on Azure MySQL (not yet proven on a live account, #1748).
- [guide/plugins-and-themes.md](guide/plugins-and-themes.md). How to add, update, and remove plugins and themes.
- [guide/operator.md](guide/operator.md). Day one on Workers for Platforms: scripts, updates, and teardown.
- [guide/byo-domain.md](guide/byo-domain.md). A customer's own domain.
- [guide/onboarding.md](guide/onboarding.md). Approach A notes, from a MySQL choice to a site. It also has the npm path, with no clone ([the npm package](guide/onboarding.md#the-npm-package-no-clone)).
- [guide/framework.md](guide/framework.md). The multi-tenant framework overview.
- [guide/cost.md](guide/cost.md). Plan limits, and the monthly cost.
- [guide/limits.md](guide/limits.md). What does not work yet.
- [support-matrix.md](guide/support-matrix.md). Each WordPress and WooCommerce feature, per tier and per deploy path.

## Engineering path

The [engineering landing](engineering/README.md) indexes research, measurements, designs, results, and history. The pages stay at their current paths under `docs/`. Old paths that moved into `guide/` keep stubs at the old location.

Short pointers:

- [results.md](results.md). Every deploy and test that backs a measured cell. New runs are files in `docs/results/runs/`.
- [conformance.md](engineering/conformance.md). How the WordPress and WooCommerce suites are run.
- [prior-art.md](engineering/prior-art.md). Credit for the projects this work builds on.
- [limits-engineering.md](engineering/limits-engineering.md). Limits for an engineer or operator only.

Runbooks for a maintainer: [the conformance run on every tier](runbooks/conformance.md), [the WfP Pro WAF proof](runbooks/wfp-pro-waf-proof.md), [where test sites go and the harness guard](runbooks/test-sites.md), [the live import proof](runbooks/import-proof.md), [release the npm package](runbooks/npm-release.md) and [the npx exit proof](runbooks/npx-exit-proof.md).

The code sits next to the tool: `deploy/provision`, `deploy/onboard`, `deploy/wfp`, `deploy/zone`, and `research/` ([research/README.md](../research/README.md)).
