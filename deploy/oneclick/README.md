# Pagefeather site manager

Make WordPress sites in your own Cloudflare account, from a page that looks like WordPress admin. You do not need to run a command.

> **Status: released.** The first release, [v0.1.0](https://github.com/skyphusion-labs/pagefeather/releases/tag/v0.1.0) (2026-11-13), publishes the WordPress bundle that this site manager installs. #414 (the Add Site admin) and #416 (the Deploy button) are closed. No row in [results.md](../../docs/results.md) records a run of the button itself yet: our own site manager is deployed by a workflow ([deploy/oneclick-live](../oneclick-live/README.md)), not by the button.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/skyphusion-labs/pagefeather/tree/main/deploy/oneclick)

Everything runs in your own Cloudflare account, and Cloudflare bills you directly. Pagefeather has no service of its own and no paid plan.

## Before you click

You need these things:

1. **A Cloudflare account** and **a GitHub or GitLab account.** The button copies this code into a new repository in your GitHub or GitLab account.
2. **Workers for Platforms.** Your sites run on this Cloudflare plan. It costs $25 a month, and plan for the Workers Paid plan ($5) beside it: $30 a month for the account, for two or more sites ([cost.md](../../docs/guide/cost.md)). [Open this page in Cloudflare](https://dash.cloudflare.com/?to=/:account/workers-for-platforms) and buy it. Do this first, or the button fails.
3. **A key for the site manager.** [Create the key in Cloudflare](https://dash.cloudflare.com/?to=/:account/api-tokens&permissionGroupKeys=%5B%7B%22key%22%3A%22workers_scripts%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22workers_kv_storage%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22workers_r2%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22account_settings%22%2C%22type%22%3A%22read%22%7D%5D&name=Pagefeather%20site%20manager). The page is filled in for you. Select **Continue to summary**, then **Create Token**. Copy the key. Cloudflare shows it only once.

## Click the button

The setup page asks for two values:

- **ADMIN_EMAIL**: your email address.
- **PAGEFEATHER_KEY**: the key from step 3.

Keep the other names as they are. Select **Create and deploy**. Wait until the deploy is done.

## Turn on sign-in protection

The site manager refuses everyone until Cloudflare checks your email when you sign in. Do these steps one time:

1. Turn on Zero Trust. [Open Zero Trust in Cloudflare](https://one.dash.cloudflare.com/). Type a team name (your business name is fine). Choose the **Free** plan. Cloudflare asks for a card, but the Free plan costs nothing.
2. In Cloudflare, go to **Workers & Pages**. Select **pagefeather**. Select **Access**, then **Protect this Worker behind Access**. Choose **All traffic**. Let in only your email address. Select **Apply Access**.
3. Open your site manager at `https://pagefeather.<your-name>.workers.dev`. Sign in with your email. Cloudflare sends you a code.

## Get the WordPress files

The site manager downloads WordPress from a Pagefeather release. `wrangler.toml` names that release with three settings. After each release, the project fills them in this repository. If they are set in your copy, go to step 6. If they are empty, or you want another release, set them as follows.

1. Open the [latest release](https://github.com/skyphusion-labs/pagefeather/releases/latest). Note its version, for example `vX.Y.Z`.
2. In the release's files, open `SHA256SUMS`. Copy the long value on the line that ends in `manifest.json`.
3. For a store, also open `a.SHA256SUMS`. Copy the long value on the line that ends in `a.manifest.json`.
4. In the new repository that the button made, edit `wrangler.toml`. Set `BUNDLE_VERSION` to the version, `BUNDLE_MANIFEST_SHA256` to the value from step 2, and `A_BUNDLE_MANIFEST_SHA256` to the value from step 3. All three must come from the same release.
5. Save the change to the repository. Wait until Cloudflare deploys it again.
6. In the site manager, open **Site Health** and select **Get WordPress files**.

## Make your first site

1. Do the steps in [Get the WordPress files](#get-the-wordpress-files) first.
2. Open **Add New Site**. Type a site name. For WooCommerce, select **This site is a store**. A store needs your own MySQL database, so do the steps in [A store](#a-store-the-hyperdrive-store-recommended) first.
3. Select **Add New Site**. When it is done, copy the password. It is shown only once.
4. Select **Log In**. This is your new site's own WordPress admin.

## A store: the Hyperdrive store (recommended)

For a store, choose the **Hyperdrive store**, whatever the number of shoppers. The site manager selects it for you. It keeps the store's data in your own MySQL 8 database, through Cloudflare Hyperdrive.

You can still choose the **Standard store**, which uses the built-in database in Cloudflare. WooCommerce on it is [experimental and unsupported](../../docs/guide/limits.md#woocommerce-on-the-built-in-database-is-experimental-and-unsupported-4557). If a checkout fails and the shopper tries again, the store can get a second order and a second payment. It can also lose a write when many people edit the store at the same time.

1. Make a MySQL 8 database. PlanetScale is a supported option (one Cloudflare bill, but slower: about twice the queries a page, pagefeather#2083); use **one database for each store**. Make it in AWS `us-east-1` (the database region is `aws:us-east-1`, `PLACEMENT=aws:us-east-1`), and connect through the direct host `us-east.connect.psdb.cloud`, port 3306. There is no `sql_mode` to set and nothing to turn off: the site manager reads the provider you chose in **Databases** and sets the store's per-statement `sql_mode` (`ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION`) itself, and leaves the options-versions table off, because Vitess cannot make its triggers. You cannot type a `sql_mode`. The provider must match the server name: a PlanetScale database connects through a host that ends in `.connect.psdb.cloud`, and the manager refuses any other pairing. Another choice is Azure Database for MySQL (Flexible Server), with a separate database for each store (one server can hold many databases). On Azure, set the server parameter `sql_mode` to `ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION`, and keep SSL on.
2. In Cloudflare, make a Hyperdrive configuration for the database, with caching off. Cloudflare keeps the database password. The site manager never asks for it and never sees it.
3. Give the key the **Hyperdrive Read** permission: in Cloudflare, edit the key and add **Hyperdrive Read**. The key link in step 3 above does not add it for you. **Site Health** shows when the key can read Hyperdrive.
4. In the site manager, open **Databases**. Paste the configuration's ID, and enter the **database region**: the cloud and the region where the database server runs, for example `aws:us-east-1` (PlanetScale in AWS US East) or `azure:westus2` (Azure West US 2). The store's code then runs next to its database (#1063). Measured on 2026-11-20 (#1054), a store whose code ran across the country from its database was 2 to 5 times slower. Then, in **Add New Site**, select **This site is a store** and the database. A new store needs the region.

A database connected before the region existed shows **Set your database region for faster pages** in **Databases**. Its stores keep serving as they are. Set the region there, and every store on that database moves next to it with no re-install: the site manager changes the stores' placement in place. If one store cannot be moved, the answer names it; select **Set region** again.

Each Hyperdrive store keeps its tables under its own prefix (`wp_<name>_`). A separate database per store is the recommended setup. On **Azure and other MySQL** hosts, several stores can share one database (for a host that gives you only one), each under its own prefix; they then share one login, so each store can read the others' tables. On **PlanetScale** the manager refuses a second store on a database that already holds one: stores on one PlanetScale database share one login too, and a database is cheap, so make one per store. A PlanetScale database is the server name (compared in plain form: capitals, one trailing dot and white space are ignored) and the database name together, so two Hyperdrive configurations with the same stored server and database names count as one database. The database name is compared exactly as stored, so another spelling of it (other capitals or a `@primary` suffix, for example) passes this check; whether PlanetScale then serves the same database was not measured (#1762). The optimized host and a regional host can reach the same PlanetScale database. The manager compares those host names separately. It reads the origin of the selected configuration at add time and uses stored origins for the other configurations. If you change an origin in Cloudflare, reconnect it in the manager before adding another store. Two organisations that use one database name on one regional host can also be refused. The check reads the site map at the moment of the add: two adds sent at the same instant can both pass (one owner behind Access makes that unlikely), and a database server name that is not in a plain form is refused with a plain message. If the database already holds a WordPress site under the new store's prefix, the store is not made: choose another database or site name, or remove those tables first. If adding a store fails, the site manager removes what it made in Cloudflare. It never changes your database or your Hyperdrive configuration.

## What to know

- Each site has an address like `https://wp-<name>.<your-name>.workers.dev`. Your own domain is not available yet.
- Email from your sites is off until you connect a domain.
- Each site comes with its plugins and themes. You cannot add new ones from WordPress admin yet.
- To move content from another WordPress site, open **Import** in the site manager.

## For developers

This directory is self-contained, because the button builds only this directory. `vendor/` holds byte-identical copies of the Pagefeather code the site manager runs (`deploy/provision`, `deploy/release/bundle-manifest.mjs`, `deploy/wfp/dispatcher/worker.js`). After a change to one of those files, run `deploy/oneclick/sync-vendor.sh`; `tests/button-test.mjs` fails until you do.

| File | What it is |
| --- | --- |
| `worker.mjs` | The Worker entry. It imports the site front-door code as text. |
| `admin.mjs` | The request handler: the owner check first, then the screens and the API. |
| `auth.mjs` | Who may use it: `ctx.access` from Cloudflare Access, and `ADMIN_EMAIL`. |
| `sites.mjs` | Add a site through `vendor/provision`, list sites, Site Health, and each site's front door. |
| `bundle.mjs` | Get the WordPress files from a release, checked against the pinned `manifest.json` (and, when `A_BUNDLE_MANIFEST_SHA256` is set, the Hyperdrive store files, checked against the pinned `a.manifest.json`). |
| `ui.mjs` | The screens in the wp-admin look, the CSS and the one script. |
| `scripts/ensure-namespace.mjs` | Run by `npm run deploy`: makes the `pagefeather` dispatch namespace if it is missing. |
| `wrangler.toml`, `package.json`, `.dev.vars.example` | The Worker config, the pinned Wrangler, and the two values the setup page asks for. |

Configuration: `PAGEFEATHER_KEY` and `ADMIN_EMAIL` are secrets. `CF_ACCOUNT_ID` and `ACCESS_AUD` are optional vars. `BUNDLE_VERSION` and `BUNDLE_MANIFEST_SHA256` name the WordPress release and the SHA-256 of its `manifest.json`. `A_BUNDLE_MANIFEST_SHA256` is the SHA-256 of `a.manifest.json` of the same release, for Hyperdrive stores. The key's permissions and what the code does with them are in `deploy/provision/HARDENING.md`, "The one-click site manager key".

`RELEASE_BASE` (optional) replaces the release host, `https://github.com/skyphusion-labs/pagefeather/releases/download` by default (`bundle.mjs`). It must NOT be a `workers.dev` address on the same Cloudflare account as the site manager: Cloudflare refuses a Worker's `fetch()` to another Worker on the same account's `workers.dev` with HTTP 404 `error code: 1042` (measured 2026-11-22, #1049). Use a host outside that zone, for example the release bucket's public `r2.dev` URL.

Tests (from the repository root):

```sh
node deploy/oneclick/tests/admin-test.mjs     # the site manager, with a stub Cloudflare API
node deploy/oneclick/tests/button-test.mjs    # vendor copies, self-containment, the pin, the setup values
deploy/oneclick/tests/dryrun-test.sh          # the front-door code is bundled as text (pinned Wrangler, no account)
```

To see the screens locally, run `wrangler dev` here with `ADMIN_EMAIL` set and an `[access.dev]` block that holds a test identity. That block needs Wrangler 4.154.0 or later; the pinned 4.107.0 does not read it. Without it, every screen answers 403, as it should.
