# Onboarding: from "I want a site" to a running site on the MySQL option

**Status: current.** Both pieces have merged: the onboarding step (PR #242) and `site add --kind a` (PR #243). The commands below are the real ones.

This page is for you if you want to run WordPress or WooCommerce sites on your own Cloudflare account, on the path that scales out: the MySQL option ([evidence and design](../research/approach-a-overview.md)). If you would rather have zero outside infrastructure, the b-dosql kind in [framework.md](framework.md) is simpler; it needs no onboarding step.

**Names on this page.** The MySQL option is approach A in the engineering docs (PHP in a Worker, MySQL through Hyperdrive), and a site of that kind is `--kind a`. The built-in database option is `b-dosql`.

**One store, with `deploy/deploy.sh`?** [Start here: the MySQL option](start-here-mysql.md) has the steps. This page is for many sites on Workers for Platforms.

**Plugins and themes:** you add them when you deploy, not in wp-admin. [How to add, update and remove them](plugins-and-themes.md).

## The idea in one paragraph

Approach A needs a MySQL database, and you choose where it lives. An onboarding step takes that choice and makes one Hyperdrive configuration for it. After that, you can make as many type-a sites as you want, and each one uses that configuration. So you make the provider choice once, and then each site is one command.

## The flow

```
1. Choose a MySQL provider
        |
2. Onboarding: set up the Hyperdrive configuration for that provider
        |
3. Add a site of type "a" against that configuration   (repeat for each site)
        |
4. Check the site, then use it
```

### Step 1: choose a MySQL provider

Pick the one that suits you. The short table below is enough to choose. The full table, with measured speed and cost, is the [evidence](../research/approach-a-overview.md#choose-a-database-provider).

| Choice | Pick it when |
| --- | --- |
| PlanetScale, billed through Cloudflare (the default for a new site) | You want one Cloudflare bill and the least to manage. |
| Azure Database for MySQL (legacy) | Only the existing pc1202 run uses it, until #1705. Do not start a new site on it. |
| An existing managed MySQL you already have | You already run Azure, PlanetScale, or another managed host. |

Do not stand up a VPS only to host MySQL for approach A. Prefer a managed host.

Before step 2, have these ready:

- A Cloudflare account on **Workers Paid** (our approach-A build does not run on Free).
- A Cloudflare API token that can edit Hyperdrive and Workers.
- For the provider you chose: its host name, a database name, a user and a password. A public server needs SSL. A server behind a Cloudflare Tunnel needs the Access service token instead.
- The database region, so the Worker can be placed next to it.

### Step 2: set up the Hyperdrive configuration

The onboarding step reads your provider choice and makes the Hyperdrive configuration. It exists because a few settings are easy to get wrong by hand, and each one costs you speed or correct data. It handles them for you:

- It uses the database **host name**, not the IP address. By IP, every query measured about 6 times slower.
- It turns the Hyperdrive **query cache off**. The default cache serves stale WordPress reads.
- It sets the right `sql_mode` handling for a strict provider (PlanetScale, Azure MySQL 8.0). See the [details](../research/approach-a2.md).
- For PlanetScale it uses the direct host, not the optimized host.
- It places the Worker in the region of the database.

Output of this step: the id of one Hyperdrive configuration, plus the `SQL_MODE` the provider needs. Step 3 takes both as input.

Set your Cloudflare account id and an API token that can edit Hyperdrive, then run the onboarding step for your provider. `<provider>` is one of `azure`, `planetscale`, `vultr`, `external`:

```sh
export CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=...
node deploy/onboard/onboard.mjs <provider> --name wpref-db --out onboard.env
```

It prints a JSON summary and writes `onboard.env` (mode 0600), which holds `HYPERDRIVE_ID` and `SQL_MODE` (the file carries no secret, only the config id and the mode string). `SQL_MODE` is set for PlanetScale only, whose Vitess engine is strict. Azure is relaxed at the server during onboarding, so its `SQL_MODE` stays empty, as it does for the other providers. Add `--dry-run` to print the plan without creating anything. See [deploy/onboard/onboard.mjs](../../deploy/onboard/onboard.mjs) (PR #242).

### PlanetScale for a new site

This is the default path for every new site, throwaway and test site (ps1204, #1707). Use one PlanetScale database per site. You can start with no PlanetScale account. The bill for the database goes to your Cloudflare account, not to a card on PlanetScale.

#### Get PlanetScale through Cloudflare

**Before you start.** You need four things. The steps below make each one.

1. **A PlanetScale account, its organization, and `pscale` on your computer.** The organization needs no card on file.
2. **A Cloudflare API token with the right permissions.** See the token list in [Start here: the MySQL option, step 1](start-here-mysql.md#step-1-set-up-cloudflare-in-your-browser). Two lines matter for PlanetScale: Account, **Hyperdrive PlanetScale Setup**, and Account, **Hyperdrive**, Edit. Measured by the lead on 2026-12-05 (#1742): the Cloudflare call `createDatabaseSignature` needs Hyperdrive PlanetScale Setup, and a token with only Hyperdrive Edit is refused (HTTP 403). Hyperdrive Edit is still needed, to make and delete the Hyperdrive configuration.
3. **No dashboard link between PlanetScale and Cloudflare.** Measured on 2026-12-05 (#1742): the database was made through the API on an organization that never did the dashboard flow. If this headless path stops working, the fallback is the dashboard: in Cloudflare, go to **Storage & databases**, then **Postgres & MySQL (Hyperdrive)**, then **Create PlanetScale database**. This fallback is the documented one; the headless path is not (see "Limits" below).
4. **A way to confirm that the database is billed by Cloudflare.** The last step below does it.

**1. Sign up at PlanetScale.** Open [planetscale.com](https://planetscale.com) in your browser and sign up. This makes your organization. You do not add a card.

A plain `pscale database create` does not work without a card. It stops with "unable to verify your credit card". The onboarding step does not use it. It asks Cloudflare to sign a request, and it makes the database with `pscale database create --cloudflare-billing`, so Cloudflare is the biller.

**2. Install `pscale`.** On macOS:

```sh
brew install planetscale/tap/pscale
pscale version
```

On Linux, download the `.deb` or `.rpm` from the [PlanetScale CLI releases](https://github.com/planetscale/cli/releases). Install it with `sudo dpkg -i` and the file name (Debian and Ubuntu), or `sudo rpm -i` and the file name. This is the text in PlanetScale's own [environment setup page](https://planetscale.com/docs/cli/planetscale-environment-setup), read on 2026-12-05. That page lists `brew install pscale` for macOS. We use the tap name because `deploy/onboard/tools.json` names it.

**3. Log in to PlanetScale.** Choose one way.

- **Log in as yourself.** It opens your browser:

  ```sh
  pscale auth login
  ```

- **Or use a service token.** Make it in the PlanetScale dashboard (Settings, then Service tokens), or with `pscale` after you log in as yourself. The commands below use `PSCALE_ORG`, your organization name. `pscale org list` shows it. Replace the dots with it.

  ```sh
  pscale org list
  export PSCALE_ORG=...
  pscale service-token create --name pagefeather --org "$PSCALE_ORG"
  ```

  Copy the token id and the token from the output. Then give the token the one access it needs. Replace the dots with the token id:

  ```sh
  export PLANETSCALE_SERVICE_TOKEN_ID=...
  pscale service-token add-access "$PLANETSCALE_SERVICE_TOKEN_ID" create_databases --org "$PSCALE_ORG"
  ```

  Then set the token for the onboarding step:

  ```sh
  export PLANETSCALE_SERVICE_TOKEN=...
  ```

  Measured by the lead on 2026-12-05 (#1742, pscale 0.360.0): the organization access `create_databases`, alone, was enough to make a Cloudflare-billed database and an admin password. `pscale org list` works with any service token. `pscale database list` does not, until the token has made a database. To delete a database later with a service token, it also needs `delete_databases`.

Steps 8 and the "Stop it" commands below use `PSCALE_ORG`, your organization name (`pscale org list` shows it). The onboarding step does not need it when you can see only one organization. If you did not set it above, set it now:

```sh
export PSCALE_ORG=...
```

**4. Set the Cloudflare token.** Use the token from [Start here, step 1](start-here-mysql.md#step-1-set-up-cloudflare-in-your-browser), with the PlanetScale Setup permission:

```sh
export CLOUDFLARE_API_TOKEN=...
```

**5. Check everything before you make anything.** This makes no database and no bill. It prints every failed check in one run, each with its fix:

```sh
node deploy/onboard/onboard.mjs planetscale --check
```

**6. Make the database and the Hyperdrive configuration.** Choose a short site name in place of `my-store`: lower-case letters, numbers and dashes. The database gets the same name. The onboarding step finds your PlanetScale organization (when you can see only one), your Cloudflare account id (when your token can see only one) and the placement for `us-east`, which is `aws:us-east-1`. It prints what it found. A variable you set yourself (`PSCALE_ORG`, `PS_DB_NAME`, `PS_REGION`, `CLOUDFLARE_ACCOUNT_ID`) wins.

```sh
node deploy/onboard/onboard.mjs planetscale --name my-store --out onboard.env
```

Without `PS_REGION`, the database is in `us-east` (AWS us-east-1) and the Worker connects to the direct host `us-east.connect.psdb.cloud`. The step never uses the optimized host `aws.connect.psdb.cloud`. The cluster size is `PS-10` (see "Cost" below).

**7. Add the site.** It needs the shared Workers for Platforms pieces from `up.sh` (once per account, see [operator.md](operator.md#day-one-an-empty-account-to-a-couple-of-sites)). It reads the placement from `onboard.env`, and it finds your Cloudflare account id from the token when the token can see only one account (#1745). It prints both. `ACCOUNT_ID` or `PLACEMENT`, set by you, wins.

```sh
KIND=a ONBOARD_ENV=onboard.env ./deploy/wfp/site add my-store
```

What this needs, and what it does not:

- **It needs no MySQL user and no MySQL password.** The site door adopts the Hyperdrive configuration that the onboarding step made (#1721). It reads the host, the database and the user back from that configuration, and it records the configuration id. `ONBOARD_ENV` names the file from step 6. The file holds only the configuration id, the SQL mode, the provider and the placement. It holds no secret.
- **It records the provider settings.** From the provider (`planetscale`), it derives `HYPERDRIVE_SQL_MODE` and `OBJECT_CACHE_VERSIONS`, and it records both with the site. A plain `site update` keeps them. See "Object cache versions" below.
- **One configuration belongs to one site.** `site remove` deletes the adopted configuration. Do not use the same `onboard.env` for a second site.
- **Terraform state is local by default.** It stays in your clone. See "State in R2" below if you want it in R2.

**8. Confirm that Cloudflare is the biller.** This reads the database back from PlanetScale. Use the same site name:

```sh
pscale api "organizations/$PSCALE_ORG/databases/my-store"
```

Look for `"cloudflare_billed": true` in the answer. Measured by the lead on 2026-12-05 (#1742): a database made this way reads `cloudflare_billed: true` and `plan: scaler_pro`. The organization itself still reads `valid_billing_info: false`; that is expected.

**Where the charge shows on the Cloudflare invoice is not measured.** We did not read a Cloudflare invoice with this charge on it. Do not rely on this page for that line. Check your Cloudflare billing page after the first month.

**Cost.** The database is PS-10. It costs about $39 a month for each database ([cost.md](cost.md)). It runs until you delete it. A site you do not use still costs this.

**Stop it.** Remove the site first, then delete the database and read it back:

```sh
./deploy/wfp/site remove my-store
pscale database delete my-store --org "$PSCALE_ORG" --force
pscale database show my-store --org "$PSCALE_ORG"
```

The last command must answer that the database is not found. If it shows the database, it is still running, and it still costs money.

#### Object cache versions

For a PlanetScale site, `OBJECT_CACHE_VERSIONS` is off. You do not set it. `deploy/provision/provider-caps.mjs` says PlanetScale cannot make triggers (Vitess has none), so the versions table cannot exist. `site add` derives the flag from the provider and records it. A plain `site update` keeps it (#1721, #1728).

Do not set `OBJECT_CACHE_VERSIONS=1` on PlanetScale. Measured on ggc.sh on 2026-12-05 (#1713): with it on, every request reads a table that does not exist, and no guest page is cached (`cf-cache-status: BYPASS`). The sites made by `site add` have it off. A site that was made before #1721 does not: run `site update` on it with `OBJECT_CACHE_VERSIONS=0`.

The same record keeps `HYPERDRIVE_SQL_MODE`. PlanetScale is strict, and without it a product query fails with errno 3065.

#### State in R2

By default, Terraform keeps the state of the sites in your clone. To keep it in R2, set `WFP_STATE=r2`. This needs Terraform 1.10 or later, and an R2 bucket named `wp-on-cf-tfstate` in your account. The name is fixed in `deploy/wfp/lib.sh`, and Terraform does not make the bucket. Without the R2 credentials below, Terraform fails with "No valid credential sources found".

The credentials are an S3 key made from your API token, as `tests/conformance/box-job.sh` does it. The key id is the token id. The secret is the SHA-256 of the token value. Replace the dots with your Cloudflare account id.

```sh
export ACCOUNT_ID=...
export AWS_ACCESS_KEY_ID=$(curl -q -s -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT_ID/tokens/verify" | python3 -c 'import json, sys; print(json.load(sys.stdin)["result"]["id"])')
export AWS_SECRET_ACCESS_KEY=$(printf %s "$CLOUDFLARE_API_TOKEN" | shasum -a 256 | cut -d' ' -f1)
export WFP_STATE=r2
```

Use the same three variables on every later `site` command for that site.

#### Limits of this path

- The headless path is not documented by Cloudflare or PlanetScale. It is the `createDatabaseSignature` call, and `pscale database create --cloudflare-billing`. It works today (measured 2026-12-05, pscale 0.360.0). If it changes, use the dashboard fallback in "Before you start".
- PS-10 is a paid plan. Cloudflare bills it. A database made for a test costs money until you delete it.
- `createDatabaseSignature` makes nothing by itself (measured 2026-12-05: the Hyperdrive configs and the databases were the same before and after four calls).

Other limits: a mysqldump loads as it is, except the `SET UNIQUE_CHECKS` line, which PlanetScale refuses (VT12001); `deploy/import/mysql-prepare.py` already drops it (it skips every conditional comment). Measured by the lead on 2026-12-04: the pinned sample store loaded (52 tables, 2609 products, 900 orders, 1 user). A table can lag across pooled connections, so an install may need a re-run.

### Step 3: add a type-a site

A type-a site is a user Worker that runs WordPress and talks to the database through the Hyperdrive configuration from step 2. In the tests, each site used its own table prefix in a shared database.

There are two commands. Use the one that fits your account.

**With no SaaS zone: `deploy/wfp/site`.** It makes the site in your dispatch namespace, as a type-a site when you set `KIND=a` (#1319). Without `KIND=a` it makes a b-dosql site. It needs the shared pieces from `up.sh` once per account ([operator.md](operator.md#day-one-an-empty-account-to-a-couple-of-sites)). For the Hyperdrive configuration from step 2, give it `ONBOARD_ENV=onboard.env`. It then needs no database user and no password, it reads `PLACEMENT` from that file, and it finds `ACCOUNT_ID` from the token when the token sees one account (#1745). See [deploy/wfp/README.md](../../deploy/wfp/README.md#kind-a-an-approach-a-site-in-the-namespace-1319) and the PlanetScale steps above.

```sh
KIND=a ONBOARD_ENV=onboard.env ./deploy/wfp/site add myshop
```

**With a SaaS zone: `deploy/provision/cli.mjs`.** A type-a site on a SaaS zone is made by the provisioning core. Without `WFP_SAAS_ZONE_ID` the CLI refuses the site, because nothing would route to it (#294).

The CLI needs these settings. It finds the first two itself (#1777), the rest you set:

| Setting | Where it comes from |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` | The token from [Start here, step 1](start-here-mysql.md#step-1-set-up-cloudflare-in-your-browser). For this path it also needs **Zone, DNS, Edit** on your SaaS zone: the CLI writes the site's routing record there. |
| `CLOUDFLARE_ACCOUNT_ID` | Found from the token when it sees one account (as `deploy/wfp/site` does, #1745). With more than one account the CLI stops and lists them; then set it. `onboard.env` sets it too. |
| `WFP_KV_ID` | Found as the KV namespace titled `wp-wfp-sites`, the site map that `deploy/wfp/up.sh` makes. Set it to use another. |
| `WFP_NAMESPACE` | The dispatch namespace. The default is `wp-wfp`. The CLI checks it exists. |
| `WFP_SAAS_ZONE_ID` | The zone id of your SaaS zone. Required. |
| `WP_HOSTNAME` | The site's host name, `<name>.<your SaaS zone>`. |
| `A_BUNDLE_DIR` | The folder of the built approach A bundle's modules. Build it once: `BUNDLE_ENGINE=a deploy/release/build-bundle.sh <an empty folder>`, then use that folder's `modules` directory (see [deploy/release/README.md](../../deploy/release/README.md)). No script downloads a published copy. The provisioning Worker reads its copy from the R2 bucket `wp-provision-bundles`, under `bundles/a/current/`. |
| `A_PACKS_DIR` | The folder with the bundle's remote packs: `a.remote-packs-index.json` and the packs it lists. The default build writes them to `<the folder you built into>/release`, next to `modules`, so leave this unset when `A_BUNDLE_DIR` is that build's `modules` folder: the CLI looks in `<A_BUNDLE_DIR>/../release`. Set it only when you moved the release folder. The CLI checks each pack's path, size and sha256 against the index and uploads the packs with the site. A default build's pack zips in `modules` are empty, so a bundle with no index beside it is refused before anything is made (the site would answer 503 `no-assets`). A build made with `OPCACHE_REMOTE=0` has no packs and needs no folder. |
| `DNS_WAIT_S` | Optional. After the CLI writes the site's routing record, it waits up to this many seconds (default `180`) for a public resolver (Cloudflare DoH) to answer for the host name, and only then installs. This keeps your own resolver from caching "no such host". `0` skips the wait. If the time runs out, the install is still tried; when it fails, the CLI prints the finish step and how to flush the resolver cache. |

Before it makes anything, the CLI checks all of this and reports every problem in one message: the account, the site map, the namespace, the bundle folder and its main module (`index-a-lean.js`), the remote packs next to it (present and matching their index), and that the token can read the zone's DNS records. That last check proves the token reaches the zone and reads DNS. Cloudflare has no read-only test for DNS write, so a token with DNS Read only passes it and fails when the record is written.

Put your SaaS zone id and your SaaS zone name in place of the dots:

```sh
. ./onboard.env
export WFP_SAAS_ZONE_ID=... WP_HOSTNAME=myshop.<your SaaS zone>
export A_BUNDLE_DIR=<the modules folder of the built bundle>   # its release folder beside it is found by itself
node deploy/provision/cli.mjs add --kind a myshop --hyperdrive "$HYPERDRIVE_ID" --token-file ./myshop.token
```

`add` prints the admin address, user and password once (#1779); copy the password then. `--token-file` saves the site token to a new file, mode 600 (a file that already exists is refused). You need that token to run the post-install check by hand or to finish a failed install, and it cannot be read back from the Worker. If the install fails, `add` exits 1 and prints the one step that finishes it.

`--hyperdrive` is required for `--kind a` (it is the config id from onboarding). The CLI reads the configuration: a PlanetScale host gives the provider (and from it the SQL mode and the object cache versions off, #1722) and, for a direct host such as `us-east.connect.psdb.cloud`, the placement `aws:us-east-1` (#1766). It prints what it found. For another provider, `--placement` is required (#1063): the database's region as `<aws|gcp|azure>:<region>`, for example `azure:westus2`, so the Worker runs next to its database. Measured on #1054, a Worker across the country from its database was 2 to 5 times slower. `--placement none` places none, on purpose. `--hyperdrive-sql-mode` is only for a strict provider that the CLI cannot tell from the host. There is no SQLite migration step: the database lives in your provider, not in a Durable Object. See [deploy/provision/cli.mjs](../../deploy/provision/cli.mjs) (PR #243).

Compare with the b-dosql kind, which is `site add --kind wp` in [framework.md](framework.md).

### Step 4: check the site

After a site is added:

- The home page answers 200.
- The install ran: a user exists and the tables are in the database (the check `/_install` reports `installed: true` with `user_id: 1`; on a strict server a bad `sql_mode` shows `user_id: 0`).
- For a store, turn on WooCommerce in wp-admin, as on any WordPress host, and run a test checkout.

`site add` reports the deployed Worker URL. Check the site by hand: `curl -sI https://<worker>.workers.dev/` for a 200, and open `/_install` to confirm `installed: true` with `user_id: 1`.

## If something goes wrong

| What you see | Likely cause | Where it is explained |
| --- | --- | --- |
| Every query is slow (40 ms or more) | Hyperdrive was given an IP address, not a host name | [details](../research/approach-a.md) |
| "DNS lookup failed" just after you made the record | The new DNS record is not ready yet; wait a few minutes | [details](../research/approach-a.md) |
| Port 3306 is closed though the firewall rule exists | The server's own firewall (for example `ufw`) | [details](../research/approach-a.md) |
| Install says `installed` but there is no user | A strict `sql_mode` on the server | [details](../research/approach-a2.md) |
| Edits show late or old data appears | The Hyperdrive query cache is on | [details](../research/approach-a2.md) |
| First install or WooCommerce activation fails once on PlanetScale | Schema lag across pooled connections; run it again | [details](../research/approach-a-overview.md) |

## What this page does not cover

- Billing or a sign-up flow. This repository has no funnel; your own Cloudflare account runs everything (see the root `CLAUDE.md`).
- Moving a site between kinds. See `deploy/import/README.md` for importing a dump.

## Status of this page

Current as of the merge of PR #242 (onboarding) and PR #243 (`site add --kind a`). The commands above are the real ones. If a flag changes, update this page from the two files it links.
