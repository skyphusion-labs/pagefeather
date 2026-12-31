# Onboarding: from "I want a site" to a running site on the MySQL option

**Status: current.** Both pieces have merged: the onboarding step (PR #242) and `site add --kind a` (PR #243). The commands below are the real ones.

**What it costs a month.** The figures come from [cost.md](cost.md), read on the dates shown. Prices change. Check them before you rely on them.

- **One site, with `deploy/deploy.sh`** ([Start here: the MySQL option](start-here-mysql.md)): Workers Paid, $5 (read 2026-11-06), plus your MySQL server. Your host bills you for the server. We recommend Azure Database for MySQL; its lines are in [cost.md](cost.md#the-mysql-option-the-database-server). If you choose PlanetScale, a PS-10 database made through Cloudflare is about $39 on the Cloudflare bill (measured 2026-11-09), so about $44 in all for that choice.
- **Many sites, on Workers for Platforms** (this page): the account costs $30 (Workers for Platforms Paid $25 plus Workers Paid $5, read 2026-11-06). Each site also has its own database. On Azure, a site can share one server, so the server cost is not repeated for each site ([cost.md](cost.md#the-mysql-option-the-database-server)). With PlanetScale that is about $39 each (measured 2026-11-09), so the total is $30 plus $39 for each site: about $69 with one site, about $108 with two. Another host bills you itself.
- **A database bills until it is deleted,** also when nobody visits the site. Traffic is extra and metered.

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

Pick the one that suits you. We recommend Azure Database for MySQL. The onboarding command still picks no provider for you: you must name one, and with none it exits 2. The short table below is enough to choose. The full table, with measured speed and cost, is the [evidence](../research/approach-a-overview.md#choose-a-database-provider).

| Choice | Pick it when |
| --- | --- |
| Azure Database for MySQL, Flexible Server (`azure`, recommended) | You want the faster page: Azure has triggers, so the object cache versions stay on. Azure bills you apart from Cloudflare. `onboard azure --name <site> --host <server> --placement azure:<region>` runs from the npm package with the MySQL client. Create the shared server first with `deploy/azure-mysql/`. |
| PlanetScale, billed through Cloudflare (supported, slower) | You want one Cloudflare bill and the least to manage, and you accept about twice the queries a page (no triggers, so `OBJECT_CACHE_VERSIONS` is off; [#2083](https://github.com/skyphusion-labs/pagefeather/issues/2083), [table #2097](https://github.com/skyphusion-labs/pagefeather/issues/2097); measured pair in [PlanetScale for a new site](#planetscale-for-a-new-site)). |
| Your own MySQL, through Hyperdrive (`external`) | You run MySQL already. It keeps the object cache versions on if it has triggers. |
| An existing managed MySQL you already have | You already run a managed host. Use `external` with its host. |

Do not stand up a VPS only to host MySQL for approach A. Use a managed host or one you already run.

Before step 2, have these ready:

- A Cloudflare account on **Workers Paid** (our approach-A build does not run on Free).
- A Cloudflare API token that can edit Hyperdrive and Workers.
- For the provider you chose: its host name, a database name, a user and a password. A public server needs SSL. A server behind a Cloudflare Tunnel needs the Access service token instead.
- The database region, so the Worker can be placed next to it.

### Step 2: set up the Hyperdrive configuration

The onboarding step reads your provider choice and makes the Hyperdrive configuration. It exists because a few settings are easy to get wrong by hand, and each one costs you speed or correct data. It handles them for you:

- It uses the database **host name**, not the IP address. By IP, every query measured about 6 times slower.
- It turns the Hyperdrive **query cache off**. The default cache serves stale WordPress reads.
- It sets the right `sql_mode` handling for a strict provider (PlanetScale). It does not change the `sql_mode` of an Azure server. A server made by [deploy/azure-mysql](../../deploy/azure-mysql/README.md) has a `sql_mode` that works. For any other Azure server, set the server parameter `sql_mode` to `ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION`, or set `HYPERDRIVE_SQL_MODE` to this value when you deploy the site. A new site made with `site add` or `deploy/deploy.sh` gets this value when you set none ([#4514](https://github.com/skyphusion-labs/pagefeather/issues/4514), [#4909](https://github.com/skyphusion-labs/pagefeather/issues/4909), not in a published npm release yet). For a live site, `deploy/deploy.sh` keeps what the Worker has, also when it has none. See the [details](../research/approach-a2.md).
- For PlanetScale it uses the direct host, not the optimized host.
- It places the Worker in the region of the database.

Output of this step: the id of one Hyperdrive configuration, plus the `SQL_MODE` the provider needs. Step 3 takes both as input.

Set your Cloudflare account id and an API token that can edit Hyperdrive (for `azure` and `planetscale`, also SSL and Certificates, Write), then run the onboarding step for your provider. `<provider>` is required and has no default. It is one of `aws`, `azure`, `external`, `gcp`, `planetscale`, `vultr`. With none, the command prints the list and exits 2:

```sh
export CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=...
node deploy/onboard/onboard.mjs <provider> --name wpref-db --out onboard.env
```

**Azure CLI sign-in with Pagefeather 0.8.0.** Install the Azure CLI and run `npx pagefeather@0.8.0 auth azure login` in an interactive terminal. Pagefeather runs [Azure CLI interactive login](https://learn.microsoft.com/en-us/cli/azure/authenticate-azure-cli-interactively) with subscription selection disabled for that command. Complete sign-in in the browser. Pagefeather hides the CLI output, including any device code. If no browser opens, run `az login --use-device-code` directly in a trusted terminal. Sign-in does not supply your MySQL password.

Run `npx pagefeather@0.8.0 auth azure status --json` to see the cached default subscription ID and tenant ID. It reads [az account list](https://learn.microsoft.com/en-us/cli/azure/account#az-account-list) without a refresh. This cannot prove the session is still valid. Sign in again if it expires. Use `az account set --subscription <id>` to change the default. Pagefeather refuses `--profile` for Azure.

To check token availability, run `npx pagefeather@0.8.0 auth azure status --live --json`. This can contact Azure. The [Azure CLI](https://learn.microsoft.com/en-us/cli/azure/account#az-account-get-access-token) selects only `expires_on` (UTC seconds since the Unix epoch) before writing output. Pagefeather exits nonzero on a failed command or a missing, malformed or expired timestamp. It never falls back to subscription metadata. Azure CLI can reuse a cached token, so success does not prove a resource will accept it or that access has not been revoked.

The Azure CLI owns the [credential cache](https://learn.microsoft.com/en-us/cli/azure/msal-based-azure-cli). Protect the [configuration directory](https://learn.microsoft.com/en-us/cli/azure/azure-cli-configuration) at `~/.azure` or the absolute path in `AZURE_CONFIG_DIR`. The cache is plaintext on macOS and Linux and encrypted on Windows. Pagefeather stores no copy. Run [az logout](https://learn.microsoft.com/en-us/cli/azure/reference-index#az-logout) to sign out.

**Azure checks the server name.** `onboard azure` makes the config with Hyperdrive TLS mode `VERIFY_IDENTITY` and the DigiCert Global Root G2 CA certificate. If Azure moves the server to a chain under another root, connections fail until the CA changes; the CA certificate cannot be deleted once used. Read [TLS to Hyperdrive](../../deploy/azure-mysql/README.md#tls-to-hyperdrive-measured-pagefeather2371) before you rely on it.

**Azure needs the region.** The region is not in the host name, so `onboard azure` cannot work it out. Give it with `--placement azure:<region>` (or `PLACEMENT=azure:<region>`), the region of your Azure MySQL server. It is required. With none, or a value that is not `<aws|gcp|azure>:<region>`, the command exits 2 and makes nothing: no request, no database. The command writes it to `onboard.env`, and step 3 reads it from there:

```sh
node deploy/onboard/onboard.mjs azure --name wpref-db --host <server>.mysql.database.azure.com --placement azure:westus2 --out onboard.env
```

Set `RG` to the resource group and `SRV` to the server name. Read the server's region display name, then look up the region code for the current subscription. See [Azure CLI server details](https://learn.microsoft.com/en-us/cli/azure/mysql/flexible-server#az-mysql-flexible-server-show) and [Azure CLI region lookup](https://learn.microsoft.com/en-us/cli/azure/account#az-account-list-locations).

```sh
loc=$(az mysql flexible-server show --resource-group "$RG" --name "$SRV" --query location --output tsv)
az account list-locations --query "[?displayName=='$loc'].name" --output tsv
```

Use the printed value after `azure:`. For example, use `--placement azure:eastus` if the command prints `eastus`.

The onboarding step reads `CLOUDFLARE_ACCOUNT_ID` (or `ACCOUNT_ID`). `deploy/deploy.sh`, on the [MySQL Start here](start-here-mysql.md#step-4-make-your-store) path, needs `ACCOUNT_ID`. Both hold the same account id.

It prints a JSON summary and writes `onboard.env` (mode 0600), which holds `HYPERDRIVE_ID`, `SQL_MODE` and `PLACEMENT` (the file carries no secret, only the config id, the mode string and the region; PlanetScale derives `PLACEMENT` from its region, Azure takes it from `--placement`). `SQL_MODE` is set for PlanetScale only, whose Vitess engine is strict. Azure is relaxed at the server, so its `SQL_MODE` stays empty, as it does for the other providers. Add `--dry-run` to print the plan without creating anything. See [deploy/onboard/onboard.mjs](../../deploy/onboard/onboard.mjs) (PR #242).

### PlanetScale for a new site

This is a supported option. We recommend Azure Database for MySQL instead (sprint az1212, #2300). PlanetScale: one Cloudflare bill, but slower. It has no triggers, so the object cache versions are off and a page runs about twice the queries ([#2083](https://github.com/skyphusion-labs/pagefeather/issues/2083), [table #2097](https://github.com/skyphusion-labs/pagefeather/issues/2097)). Measured on 2026-12-12 ([#2300 pair](https://github.com/skyphusion-labs/pagefeather/issues/2300#issuecomment-7650106841), raw data #2323): the same WordPress arm made a mean of 31 statements a request on Azure (median 22) and 62 on PlanetScale (median 49). Time per statement was about the same. Use one PlanetScale database per site. You can start with no PlanetScale account. The bill for the database goes to your Cloudflare account, not to a card on PlanetScale.

#### Get PlanetScale through Cloudflare

**Before you start.** You need four things. The steps below make each one.

1. **A PlanetScale account, its organization, and `pscale` on your computer.** The organization needs no card on file.
2. **A Cloudflare API token with the right permissions.** See the token list in [Start here: the MySQL option, step 1](start-here-mysql.md#step-1-set-up-cloudflare-in-your-browser). Three lines matter for PlanetScale: Account, **Hyperdrive PlanetScale Setup**; Account, **Hyperdrive**, Edit; and Account, **SSL and Certificates**, Write (the command finds or uploads the CA certificate before it makes the database). Measured on 2026-12-05 (#1742): the Cloudflare call `createDatabaseSignature` needs Hyperdrive PlanetScale Setup, and a token with only Hyperdrive Edit is refused (HTTP 403). Hyperdrive Edit is still needed, to make and delete the Hyperdrive configuration.
3. **No dashboard link between PlanetScale and Cloudflare.** Measured on 2026-12-05 (#1742): the database was made through the API on an organization that never did the dashboard flow. If this headless path stops working, the fallback is the dashboard: in Cloudflare, go to **Storage & databases**, then **Postgres & MySQL (Hyperdrive)**, then **Create PlanetScale database**. This fallback is the documented one; the headless path is not (see "Limits" below).
4. **A way to confirm that the database is billed by Cloudflare.** The last step below does it.

**1. Sign up at PlanetScale.** Open [planetscale.com](https://planetscale.com) in your browser and sign up. This makes your organization. You do not add a card.

A plain `pscale database create` does not work without a card. It stops with "unable to verify your credit card". The onboarding step does not use it. It asks Cloudflare to sign a request, and it makes the database with `pscale database create --cloudflare-billing`, so Cloudflare is the biller.

**2. Install `pscale`.** On macOS:

```sh
brew install planetscale/tap/pscale
pscale version
```

On Linux, download the package from the [PlanetScale CLI releases](https://github.com/planetscale/cli/releases) (`https://github.com/planetscale/cli/releases`). The file name is `pscale_<version>_linux_<arch>.deb` (Debian and Ubuntu) or the same name with `.rpm`. `<arch>` is `amd64` or `arm64`. Pick the latest `<version>`. Then install it. On Debian and Ubuntu:

```sh
sudo dpkg -i pscale_<version>_linux_<arch>.deb
pscale version
```

On a system with `rpm`, use `sudo rpm -i pscale_<version>_linux_<arch>.rpm`. Measured on 2026-12-11 (pi1211 stranger run): the latest release was 0.362.0, and `pscale_0.362.0_linux_amd64.deb` installed with `dpkg -i`. The steps below were measured on 0.360.0 (2026-12-08); a newer version worked in that run. The `.rpm` install was not run.

The install steps follow PlanetScale's own [environment setup page](https://planetscale.com/docs/cli/planetscale-environment-setup), read on 2026-12-05. That page lists `brew install pscale` for macOS. We use the tap name because `deploy/onboard/tools.json` names it.

**3. Log in to PlanetScale.** Choose one way.

- **Log in as yourself.** It opens your browser:

  ```sh
  pscale auth login
  ```

- **Or use a service token.** Make it in the PlanetScale dashboard (Settings, then Service tokens), or with `pscale` after you log in as yourself. The commands below use `PSCALE_ORG`, your organization name. `pscale org list` shows it. Replace the dots with it.

  ```sh
  pscale org list
  export PSCALE_ORG=...
  pscale service-token create --name pagefeather --org "$PSCALE_ORG" --ttl 86400
  ```

  The token expires after that many seconds (86400 is one day). `pscale` 0.360.0 refuses the command without `--ttl` (measured 2026-12-08, #1961).

  Copy the token id and the token from the output. Then give the token the one access it needs. Replace the dots with the token id:

  ```sh
  export PLANETSCALE_SERVICE_TOKEN_ID=...
  pscale service-token add-access "$PLANETSCALE_SERVICE_TOKEN_ID" create_databases --org "$PSCALE_ORG"
  ```

  Then set the token for the onboarding step:

  ```sh
  export PLANETSCALE_SERVICE_TOKEN=...
  ```

  Measured on 2026-12-05 (#1742, pscale 0.360.0): the organization access `create_databases`, alone, was enough to make a Cloudflare-billed database and an admin password. `pscale org list` works with any service token. `pscale database list` does not, until the token has made a database. **Do not add `delete_databases` to this token.** An organization access of `delete_databases` on a service token covers EVERY database of the organization, not only the one for this site. Give the token only the organization access `create_databases`. Use a short `--ttl` or delete the token after onboarding. PlanetScale adds database-level access, including `delete_database`, on the database this token creates. This was measured on 2026-12-08 with pscale 0.360.0 ([#1971](https://github.com/skyphusion-labs/pagefeather/issues/1971)).

Steps 8 and the "Stop it" commands below use `PSCALE_ORG`, your organization name (`pscale org list` shows it). The onboarding step does not need it when you can see only one organization. If you did not set it above, set it now:

```sh
export PSCALE_ORG=...
```

**4. Set the Cloudflare token.** Use the token from [Start here, step 1](start-here-mysql.md#step-1-set-up-cloudflare-in-your-browser), with the PlanetScale Setup permission:

If Ctrl-C interrupts the token prompt and hides terminal input, run `stty echo` to restore it.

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

**5. Check everything before you make anything.** This makes no database and no bill. It prints every failed check in one run, each with its fix:

```sh
node deploy/onboard/onboard.mjs planetscale --check
```

**6. Make the database and the Hyperdrive configuration.** Choose a short site name in place of `my-store`: lower-case letters, numbers and dashes. The database gets the same name. The onboarding step finds your PlanetScale organization (when you can see only one), your Cloudflare account id (when your token can see only one) and the placement for `us-east`, which is `aws:us-east-1`. It prints what it found. A variable you set yourself (`PSCALE_ORG`, `PS_DB_NAME`, `PS_REGION`, `CLOUDFLARE_ACCOUNT_ID`) wins.

```sh
node deploy/onboard/onboard.mjs planetscale --name my-store --out onboard.env
```

Without `PS_REGION`, the database is in `us-east` (AWS us-east-1) and the Worker connects to the direct host `us-east.connect.psdb.cloud`. The step never uses the optimized host `aws.connect.psdb.cloud`. The cluster size is `PS-10` (see "Cost" below).

**7. Add the site.** It needs the shared Workers for Platforms pieces from `up.sh`, once per account. On an account with no site yet, make only the shared pieces:

```sh
SITES=none ./deploy/wfp/up.sh
```

`SITES=none` makes the shared pieces and no site. Without it, `up.sh` makes two test sites named `one` and `two` ([operator.md](operator.md#day-one-an-empty-account-to-a-couple-of-sites)). The add below builds approach A itself, so you do not set `BUILD=1`: when the build in place is not an approach A build (`up.sh` leaves a b-dosql build), the add builds approach A and prints one line saying so. An explicit `BUILD=0` still refuses. `up.sh`, `down.sh` and the add all find your Cloudflare account id the same way: the `CLOUDFLARE_ACCOUNT_ID` from step 2 (or `ACCOUNT_ID`; if both are set and differ, they stop and print both), then the token when it can see only one account (#1745, #1987); more than one stops and lists them. The add reads the placement from `onboard.env`. It prints both. `PLACEMENT`, set by you, wins.

```sh
KIND=a ONBOARD_ENV=onboard.env ./deploy/wfp/site add my-store
```

What this needs, and what it does not:

- **It needs no MySQL user and no MySQL password.** The site door adopts the Hyperdrive configuration that the onboarding step made (#1721). It reads the host, the database and the user back from that configuration, and it records the configuration id. `ONBOARD_ENV` names the file from step 6. The file holds only the configuration id, the SQL mode, the provider and the placement, and, for PlanetScale, three more lines for the database onboarding made: `PS_ORG`, `PS_DATABASE` and `MADE_BY=onboard` (`site remove` uses them, see "Stop it"). It holds no secret.
- **It records the provider settings.** From the provider (`planetscale`), it derives `HYPERDRIVE_SQL_MODE` and `OBJECT_CACHE_VERSIONS`, and it records both with the site. A plain `site update` keeps them. See "Object cache versions" below.
- **One configuration belongs to one site.** `site remove` deletes the adopted configuration, and, after you confirm, the database ([Stop it](#get-planetscale-through-cloudflare), below). Do not use the same `onboard.env` for a second site.
- **Terraform state is local by default.** It stays in your clone. See "State in R2" below if you want it in R2.

**8. Confirm that Cloudflare is the biller.** This reads the database back from PlanetScale. Use the same site name:

```sh
pscale api "organizations/$PSCALE_ORG/databases/my-store"
```

Look for `"cloudflare_billed": true` in the answer. Measured on 2026-12-05 (#1742): a database made this way reads `cloudflare_billed: true` and `plan: scaler_pro`. The organization itself still reads `valid_billing_info: false`; that is expected.

**Where the charge shows on the Cloudflare invoice is not measured.** We did not read a Cloudflare invoice with this charge on it. Do not rely on this page for that line. Check your Cloudflare billing page after the first month.

**Cost.** The database is PS-10. It costs about $39 a month for each database ([cost.md](cost.md)). It runs until it is deleted: by `site remove` after your confirmation (below), or by you. A site you do not use still costs this.

**Stop it.** `site remove` now deletes the PlanetScale database that onboarding made for the site (#1749). It asks you to confirm first, and it reads the database back to show it is gone. Before this change, `site remove` kept the database, and the kept database kept billing.

```sh
./deploy/wfp/site remove my-store
```

- **You confirm by name.** The remove shows the organization and the database, says that the delete cannot be undone, and asks you to type the database name. It reads your answer from the terminal. With no terminal (a script, CI), it deletes only when `DELETE_DATABASE=<the exact database name>` is set, for example `DELETE_DATABASE=my-store`. The value is the name, never `1`. With no terminal and no variable, or a wrong name, it keeps the database.
- **It reads the result back.** It reads the database with `pscale api` before the delete (HTTP 200) and after it (HTTP 404). Any other answer is "could not check": the remove exits non-zero and prints the billing warning. Run the remove again; it asks again.
- **A database the tool did not make is kept.** This covers a site with no onboarding record (made before #1749, or added with `HYPERDRIVE_ID`), a database you brought, and a database that another Hyperdrive configuration also uses. The remove prints a warning that the database keeps billing, and the hand command:

  ```sh
  pscale database delete <database> --org "$PSCALE_ORG" --force
  pscale database show <database> --org "$PSCALE_ORG"
  ```

  `--force` skips the confirmation prompt. Without a terminal (a script, CI), the command fails with `cannot confirm deletion ... (run with --force to override)`, exits 2, and deletes nothing. With `--force` it deletes at once and it cannot be undone, so check the database name first. The last command must answer that the database does not exist (exit 2; measured on 2026-12-11 with pscale 0.362.0). If it shows the database, it is still running, and it still costs money.
- **The npm CLI does the same (#2053).** `node deploy/provision/cli.mjs remove my-store --delete-data --confirm my-store` (a SaaS-zone site) deletes the Hyperdrive config and the database, with the proofs, the confirmation by name and the read-back described in [the operator guide](operator.md#a-saas-zone-site-the-provisioning-cli). It needs `PSCALE_ORG`, `PLANETSCALE_SERVICE_TOKEN_ID` and `PLANETSCALE_SERVICE_TOKEN` with the three accesses below. With no token it keeps the database, prints the hand command above and exits 3. The package does the same from version 0.4.2; see [the npm package](#the-npm-package-no-clone).
- **The login for the delete.** The token from step 3 gains permission to delete the database it creates. We did not test `site remove` with that token ([#1971](https://github.com/skyphusion-labs/pagefeather/issues/1971)). Log in with `pscale auth login`. Or make a separate service token for this one remove, and delete that token after. The remove passes `PLANETSCALE_SERVICE_TOKEN` and `PLANETSCALE_SERVICE_TOKEN_ID` to `pscale` when they are set, so unset both in that shell if you use `pscale auth login`.

  The separate token needs three accesses, because the remove must read the database (HTTP 200) and list its branch passwords before it deletes it. Measured on 2026-12-08 with pscale 0.360.0: with `delete_databases` alone the read answers HTTP 404 and the remove stops with "could not check", and nothing is deleted. Adding `read_database` for the one database makes the read answer 200. With `delete_databases` and `read_database` the remove then stops with "could not read the password list", and nothing is deleted. Adding `read_branch` for the one database makes the list answer. Use `--ttl` short; replace the dots with your values:

  ```sh
  pscale service-token create --name pagefeather-remove --org "$PSCALE_ORG" --ttl 3600
  export REMOVE_TOKEN_ID=...
  pscale service-token add-access "$REMOVE_TOKEN_ID" delete_databases --org "$PSCALE_ORG"
  pscale service-token add-access "$REMOVE_TOKEN_ID" read_database read_branch --database <the site database> --org "$PSCALE_ORG"
  ```

  Set `PLANETSCALE_SERVICE_TOKEN_ID` and `PLANETSCALE_SERVICE_TOKEN` to this token, run the remove, then delete the token:

  ```sh
  pscale service-token delete "$REMOVE_TOKEN_ID" --org "$PSCALE_ORG"
  ```

  A token that cannot read the database also gets HTTP 404 for a database that is live, so a "not found" from that token proves nothing. Check that the database is gone only with a token that could read it before the delete.

  A remove that stopped can be run again. It re-confirms the dispatcher, the user Worker and the search index that are already gone, and goes on. On the delete of the already missing dispatcher, wrangler prints a block that asks you to open an issue, and then the remove says "is gone (API 404)". The block is noise, not a failure (measured 2026-12-08, #1963).
- **Limit.** The delete and its read-back were tested offline with a stand-in `pscale` ([#1930](https://github.com/skyphusion-labs/pagefeather/pull/1930)). A read-only test measured the `pscale` answers on 2026-12-08 (pscale 0.360.0): a database read answers exit 0 with JSON; a missing database answers exit 2 with the code `not_found` on stdout; the password list is paged. The delete itself still needs a live test.

#### Object cache versions

For a PlanetScale site, `OBJECT_CACHE_VERSIONS` is off. You do not set it. `deploy/provision/provider-caps.mjs` says PlanetScale cannot make triggers (Vitess has none), so the versions table cannot exist. `site add` derives the flag from the provider and records it. A plain `site update` keeps it (#1721, #1728).

Do not set `OBJECT_CACHE_VERSIONS=1` on PlanetScale. Measured on ggc.sh on 2026-12-05 (#1713): with it on, every request reads a table that does not exist, and no guest page is cached (`cf-cache-status: BYPASS`). The sites made by `site add` have it off. A site that was made before #1721 does not: run `site update` on it with `OBJECT_CACHE_VERSIONS=0`.

The same record keeps `HYPERDRIVE_SQL_MODE`. PlanetScale is strict, and without it a product query fails with errno 3065.

#### State in R2

By default, Terraform keeps the state of the sites in your clone. To keep it in R2, set `WFP_STATE=r2`. This needs Terraform 1.10 or later, and an R2 bucket in your account, named `wp-on-cf-tfstate` by default (`WFP_STATE_BUCKET` names another), and Terraform does not make the bucket. Without the R2 credentials below, Terraform fails with "No valid credential sources found".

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

Other limits: a mysqldump loads as it is, except the `SET UNIQUE_CHECKS` line, which PlanetScale refuses (VT12001); `deploy/import/mysql-prepare.py` already drops it (it skips every conditional comment). Measured on 2026-12-04: the pinned sample store loaded (52 tables, 2609 products, 900 orders, 1 user). A table can lag across pooled connections, so an install may need a re-run.

### Step 3: add a type-a site

A type-a site is a user Worker that runs WordPress and talks to the database through the Hyperdrive configuration from step 2. In the tests, each site used its own table prefix in a shared database.

There are two commands. Use the one that fits your account.

**With no SaaS zone: `deploy/wfp/site`.** It makes the site in your dispatch namespace, as a type-a site when you set `KIND=a` (#1319). Without `KIND=a` it makes a b-dosql site. It needs the shared pieces from `up.sh` once per account ([operator.md](operator.md#day-one-an-empty-account-to-a-couple-of-sites)). For the Hyperdrive configuration from step 2, give it `ONBOARD_ENV=onboard.env`. It then needs no database user and no password, it reads `PLACEMENT` from that file, and it finds `ACCOUNT_ID` from the token when the token sees one account (#1745). See [deploy/wfp/README.md](../../deploy/wfp/README.md#kind-a-an-approach-a-site-in-the-namespace-1319) and the PlanetScale steps above.

```sh
KIND=a ONBOARD_ENV=onboard.env ./deploy/wfp/site add myshop
```

The add builds approach A itself; you do not set `BUILD=1` (see step 7 in "Get PlanetScale through Cloudflare"). To make only the shared pieces on a new account, run `SITES=none ./deploy/wfp/up.sh`.

**With a SaaS zone: `deploy/provision/cli.mjs`.** A type-a site on a SaaS zone is made by the provisioning core. Without `WFP_SAAS_ZONE_ID` the CLI refuses the site, because nothing would route to it (#294).

The CLI needs these settings. It finds the first two itself (#1777), the rest you set:

| Setting | Where it comes from |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` | The token from [Start here, step 1](start-here-mysql.md#step-1-set-up-cloudflare-in-your-browser). For this path it also needs **Zone, DNS, Edit** on your SaaS zone, where the CLI writes the site's routing record, and **Zone, Zone Read**, where it reads the zone. `setup` and `teardown` need more: see the table under [The npm package](#the-npm-package-no-clone). |
| `CLOUDFLARE_ACCOUNT_ID` | Found from the token when it sees one account (as `deploy/wfp/site` does, #1745). With more than one account the CLI stops and lists them; then set it. `onboard.env` sets it too. |
| `WFP_KV_ID` | Found as the KV namespace titled `wp-wfp-sites`, the site map that `deploy/wfp/up.sh` makes. Set it to use another. |
| `WFP_NAMESPACE` | The dispatch namespace. The default is `wp-wfp`. The CLI checks it exists. |
| `WFP_SAAS_ZONE_ID` | The zone id of your SaaS zone. Required. |
| `WP_HOSTNAME` | The site's host name. It must end with `.` and the name of your SaaS zone; the CLI reads the zone's name and refuses any other host before it makes or deletes anything. Unset, the CLI uses `<name>.<your SaaS zone name>` and prints it. There is no `workers.dev` default on this path. `site remove`, `site update` and `site hostname` check the same, and act only on a registry entry whose script is `site-<name>`. |
| `A_BUNDLE_DIR` | The folder of the built approach A bundle's modules. Build it once: `BUNDLE_ENGINE=a deploy/release/build-bundle.sh <an empty folder>`, then use that folder's `modules` directory (see [deploy/release/README.md](../../deploy/release/README.md)). From a clone it is required. The published npm package fetches the pinned release bundle when it is unset (`deploy/provision/bundle-fetch.mjs`). The provisioning Worker reads its copy from the R2 bucket `wp-provision-bundles`, under `bundles/a/current/`. |
| `A_PACKS_DIR` | The folder with the bundle's remote packs: `a.remote-packs-index.json` and the packs it lists. The default build writes them to `<the folder you built into>/release`, next to `modules`, so leave this unset when `A_BUNDLE_DIR` is that build's `modules` folder: the CLI looks in `<A_BUNDLE_DIR>/../release`. Set it only when you moved the release folder. The CLI checks each pack's path, size and sha256 against the index and uploads the packs with the site. A default build's pack zips in `modules` are empty, so a bundle with no index beside it is refused before anything is made (the site would answer 503 `no-assets`). A build made with `OPCACHE_REMOTE=0` has no packs and needs no folder. |
| `DNS_WAIT_S` | Optional. After the CLI writes the site's routing record, it waits up to this many seconds (default `180`) for a public resolver (Cloudflare DoH) to answer for the host name, and only then installs. This keeps your own resolver from caching "no such host". `0` skips the wait. If the time runs out, the install is still tried; when it fails, the CLI prints the finish step and how to flush the resolver cache. |

Before it makes anything, the CLI checks all of this and reports every problem in one message: the account, the site map, the namespace, the bundle folder and its main module (`index-a-lean.js`), the remote packs next to it (present and matching their index), and that the token can read the zone's DNS records. That last check proves the token reaches the zone and reads DNS. Cloudflare has no read-only test for DNS write, so a token with DNS Read only passes it and fails when the record is written.

Put your SaaS zone id and your SaaS zone name in place of the dots:

```sh
HYPERDRIVE_ID=$(sed -n 's/^HYPERDRIVE_ID=//p' onboard.env)   # read one value; never `source` onboard.env
export WFP_SAAS_ZONE_ID=... WP_HOSTNAME=myshop.<your SaaS zone>
export A_BUNDLE_DIR=<the modules folder of the built bundle>   # its release folder beside it is found by itself
node deploy/provision/cli.mjs add --kind a myshop --hyperdrive "$HYPERDRIVE_ID" --token-file ./myshop.token
```

`add` prints the admin address, user and `admin.passwordFile`. Read the initial password from that mode 600 file. Use `--admin-file <new file>` to choose the path. Update scripts that read the old `admin.password` JSON field. `add` saves the site token to a new file, mode 600 (a file that already exists is refused): `--token-file` names the file, and in a release after 0.5.0 it is `./<name>.token` when you name none (#3040). You need that token to run the post-install check by hand or to finish a failed install, and it cannot be read back from the Worker. If the install fails, `add` exits 1 and prints the one step that finishes it.
Before you finish a failed install with the saved token, update the site engine first (#4121). Engines from before #4119 omit `password_set` in the `/_install` reply. The tools can then report that the new password was set even if the first attempt already created the admin user. If the password fails, reset it in WordPress.


`--hyperdrive` is required for `--kind a` on this path (it is the config id from onboarding). The npm command `worker add --kind a` takes `--hyperdrive <id>` or the opt-in `--planetscale`, and exits 2 with neither. The CLI reads the configuration: a PlanetScale host gives the provider (and from it the SQL mode and the object cache versions off, #1722) and, for a direct host such as `us-east.connect.psdb.cloud`, the placement `aws:us-east-1` (#1766). It prints what it found. For another provider, `--placement` is required (#1063): the database's region as `<aws|gcp|azure>:<region>`, for example `azure:westus2`, so the Worker runs next to its database. Measured on #1054, a Worker across the country from its database was 2 to 5 times slower. `--placement none` places none, on purpose. `--hyperdrive-sql-mode` is only for a strict provider that the CLI cannot tell from the host. There is no SQLite migration step: the database lives in your provider, not in a Durable Object. See [deploy/provision/cli.mjs](../../deploy/provision/cli.mjs) (PR #243).

#### The npm package (no clone)

You can run the same steps with no clone of this repository. The npm package `pagefeather` holds the command line. Run it with `npx` from an empty folder. The package fetches the approach A bundle for you, and it checks every file of that bundle against a digest that is pinned inside the package (the release attestation backs that digest). If a check fails, nothing is uploaded.

For a single site with built-in SQLite, set `CLOUDFLARE_API_TOKEN` with access
to your Workers account and use the standalone command:

```sh
npx pagefeather@0.8.0 site add my-blog
```

This short form runs on 0.8.0. It saves `my-blog.token` for later site
operations and `my-blog.admin.json` for the first login. It refuses to
overwrite an existing file. MySQL still requires an explicit database
choice.

**Pin the version.** Put `pagefeather@0.8.0` on every command. Do not use a bare `npx pagefeather`: a pinned version is the one you can read about and check. `npm view pagefeather@0.8.0 version dist.integrity` shows what npm serves.

In 0.8.0 the SaaS-zone commands are in the `site`, `db` and `edge` groups: `npx pagefeather@0.8.0 edge setup --edge cloudflare-wfp --zone-name <your SaaS zone>` and `npx pagefeather@0.8.0 site add my-store --edge cloudflare-wfp --db mysql --attach "$HYPERDRIVE_ID"`. The steps below use them. The 0.6.0 spellings (`wfp`, `onboard`) still work in 0.8.0.

**What 0.4.2 changed** (the first version with both):

- `site remove <name> --delete-data` now also deletes the Hyperdrive config and the PlanetScale database that onboarding made for the site (#2054). In 0.4.1 it kept both, and the database kept billing until you deleted it by hand. The command proves first that both belong to this site. You confirm the database by name (`DELETE_DATABASE=<the exact database name>`, or type the name on the terminal). It needs a PlanetScale token with database-level access on that one database, not the token you made the database with. Each delete is read back (HTTP 404) before the command says it is gone. The details are in the [operator guide](operator.md#a-saas-zone-site-the-provisioning-cli).
- `teardown --yes` polls each read-back. The budget is 180 seconds by default. `PF_READBACK_S` sets it, a whole number from 10 to 900 (#2066; the old name `PF_TEARDOWN_READBACK_S` still works). `setup` polls its create read-backs with the same budget (pagefeather#2093). In 0.4.1 teardown read once, and the lag of Cloudflare's lists stopped it part way.

**What you need.**

- Node 22 or later. The command stops at once on an older Node and runs nothing.
- `pscale` (the PlanetScale command line), for `onboard planetscale` ([step 2 above](#get-planetscale-through-cloudflare)).
- A SaaS zone: a zone you made for this, with Cloudflare for SaaS on, no Worker route, no proxied DNS record and no custom hostname. `setup` refuses a zone that is in use.
- A Cloudflare API token, scoped to the one account and the one zone. It needs these permissions:

  | Scope | Permission | What needs it |
  | --- | --- | --- |
  | Account | Workers Scripts Edit | setup, teardown, site add and remove |
  | Account | Workers KV Storage Edit | setup, teardown, site add and remove |
  | Account | Hyperdrive Edit | onboard, site add and remove |
  | Account | SSL and Certificates Write | `onboard azure` and `onboard planetscale`, also as `db create` and `site add --create planetscale` (finds or uploads the CA certificate for `VERIFY_IDENTITY`); the account group, not the zone group of the same name below; not "Access: Mutual TLS Certificates", which a list call refuses (measured, pagefeather#2371) |
  | Account | Hyperdrive PlanetScale Setup | onboard (Hyperdrive Edit does not cover it) |
  | Account | Workers R2 Storage Edit | site remove (the media bucket) |
  | Account | Queues Edit | site remove (the email queues) |
  | Account | Vectorize Edit | site remove (the search index) |
  | Zone | Zone Read | setup, teardown, site add |
  | Zone | DNS Edit | setup, teardown, site add and remove |
  | Zone | Workers Routes Edit | setup, teardown |
  | Zone | SSL and Certificates Edit | setup, teardown |
  | Zone | Zone WAF Edit | setup, teardown |

  Each row is named from the code that makes the call, not measured with a token that has only these groups ([the trace, in the box README, section "Cloudflare API token permissions for this run"](../../tools/box/README.md)). This list differs from the others on purpose. `site remove` here always lists and deletes the site's two email queues and its search index, so it always needs Queues Edit and Vectorize Edit. Without Vectorize Edit it ends PARTIAL with exit 3. The `deploy/wfp/site` commands ask for Vectorize Read, and Vectorize Edit only with `WP_VECTORIZE_SEARCH` ([that list](../../deploy/wfp/README.md#the-deploy-token)). Account Settings Read is on the other lists; no call here was traced to it, so it is not in this table. On the zone, `site add` needs Zone Read and DNS Edit, and `site remove` needs DNS Edit.

  The dashboard calls a permission **Edit**. The account's permission group list (`GET /accounts/{id}/tokens/permission_groups`) calls the same group **Write**: Workers Scripts Edit is the group `Workers Scripts Write`. [deploy/wfp/README.md](../../deploy/wfp/README.md#the-deploy-token) uses the API names.

  Set an end date on the token and delete it when you are done. The account permissions reach every Worker, KV namespace, bucket, Hyperdrive config, queue and index of the account, because Cloudflare has no narrower scope. Use a test account, or an account where that is acceptable.
- A PlanetScale token for the database you make: the organization access `create_databases` and nothing more ([step 3 of PlanetScale](#get-planetscale-through-cloudflare)). For the remove, a second token with database-level access on the one site database, with a short `--ttl` (see "Stop it" above).

Every secret comes from the environment. The command refuses a secret on the command line.

**The steps.** Run them in an empty folder. Put your values in place of the dots.

If Ctrl-C interrupts the token prompt and hides terminal input, run `stty echo` to restore it.

```sh
mkdir pagefeather-run && cd pagefeather-run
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
export CLOUDFLARE_ACCOUNT_ID=... PSCALE_ORG=...
export PLANETSCALE_SERVICE_TOKEN_ID=... PLANETSCALE_SERVICE_TOKEN=...
export WFP_SAAS_ZONE_ID=... WFP_SAAS_FALLBACK=fallback.<your SaaS zone>

npx pagefeather@0.8.0 --version
npx pagefeather@0.8.0 db create planetscale --name my-store --out onboard.env
npx pagefeather@0.8.0 edge setup --edge cloudflare-wfp --zone-name <your SaaS zone>
```

`edge setup` prints `setup done. WFP_KV_ID=<id>`. Keep that id. Then add the site. `onboard.env` holds `HYPERDRIVE_ID`.

```sh
HYPERDRIVE_ID=$(sed -n 's/^HYPERDRIVE_ID=//p' onboard.env)   # read one value; never `source` onboard.env
npx pagefeather@0.8.0 site add my-store --edge cloudflare-wfp --db mysql --attach "$HYPERDRIVE_ID" --token-file ./my-store.token
```

`site add` prints the admin address, the user and the password once. Copy the password then. The site is at `https://my-store.<your SaaS zone>/`.

To remove the site and its data, first change the PlanetScale token to the remove token. Then:

```sh
export WFP_KV_ID=<the id from setup> WFP_NAMESPACE=wp-wfp DELETE_DATABASE=my-store
npx pagefeather@0.8.0 site remove my-store --edge cloudflare-wfp --delete-data --confirm my-store
```

With no PlanetScale token, no organization or no confirmation, the command keeps the database. It prints the hand command and exits 3. A database that is kept still bills. When no site is left in the zone, make the shared pieces go away:

```sh
npx pagefeather@0.8.0 edge teardown --edge cloudflare-wfp --zone-name <your SaaS zone>          # a dry run
npx pagefeather@0.8.0 edge teardown --edge cloudflare-wfp --zone-name <your SaaS zone> --yes
```

Teardown ends with the line `teardown done: every piece was deleted and read back gone.` Exit 3 means it deleted what it may and left the namespace or the site map behind. It refuses while a site is left. It deletes only pieces that carry setup's mark.

**Limits of these WfP steps without a clone.** The list is in [limits](limits.md#the-npm-package-npx-pagefeather). In short: approach A sites only, SaaS-zone sites only, the setup pieces are not in Terraform state, and the WAF is the floor only. Read that section before you use it.

Compare with the b-dosql kind, which is `site add --kind wp` in [framework.md](framework.md).

### Step 4: check the site

After a site is added:

- The home page answers 200.
- The install ran: a user exists and the tables are in the database (the check `/_install` reports `installed: true` with `user_id: 1`; on a strict server a bad `sql_mode` shows `user_id: 0`).
- For a store, turn on WooCommerce in wp-admin, as on any WordPress host: go to **Plugins**, and select **Activate** under WooCommerce. Then run a test checkout. `WOO_ACTIVE=1` does not do this on `site update`. There it is a build input only (`woo_active_for_build` in `deploy/wfp/lib.sh`), and `site update` refuses a build that would not prime WooCommerce when the live store already answers on the Store API. On `site add`, `WOO_ACTIVE=1` makes the add activate WooCommerce after the install. The add command in step 3 does not set it.

`site add` reports the deployed Worker URL. Check the site by hand: `curl -sI https://<worker>.workers.dev/` for a 200, and send a POST to `/_install` to confirm `installed: true` with `user_id: 1`. `/_install` is a POST, and it needs the site's operator token (see the next paragraph for where it is). Without it, the answer is 403 "forbidden". Send the token in the header `x-spike-token`, but not in the command line and not in a URL. Put the header in a curl config file that only you can read, and pass the file with `-K`:

```sh
CFG=$(mktemp)   # mktemp makes the file readable by you only
printf 'header = "x-spike-token: %s"\n' "$SPIKE_TOKEN" > "$CFG"
curl -q -s -X POST -K "$CFG" https://<worker>.workers.dev/_install
rm -f "$CFG"
```

`SPIKE_TOKEN` is set as in the next paragraph. On a site that is already installed, the call changes nothing, and the answer says `already`: that also shows the install ran. `deploy/doctor --check` does the same inside, so it is the shorter way.

**The post-install check, `deploy/doctor --check`.** `site add` runs it at the end with the token it holds. To run it again, you need the site's operator token. It is the Terraform output `spike_token` of the site's workspace, next to `admin_password` ([operator.md](operator.md#day-one-an-empty-account-to-a-couple-of-sites)). With `WFP_STATE=r2`, set the three R2 variables first (see "State in R2"). Put the token in the environment of the one command, never in the command line or a URL:

```sh
SPIKE_TOKEN=$(cd deploy/wfp/terraform/site && unset TF_WORKSPACE && terraform workspace select my-store >/dev/null && TF_WORKSPACE=my-store terraform output -raw spike_token) && export SPIKE_TOKEN
deploy/doctor --check https://wp-my-store.<your-subdomain>.workers.dev
unset SPIKE_TOKEN
```

The token is the operator key of the site. Do not paste it into a chat or a ticket. The check reads the site's own object cache setting from `/_ocversions` (#1840): a PlanetScale site has it off, and a bare run passes. When the site's answer cannot be read (HTTP 403, a timeout, a body that does not parse), the check prints "could not check" and fails; it does not print "passed". `OBJECT_CACHE_VERSIONS=0` or `1` in the environment overrides what the site says. The default kind is `a`; for a b-dosql site, set `CHECK_KIND=b-dosql`.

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
