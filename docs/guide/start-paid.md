# Start here on Workers Paid: one site, one command

This page makes one WordPress site on your Cloudflare account with the MySQL option. The site is one Worker. Its database is MySQL on PlanetScale, billed through Cloudflare. You need no clone of this repository.

On Workers Free, use [Start here (Workers Free)](start-here.md) instead. For every other way to install, see [Other ways to install](other-ways-to-install.md).

## At a glance

- **Plan.** Workers Paid ($5 a month). Workers Free is refused: Cloudflare rejects the Worker upload with code 100328, and without that setting PHP stops at the 10 ms CPU limit ([#2195](https://github.com/skyphusion-labs/pagefeather/issues/2195), [limits](limits.md#the-npm-package-npx-pagefeather)).
- **What it costs a month.** The figures come from [cost.md](cost.md), read on the dates shown. Prices change. Check them before you rely on them.
  - Workers Paid: $5 (read 2026-11-06).
  - One PlanetScale PS-10 database made through Cloudflare: about $39 on the Cloudflare bill (measured 2026-11-09). PS-10 is the smallest MySQL plan (read 2026-12-08).
  - So one site is about $44 a month.
  - **The database bills until it is deleted,** also when nobody visits the site. `worker remove` does not delete it (see [Remove the site](#remove-the-site)). Traffic is extra and metered.
- **Limits, measured.**
  - Every query costs about 15 ms and a post save makes about 100 of them. WooCommerce admin screens and bulk product edits take seconds ([limits: #1078](limits.md#woocommerce-admin-screens-and-bulk-product-edits-are-slow-on-the-mysql-option-1078); [#2083](https://github.com/skyphusion-labs/pagefeather/issues/2083)).
  - One MySQL query may take at most 30 s ([limits: #1359](limits.md#a-database-query-is-cut-off-after-30-s-on-the-mysql-option-1359)).
  - The first request after a quiet spell can take 3 to 9 seconds more ([#1169](https://github.com/skyphusion-labs/pagefeather/issues/1169)). This command uploads the site without its `/_pf/` remote packs, so the first requests are slower still ([limits](limits.md#the-npm-package-npx-pagefeather)).
  - `worker add` takes at least 2 minutes. It reads "no Worker with this name" twice, 120 s apart, because the account answers inconsistently for about 2 minutes after a write ([limits](limits.md#the-npm-package-npx-pagefeather)).
  - Conformance of this build, from other install paths: WordPress 20.5 of 22 (median of 6 runs) and the REST API 214 of 214 on approach A; WooCommerce 184 of 229 on WfP kind a ([results, run #2068](../results.md#2068-conformance-on-every-tier-sprint-cf1209); [limits](limits.md#which-tier-and-the-b-dosql-limits)). This one-Worker command has not been run end to end on a Paid account yet ([limits](limits.md#the-npm-package-npx-pagefeather)).
  - You add plugins when you deploy, not from wp-admin ([plugins and themes](plugins-and-themes.md)).
  - All known limits: [limits](limits.md).
- **Remove it.** [Remove the site](#remove-the-site) below. It is two commands, and then you delete the database.

## What you need

- A Cloudflare account on **Workers Paid**, with a **workers.dev** name chosen (Cloudflare asks the first time you open **Workers & Pages**). Check the plan first: see [Check the plan](#check-the-plan).
- Node.js 22 or later. The command stops at once on an older Node and runs nothing.
- `pscale`, the PlanetScale command line, and a PlanetScale account. The steps to get both are in [Get PlanetScale through Cloudflare](onboarding.md#get-planetscale-through-cloudflare).
- A Cloudflare API token and, for PlanetScale, a service token. The permission list is in [Start here: MySQL, step 1](start-here-mysql.md#step-1-set-up-cloudflare-in-your-browser). The groups this command calls are Workers Scripts, Workers KV Storage, Workers R2 Storage, Hyperdrive and Hyperdrive PlanetScale Setup, all Edit. They are named from the code, not measured with a token that has only these groups. Set an end date on the token and delete it when you are done. Cloudflare has no narrower scope than the account, so use a separate test account if the account holds other work.
- A computer with macOS or Linux. On Windows, use WSL.

Every secret comes from the environment. The command refuses a secret on the command line.

## Check the plan

<!-- CHANGES AFTER #1747: this section is replaced by one sentence. The one command will run the plan check before onboard. -->

Today the plan check runs inside `worker add`, after `onboard` has made the database. On Workers Free, `onboard` would make a billed PlanetScale database and then `worker add` would refuse. So check the plan yourself before you start: in the Cloudflare dashboard, go to **Workers & Pages**, then **Plans**, and read the plan name. It must say **Workers Paid**.

## Make the site

Run these in an empty folder. Put your values in place of the dots. Choose a short site name in place of `my-site`: lower-case letters, digits and hyphens.

<!-- CHANGES AFTER #1747: the commands below are the lines the one command will replace. -->

```sh
mkdir my-site && cd my-site
export CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... PSCALE_ORG=...
export PLANETSCALE_SERVICE_TOKEN_ID=... PLANETSCALE_SERVICE_TOKEN=...
npx pagefeather@<version> onboard planetscale --name my-site --out onboard.env
HYPERDRIVE_ID=$(sed -n 's/^HYPERDRIVE_ID=//p' onboard.env)   # read one value; never `source` onboard.env
PLACEMENT=$(sed -n 's/^PLACEMENT=//p' onboard.env)
npx pagefeather@<version> worker add --kind a my-site --hyperdrive "$HYPERDRIVE_ID" --placement "$PLACEMENT" --token-file ./my-site.token
```

- **The version.** Put a pinned `pagefeather@<version>` on every command, never a bare `npx pagefeather` ([why](onboarding.md#the-npm-package-no-clone)). The `worker` command is on `main` and in no release yet: the latest release, 0.4.3, does not have it (`git tag --contains 45dc1bbb` lists no tag, read 2026-12-11). Use the first release after 0.4.3. Until then, run it from a clone as `node bin/pagefeather.mjs worker add ...`.
- `onboard` makes the PlanetScale database and the Hyperdrive config. It prints no secret. Its output file has only the config id and the region.
- `worker add` makes the Worker, marks it as yours (the tag `pagefeather-standalone`), and installs WordPress. It prints a JSON summary with the site address.
- **It never prints the admin password.** It writes `my-site.admin.json` (mode 600) with the user and the password. Log in, change the password, then delete that file.
- **Exit codes.** 0 is done. 2 is a refusal, and nothing was made. 3 means something was left behind, and the message names it.
- `worker add` refuses a name that already exists, also one that you made by hand. It never overwrites a Worker.

## Open your site

- **Your site:** the address in the JSON, `https://my-site.<your-workers.dev-name>.workers.dev`.
- **wp-admin:** add `/wp-admin/` to that address. The user is `admin`. The password is in `my-site.admin.json`.

## Remove the site

**This deletes the site, and the database step cannot be undone.** Make a copy of your content first if you want to keep it.

1. Delete the Worker:

   ```sh
   npx pagefeather@<version> worker remove my-site
   ```

   It acts only on a Worker that carries the `pagefeather-standalone` mark. It deletes the Worker and its cache namespace. It never deletes the database, the Hyperdrive config or the media bucket, and it says so. `--delete-data` is refused for this kind. If you run it within 2 minutes of `worker add`, it may refuse because of the account's read lag. Wait 3 minutes and run it again.
2. Delete the database. A database that is kept still bills.

   ```sh
   pscale database delete <database> --org "$PSCALE_ORG" --force
   ```

   `<database>` is the `PS_DATABASE` value in `onboard.env`. `--force` is needed when there is no terminal ([why](onboarding.md#get-planetscale-through-cloudflare)). The Hyperdrive config `my-site` stays on your account until you delete it too ([how](../../deploy/onboard/README.md)).
3. Delete the token file `my-site.token` and the admin file `my-site.admin.json`, and delete the API token in Cloudflare.

## Other ways to install

Many sites on one account, a clone with `deploy.sh`, import of an existing site, and the one-click manager: see [Other ways to install](other-ways-to-install.md).
