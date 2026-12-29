# Start here on Workers Paid: one site, one command

This page makes one WordPress site on your Cloudflare account with the MySQL option. The site is one Worker. Its database is a MySQL you choose. You reach it through Hyperdrive. You need no clone of this repository.

For `site add --db mysql`, choose one of these options. If you give both or neither, the command exits 2 before it creates anything.

- `--attach <id> --placement <provider>:<region>` uses your own MySQL, through a Hyperdrive config you already have. We recommend Azure Database for MySQL: make the config with `db create azure` and the MySQL client ([onboarding](onboarding.md#step-1-choose-a-mysql-provider)). You can also get one from `pagefeather onboard external`, or make it by hand.
- `--create planetscale`: the command makes a PlanetScale database and the Hyperdrive config first. PlanetScale is a supported option: one Cloudflare bill, but slower. It has no triggers, so the object cache versions are off and a page runs about twice the queries ([#2083](https://github.com/skyphusion-labs/pagefeather/issues/2083), [table #2097](https://github.com/skyphusion-labs/pagefeather/issues/2097); measured 2026-12-12: 31 statements a request on Azure, 62 on PlanetScale, [#2300 pair](https://github.com/skyphusion-labs/pagefeather/issues/2300#issuecomment-7650106841)).

A server with the MySQL 8 default `sql_mode` refuses some WordPress tables. From the next release, a new site gets `HYPERDRIVE_SQL_MODE=ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION` when you set none ([#4514](https://github.com/skyphusion-labs/pagefeather/issues/4514)). On 0.8.0, set that variable in the environment of `site add` on such a server.

On Workers Free, use [Start here (Workers Free)](start-here.md) instead. For every other way to install, see [Other ways to install](other-ways-to-install.md).

## At a glance

- **Plan.** Workers Paid ($5 a month). Workers Free is refused: Cloudflare rejects the Worker upload with code 100328, and without that setting PHP stops at the 10 ms CPU limit ([#2195](https://github.com/skyphusion-labs/pagefeather/issues/2195), [limits](limits.md#the-npm-package-npx-pagefeather)).
- **What it costs a month.** The figures come from [cost.md](cost.md), read on the dates shown. Prices change. Check them before you rely on them.
  - Workers Paid: $5 (read 2026-11-06).
  - Your own MySQL: what your host charges. This page does not price it.
  - If you choose Azure (`--attach` with an Azure config): the Azure server bills you apart from Cloudflare. The lines are in [cost.md](cost.md#the-mysql-option-the-database-server).
  - If you choose `--create planetscale`: one PlanetScale PS-10 database made through Cloudflare, about $39 on the Cloudflare bill (measured 2026-11-09). PS-10 is the smallest MySQL plan (read 2026-12-08). With the $5, that is about $44 a month for that choice.
  - **A database that bills bills until it is deleted,** also when nobody visits the site. `site remove` does not delete it (see [Remove the site](#remove-the-site)). Traffic is extra and metered.
- **Limits, measured.**
  - Every query costs about 15 ms and a post save makes about 100 of them. WooCommerce admin screens and bulk product edits take seconds ([limits: #1078](limits.md#woocommerce-admin-screens-and-bulk-product-edits-are-slow-on-the-mysql-option-1078); [#2083](https://github.com/skyphusion-labs/pagefeather/issues/2083)).
  - One MySQL query may take at most 30 s ([limits: #1359](limits.md#a-database-query-is-cut-off-after-30-s-on-the-mysql-option-1359)).
  - The first request after a quiet spell can take 3 to 9 seconds more ([#1169](https://github.com/skyphusion-labs/pagefeather/issues/1169)). This command uploads the site with its `/_pf/` remote packs ([limits](limits.md#the-npm-package-npx-pagefeather)).
  - `site add` takes at least 2 minutes. It reads "no Worker with this name" twice, 120 s apart, because the account answers inconsistently for about 2 minutes after a write ([limits](limits.md#the-npm-package-npx-pagefeather)).
  - Conformance for 0.8.0, from a checkout and not from this command (round cqjdbq, 2026-12-25, main `c7ee6ba5`, one run each): approach A passed WordPress 103 of 118, WooCommerce 217 of 229 and the REST API 214 of 214; WfP kind a passed 103 of 118, 216 of 229 and 214 of 214 ([results](../results.md), the `#2548` rows with boxes `cqjdbqp-b01` and `cqjdbqw-b01`). The published 0.8.0 package is not measured (2026-12-25).
  - This one-Worker command last ran live on the published 0.7.1 (run ls1220, #3469, 2026-12-20, [rows](../results/runs/3469-ls1220-cli-matrix.md)): `--create planetscale` passed once on a Paid account, and the `--attach` attempts to a PlanetScale database failed ([#3539](https://github.com/skyphusion-labs/pagefeather/issues/3539)). It is not measured on a later release (2026-12-25).
  - A failed checkout can lead to a second order and a second payment on the retry. We measured this on the built-in database with an injected failure. It is not tested on MySQL ([#4542](https://github.com/skyphusion-labs/pagefeather/issues/4542)).
  - You cannot add plugins from wp-admin. `site add` takes no plugin or theme input; other install paths add them at deploy time ([plugins and themes](plugins-and-themes.md)).
  - All known limits: [limits](limits.md).
- **Remove it.** [Remove the site](#remove-the-site) below. It is two commands, and then you delete the database.

## Latency

<!-- latency:begin run=cq61u7 -->
**Latency, run cq61u7** (2026-12-21, build d273d4ba, mode canary, 60 s per step). Tier: Paid, MySQL option (`p-approach-a`).

| Route | Clients | p50 ms | p95 ms | Requests | 4xx | 5xx | Timeouts |
| --- | --- | --- | --- | --- | --- | --- | --- |
| browse | 1 | 261 | 1388 | 119 | 0 | 0 | 0 |
| browse | 100 | 645 | 1230 | 3660 | 0 | 0 | 0 |
| cached | 1 | 209 | 532 | 229 | 0 | 0 | 0 |
| cached | 100 | 624 | 1161 | 3693 | 0 | 0 | 0 |
| uncached | 1 | 1379 | 3298 | 37 | 0 | 0 | 0 |
| uncached | 100 | 1817 | 5173 | 2437 | 0 | 0 | 0 |

The p50 and p95 cover answered requests (any HTTP status). A request with no HTTP answer (a timeout or a broken connection) has no latency and counts only under Timeouts.

The numbers come from one test box in one region at one time. The run file: [`docs/results/latency/cq61u7.md`](../results/latency/cq61u7.md).

Latency is being worked on, and it is one reason Pagefeather is pre-alpha.
<!-- latency:end -->

## Before you install

- The site gets a `workers.dev` address. There is no `site hostname` command for this install ([support matrix](support-matrix.md)).
- Mail and a rate limiting rule need your own domain (a zone), and `site add` has no option for a domain or a mail sender. On a `workers.dev` site with no sender, mail is dropped while `wp_mail()` still says it was sent ([#2623](https://github.com/skyphusion-labs/pagefeather/issues/2623); [limits](limits.md#the-top-60-plugins-sprint-pc1202)).
- `site add` takes no plugin or theme input ([#3247](https://github.com/skyphusion-labs/pagefeather/issues/3247)).

## What you need

- A Cloudflare account on **Workers Paid**, with a **workers.dev** name chosen (Cloudflare asks the first time you open **Workers & Pages**). Check the plan first: see [Check the plan](#check-the-plan).
- Node.js 22 or later. The command stops at once on an older Node and runs nothing.
- A MySQL database you can reach, and its Hyperdrive config id. If you do not have one, `npx pagefeather@0.8.0 db attach external --name <config-name>` makes the config for a MySQL you already run ([onboarding](onboarding.md)).
- Only if you choose `--create planetscale`: `pscale`, the PlanetScale command line, and a PlanetScale account. The steps to get both are in [Get PlanetScale through Cloudflare](onboarding.md#get-planetscale-through-cloudflare).
- A Cloudflare API token and, for `--create planetscale`, a service token. This is what each step needs. The lists are named from the code (`deploy/provision/standalone.mjs`), not measured with a token that has only these groups:
  - **Make the Hyperdrive config** (`onboard`): Hyperdrive Edit. With `--create planetscale` also Hyperdrive PlanetScale Setup Edit. For PlanetScale or Azure also SSL and Certificates Write (account scope).
  - **Make the site** (`site add --db mysql`): Workers Scripts Edit, Workers KV Storage Edit and Workers R2 Storage Edit. With `--attach <id>` also Hyperdrive (the command reads the config you give it; Edit includes read). With `--create planetscale` also Hyperdrive Edit, Hyperdrive PlanetScale Setup Edit and SSL and Certificates Write (account scope).
  - **Remove the site** (`site remove`): the same three, and Cloudflare Pages Read. The command reads your Workers and your Pages projects to prove that nothing else uses the cache namespace. Without Pages Read, 0.7.2 deletes the Worker, keeps the namespace and exits 3 ("another script could not be read"). 0.8.0 and later instead exit 2 and delete nothing: give the permission and run it again.
  - **Delete the bucket and the Hyperdrive config by hand** (step 3 of [Remove the site](#remove-the-site)): Workers R2 Storage Edit and Hyperdrive Edit.

  The full permission list for the clone path is in [Start here: MySQL, step 1](start-here-mysql.md#step-1-set-up-cloudflare-in-your-browser). Set an end date on the token and delete it when you are done. Cloudflare has no narrower scope than the account, so use a separate test account if the account holds other work.
- A computer with macOS or Linux. On Windows, use WSL.

Every secret comes from the environment. The command refuses a secret on the command line.

## Check the plan

`site add` checks the plan first, before it makes anything. On Workers Free it stops with exit 2 and makes no database.

It checks your flags even before that. With neither `--attach` nor `--create planetscale`, or with both, it exits 2 and makes no request.

## Make the site

Run these in an empty folder. Put your values in place of the dots. Choose a short site name in place of `my-site`: lower-case letters, digits and hyphens.

If Ctrl-C interrupts the token prompt and hides terminal input, run `stty echo` to restore it.

```sh
mkdir my-site && cd my-site
```

Run this block alone. Then run the next block.

```sh
printf 'Cloudflare API token: '
if stty -echo; then
  IFS= read -r CLOUDFLARE_API_TOKEN && export CLOUDFLARE_API_TOKEN
  stty echo
  printf '\n'
else
  printf '%s\n' 'Run this prompt in a terminal that supports stty.' >&2
fi
```

```sh
export CLOUDFLARE_ACCOUNT_ID=...
# Your own MySQL, through a Hyperdrive config you have:
npx pagefeather@0.8.0 site add my-site --db mysql --attach <config-id> --placement <aws|gcp|azure>:<region> --token-file ./my-site.token
```

To make a PlanetScale database instead (a supported option: one Cloudflare bill, but slower), give `--create planetscale` and the PlanetScale values in place of `--attach` and `--placement`:

```sh
export PSCALE_ORG=... PLANETSCALE_SERVICE_TOKEN_ID=... PLANETSCALE_SERVICE_TOKEN=...
npx pagefeather@0.8.0 site add my-site --db mysql --create planetscale --token-file ./my-site.token
```

In 0.8.0 `worker` is the old spelling of `site`: `worker add --kind a ... --hyperdrive <id>` is `site add ... --db mysql --attach <id>`, and `--planetscale` is `--create planetscale`. The old spelling works with a note and is removed in 0.9.0. Do not run `site` on 0.6.0.

- **The version.** Put a pinned `pagefeather@<version>` on every command, never a bare `npx pagefeather` ([why](onboarding.md#the-npm-package-no-clone)). These examples target `pagefeather@0.8.0`. The one-Worker `site add --db mysql` command last ran live on the published 0.7.1 ([#3469](https://github.com/skyphusion-labs/pagefeather/issues/3469), 2026-12-20). It is not measured on 0.7.2 or later (2026-12-25). The `worker` command first shipped in 0.5.0 ([#2230](https://github.com/skyphusion-labs/pagefeather/issues/2230); `npx -y pagefeather@0.5.0 worker --help` exits 0, run 2026-12-14). A release before 0.5.0 does not have it. Only for such a version, run it from a clone as `node bin/pagefeather.mjs worker add ...`. A clone has no pinned bundle, so first build one: `BUNDLE_ENGINE=a deploy/release/build-bundle.sh <folder>` (2 min 48 s on the laptop, measured 2026-12-11). Then set `A_BUNDLE_DIR=<folder>/modules` on the `worker add` line. Without it, the command refuses and makes nothing ([A_BUNDLE_DIR](onboarding.md#step-3-add-a-type-a-site)).
- The command checks the plan and fetches the bundle. With `--create planetscale` it creates the database and Hyperdrive config. It then creates the Worker, installs WordPress and checks the site. The text summary shows the site address and check result. Save the `database.name` value if you created a database. To get JSON instead, include `--json` when you run the command.
- With `--attach <id>`, no database is made and the placement is required.
- **It never prints the admin password.** It writes `my-site.admin.json` (mode 600) with the user and the password. Log in, change the password, then delete that file.
- **Exit codes.** 0 is done. 1 means the site was made but the post-install check failed; the site stays, and the message says how to run the check again. 2 is a refusal: no flag or both flags, or a stop before the database step, made nothing; a stop after a `--create planetscale` database step names the Hyperdrive config and the PlanetScale database left behind (the database bills until you delete it). 3 means something was left behind or the site was not yet reachable for the check, and the message names it.
- `site add` refuses a name that already exists, also one that you made by hand. It never overwrites a Worker.

## Open your site

- **Your site:** the address next to `url:`, `https://my-site.<your-workers.dev-name>.workers.dev`.
- **wp-admin:** add `/wp-admin/` to that address. The user is `admin`. The password is in `my-site.admin.json`.

## Remove the site

**This deletes the site. Deleting a database cannot be undone.** Make a copy of your content first if you want to keep it.

1. Delete the Worker:

   ```sh
   npx pagefeather@0.8.0 site remove my-site --keep-data
   ```

   It acts only on a Worker that carries the `pagefeather-standalone` mark. It deletes the Worker and its cache namespace. It never deletes the database, the Hyperdrive config or the media bucket, and it says so. `--delete-data` is refused for this kind. If you run it within 2 minutes of `worker add`, it may refuse because of the account's read lag. Wait 3 minutes and run it again.
2. Delete the database if you made one only for this site. A database that is kept still bills. For your own MySQL, use your host's tools. For a PlanetScale database made by `--create planetscale`:

   ```sh
   pscale database delete <database> --org "$PSCALE_ORG" --force
   ```

   `<database>` is `database.name` in the text summary of `site add`, or `result.report.database.name` with `--json`. `--force` is needed when there is no terminal ([why](onboarding.md#get-planetscale-through-cloudflare)). The Hyperdrive config `my-site` stays on your account until you delete it too (step 3).
3. Delete the media bucket and the Hyperdrive config. `site remove` keeps both. Run these in a clone of this repository, with `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` set (the token needs Workers R2 Storage Edit and Hyperdrive Edit). The bucket is named `pf-sa-<site>-media`. Delete its files first, because Cloudflare refuses to delete a bucket that is not empty. The Hyperdrive id is `HYPERDRIVE_ID` in `onboard.env`, or the `--attach` value you gave to `site add`:

   ```sh
   ./deploy/wr r2 bucket list                              # find pf-sa-my-site-media
   # empty the bucket (dashboard: R2, the bucket, Settings, or any S3 tool), then:
   ./deploy/wr r2 bucket delete pf-sa-my-site-media
   ./deploy/wr hyperdrive delete <hyperdrive-id>
   ```

   This cannot be undone. The media files of the site are in that bucket.
4. Delete the token file `my-site.token` and the admin file `my-site.admin.json`, and delete the API token in Cloudflare.

## Other ways to install

Many sites on one account, a clone with `deploy.sh`, import of an existing site ([adopt it on Azure MySQL](adopt-existing-site.md)), and the one-click manager: see [Other ways to install](other-ways-to-install.md).
