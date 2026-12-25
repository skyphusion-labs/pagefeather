# Guide

**New here? Pick your plan.** [Workers Free: Start here](start-here.md). [Workers Paid: Start here](start-paid.md). Each page covers how to install a site, how to log in, the limits and how to remove it. Every other way is on [Other ways to install](other-ways-to-install.md).

**On Workers Free and want the MySQL option?** [Move a Free blog to Azure MySQL](move-to-azure.md) (a new site and a copy, tested from Paid only).

**Plugins and themes:** you add them when you deploy, not in wp-admin. [How to add, update and remove them](plugins-and-themes.md).

This page helps you pick a path. It is for you if you want to run a WordPress site, or a WooCommerce site, on Cloudflare. The research behind the figures lives on the [engineering pages](../engineering/README.md). The full list of pages is the [docs map](../README.md).

## Which path is for you

**Recommended: the MySQL option** (WfP kind a, or approach A; [Start here: MySQL](start-here-mysql.md)). You choose the host. PlanetScale is a supported option: one Cloudflare bill, but slower (about twice the queries a page; [#2083](https://github.com/skyphusion-labs/pagefeather/issues/2083)). The built-in database below is for small or simple sites; its limits and the open defects are on the [limits page](limits.md#which-tier-and-the-b-dosql-limits).

### One site (built-in database)

You want one site. It is a WordPress site. WooCommerce on it is [experimental and unsupported](limits.md#woocommerce-on-the-built-in-database-is-experimental-and-unsupported-4557). Deploy with `deploy/deploy.sh` on Workers Paid or on Workers Free. Set `VARIANT=b-dosql`.

- Workers Paid is $5 a month. Workers Free costs nothing, with lower limits ([cost](cost.md)).
- On Workers Free, start with plain WordPress. A [shell deploy with the pack store](../results/runs/3212-woo-shop-free.md) activated WooCommerce and completed eight orders. Memory resets still put writes at risk (#1572). On Workers Paid it installs ([measured](https://github.com/skyphusion-labs/pagefeather/issues/1861#issuecomment-7618217358)); placing an order was not tested. Editing a WooCommerce store in wp-admin also does not fit Free's memory ([#638](https://github.com/skyphusion-labs/pagefeather/issues/638)).
- One site handles about 5 uncached requests a second. Cached pages do not count toward that ([evidence](../research/perf-dosql.md#what-sets-b-dosqls-limit)).
- WooCommerce here is experimental and unsupported. Any store uses the MySQL option ([why](limits.md#woocommerce-on-the-built-in-database-is-experimental-and-unsupported-4557)).

Manual: [Start here](start-here.md). Every setting is in the [deploy reference](../../deploy/README.md).

### Many sites

You want more than one site on one account. Deploy with `deploy/wfp`, on Workers for Platforms. Each site is a built-in database site.

- A Workers for Platforms account costs $30 a month for two or more sites ([cost](cost.md#cost-of-a-pagefeather-workers-for-platforms-account)).
- Each site still has the same uncached rate and WooCommerce limits as one site above.

Manual: [Operator guide](operator.md). Framework detail (SaaS zone and the provisioning Worker): [framework](framework.md).

No clone? On a SaaS zone, the npm package `pagefeather` makes approach A sites with `npx`: [Onboarding, the npm package](onboarding.md#the-npm-package-no-clone), and its [limits](limits.md#the-npm-package-npx-pagefeather).

### Provisioning Worker (HTTP)

A Worker can mint sites over HTTP (`deploy/provision/worker.mjs`). This is not the Start here path. The poke invite uses the CLI paths above.

- Code can mint `kind: wp` and `kind: a` ([#1456](https://github.com/skyphusion-labs/pagefeather/pull/1456)).
- Free single-site through this Worker: **UNBUILT** (wrong surface).
- Measured HTTP Path A after hardening: **UNBUILT** ([#1458](https://github.com/skyphusion-labs/pagefeather/issues/1458)). A Worker-made site is not the measured `deploy/wfp` site ([#328](https://github.com/skyphusion-labs/pagefeather/issues/328)).
- Hyperdrive on Free: **Fail**, measured ([#2195](https://github.com/skyphusion-labs/pagefeather/issues/2195)): the Worker upload is refused (code 100328), and without the `cpu_ms` setting PHP stops at the 10 ms CPU limit (`exceededCpu`).

Manual: [Provision from a Worker](framework.md#provision-from-a-worker).

### A real store (MySQL)

You want a WooCommerce store. Pagefeather is pre-alpha: test with it, and do not run a real shop on it yet. Use the MySQL option (approach A). PHP runs in a Worker. Your MySQL is reached through Hyperdrive. Deploy with `deploy/deploy.sh` and `VARIANT=a`.

- Workers Paid only ($5 a month), plus a MySQL host you choose ([cost](cost.md)). PlanetScale is a supported option: one Cloudflare bill, but slower (#2083).
- This path does not run on Workers Free (measured, ([#2195](https://github.com/skyphusion-labs/pagefeather/issues/2195))). Cloudflare refuses the Worker upload with code 100328, after Terraform and the build ran, so run `deploy/destroy.sh` then. Without the `cpu_ms` setting, PHP stops at the 10 ms CPU limit. On Free, use the built-in database above.
- Checkout and admin screens have measured timing limits ([limits](limits.md)).

Manual: [Start here: MySQL](start-here-mysql.md). More notes: [Onboarding](onboarding.md).

The management service (`pagefeather manage`, new in 0.8.0) is Preview: [what it serves](../../management/README.md).

## Day-2 pages

- A customer's own domain: [Bring your own domain](byo-domain.md).
- Coming from a LAMP host: [From a LAMP WordPress host](from-lamp.md).
- Move an existing WordPress site to the MySQL option on Azure: [Adopt an existing site](adopt-existing-site.md).
- What does not work yet: [Known limitations](limits.md). Please read it before you build.
