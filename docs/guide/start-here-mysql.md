# Start here: a WooCommerce store on Cloudflare, with your MySQL database

**What it costs a month.** The figures come from [cost.md](cost.md), read on the dates shown. Prices change. Check them before you rely on them.

- **One site, with `deploy/deploy.sh`** (this page): Workers Paid, $5 (read 2026-11-06), plus your MySQL server. Your host bills you for the server. We recommend Azure Database for MySQL ([cost.md](cost.md#the-mysql-option-the-database-server)). If you choose PlanetScale, a PS-10 database made through Cloudflare is about $39 on the Cloudflare bill (measured 2026-11-09), so about $44 in all for that choice.
- **Many sites, on Workers for Platforms** ([onboarding guide](onboarding.md)): the account costs $30 (Workers for Platforms Paid $25 plus Workers Paid $5, read 2026-11-06). Each site also has its own database. With PlanetScale that is about $39 each (measured 2026-11-09), so the total is $30 plus $39 for each site: about $69 with one site, about $108 with two. Another host bills you itself.
- **A database bills until it is deleted,** also when nobody visits the site. Traffic is extra and metered.

**The short version.** This page puts a WooCommerce store on your own Cloudflare account. The store keeps its data in a MySQL database that you already have, on any provider. You set up Cloudflare in your browser, check your database, then copy and paste the commands below. There is no one-click installer. **Status: pre-alpha (#1077).** Test with it. Do not run a real shop on it yet.

**Not tested on MySQL:** a checkout that fails part way can lead to a second order and a second payment when the shopper tries again. We measured this on the built-in database with a failure that we injected. We did not test it on MySQL ([#4542](https://github.com/skyphusion-labs/pagefeather/issues/4542)).

We use two names, as on [Start here](start-here.md):

- **The built-in database option.** The database lives inside Cloudflare. [Start here](start-here.md) installs it.
- **The MySQL option.** Your site uses a MySQL database on a server outside Cloudflare. It is for a WooCommerce store. This page installs it.

**We recommend Azure Database for MySQL.** It has triggers, so the object cache versions stay on. **PlanetScale is a supported option, and it is slower.** One Cloudflare bill, but about twice the queries a page ([#2083](https://github.com/skyphusion-labs/pagefeather/issues/2083)). The cause is measured: it has no triggers, so `OBJECT_CACHE_VERSIONS` is off ([table #2097](https://github.com/skyphusion-labs/pagefeather/issues/2097)). Measured on 2026-12-12 ([#2300 pair](https://github.com/skyphusion-labs/pagefeather/issues/2300#issuecomment-7650106841), raw data #2323): the same WordPress arm made a mean of 31 statements a request on Azure (median 22) and 62 on PlanetScale (median 49). Time per statement was about the same. Its setup is integrated (Cloudflare bills it, and the onboarding step makes it), and it has a primary and 2 replicas with automatic failover. Your own MySQL, reached through Hyperdrive, is the other path on this page. Put the database in the same region as the Worker's placement. Details and sources: [limits](limits.md#which-tier-and-the-b-dosql-limits).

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

## 1. How do I install it?

### What you need

- A Cloudflare account on the **Workers Paid** plan ($5 a month).
- A computer with macOS or Linux. On Windows, use WSL and follow the Linux steps.
- At least **2 CPUs and 2 GB of memory, with swap**. The site build runs a local copy of the site, and two of its processes each reach about 1 GB of memory. We measured this on fresh Ubuntu 24.04 machines ([#2034](https://github.com/skyphusion-labs/pagefeather/issues/2034)):
  - 1 CPU, 2 GB: 2 of 6 builds failed (the local server stopped, or a request got no answer in 180 seconds).
  - 2 CPUs, 2 GB: the build passed, with 168 MB of memory left at the lowest point. That machine had 6 GB of swap. Without swap, use 4 GB of memory. We did not test 4 GB.
  - A stock 2 GB Linux server often has no swap. Check with `swapon --show` (no output means none). To add 6 GB until the next reboot:

    ```sh
    sudo fallocate -l 6G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile
    swapon --show
    ```

    To keep it after a reboot, add the line `/swapfile none swap sw 0 0` to `/etc/fstab`. These are standard Linux commands. We did not run them in a stranger run: the machines that measured this already had swap. On macOS, the system manages swap.
- A **MySQL server** (MySQL 8 or MariaDB; your own, or a managed host; we recommend Azure Database for MySQL, and PlanetScale is a slower supported option, see the [onboarding guide](onboarding.md#planetscale-for-a-new-site). PlanetScale made through Cloudflare needs a paid Cloudflare plan, as this page does). Check each line before you start:
  - [ ] It has a **host name**, such as `db.example.com`, not only an IP address. By IP address, every query was about 6 times slower ([evidence](../research/approach-a.md)).
  - [ ] It accepts **SSL** connections.
  - [ ] Port **3306** is open to [Cloudflare's IP ranges](https://www.cloudflare.com/ips/).
  - [ ] You have an **empty database** for this site, and a **user and a password** with all rights on that database, so the install can make its tables.
  - [ ] You know its **cloud and region**, such as `aws:us-east-1` (PlanetScale `us-east`) or `azure:westus2`. Your provider's console shows the region of the server. The cloud is `aws`, `gcp` or `azure`; for another host, use the nearest region of those three. The install needs it, so that the site runs next to your database. A site far from its database was 2 to 5 times slower ([full reference](../../deploy/README.md#options)).

  To test the connection from your computer, first install a MySQL client (on Ubuntu: `sudo apt-get install -y mysql-client`; on macOS: `brew install mysql-client`, then follow brew's note to add it to your PATH). Then run `mysql --ssl-mode=REQUIRED -h <host> -u <user> -p <database>` and type the password. If it does not connect, your server may also need to allow your computer's IP address for this test. Cloudflare's IP ranges alone are enough for the site.

  No server yet? Choose a provider in the [onboarding guide](onboarding.md). We recommend Azure Database for MySQL (`onboard azure`). Your own MySQL (`onboard external`) also works. PlanetScale is a supported option: one Cloudflare bill, but slower (about twice the queries a page; [#2083](https://github.com/skyphusion-labs/pagefeather/issues/2083)); with no PlanetScale account yet, start at [Get PlanetScale through Cloudflare](onboarding.md#get-planetscale-through-cloudflare). Azure and PlanetScale are both measured for approach A ([evidence](../research/approach-a-overview.md#choose-a-database-provider)).

### Step 1: set up Cloudflare (in your browser)

1. Sign in at [dash.cloudflare.com](https://dash.cloudflare.com).
2. Buy **Workers Paid**: go to **Workers & Pages**, then **Plans**, and choose **Workers Paid**.
3. While you are in **Workers & Pages**, note your **workers.dev** name. Your site's address uses it.
4. Turn on **R2**: go to **R2 Object Storage** and select **Purchase R2 Plan** (the free tier is enough). Your uploaded images and files are kept there.
5. Make an API token: go to **My Profile**, then **API Tokens**, then **Create Token**, then **Create Custom Token**. Give it these permissions, for your account:
   - Account, **Workers Scripts**, Edit
   - Account, **Workers KV Storage**, Edit
   - Account, **Workers R2 Storage**, Edit
   - Account, **Hyperdrive**, Edit
   - Account, **SSL and Certificates**, Write, account scope (only for Azure and PlanetScale: `db create` or `onboard` with `azure` or `planetscale`, and `site add --create planetscale`; not the Access mutual TLS group: it finds or uploads the CA certificate that makes the connection check the server's host name, [why](../../deploy/azure-mysql/README.md#tls-to-hyperdrive-measured-pagefeather2371)). For `aws` and `gcp`, upload the CA yourself and set `MYSQL_CA_CERTIFICATE_ID` to its ID. With that ID set, the token also needs Account, **SSL and Certificates**, Read: without it, the create of the Hyperdrive config is refused (HTTP 403, `SSL Read permission is required`).
   - Account, **Hyperdrive PlanetScale Setup** (only for a new PlanetScale database made through Cloudflare, see [Get PlanetScale through Cloudflare](onboarding.md#get-planetscale-through-cloudflare); Hyperdrive Edit does not cover it)
   - Account, **Account Settings**, Read (not needed for `site add` and `site remove`, measured 2026-12-30 without it; you can leave it out, [the measured list](../../deploy/wfp/README.md#the-deploy-token))
   - Account, **Vectorize**, Read (the `deploy/wfp/site` commands of the [onboarding guide](onboarding.md) read the site's search index, to check what exists. Read cannot make or delete an index.)
   - Account, **Vectorize**, Edit: only if you turn on search with `WP_VECTORIZE_SEARCH`. Search is off by default. Leave this line out when it is off.
   - Zone, **DNS**, Edit, on your SaaS zone (only if you make sites with a SaaS zone through `deploy/provision/cli.mjs`; see [the onboarding guide](onboarding.md#step-3-add-a-type-a-site)). That command also reads the zone (**Zone Read**). Its `setup` and `teardown` need more zone permissions: see the [npm package token table](onboarding.md#the-npm-package-no-clone).

   Set an end date on the token and delete it when you are done. Cloudflare has no narrower scope than the account, so these permissions reach every Worker, KV namespace, R2 bucket, Hyperdrive config and Vectorize index of the account, not only this site's. If the account holds other resources, use a separate test account. The [onboarding guide](onboarding.md) says the same. The [measured permission list](../../deploy/wfp/README.md#the-deploy-token) is for the Workers for Platforms commands; Account Settings Read is not measured as needed there.

   This list is for approach A with `deploy.sh` and for the `deploy/wfp/site` commands. The npm package has its own list, in the [onboarding guide](onboarding.md#the-npm-package-no-clone). It asks for more on purpose: its `site remove` always asks for Queues Edit and Vectorize Edit. Here, Vectorize Read is always needed and Vectorize Edit only with `WP_VECTORIZE_SEARCH`.

   The dashboard calls a permission **Edit**. The account's permission group list (`GET /accounts/{id}/tokens/permission_groups`) calls the same group **Write**: Workers Scripts Edit is the group `Workers Scripts Write`. [deploy/wfp/README.md](../../deploy/wfp/README.md#the-deploy-token) uses the API names.

   Select **Continue to summary**, then **Create Token**. Copy the token now. Cloudflare shows it only once.
6. Copy your **Account ID**. It is on the right side of the **Workers & Pages** page.

### Step 2: install the tools (in your terminal)

You need git, Node.js 22 or later, and Python 3.11 or later. You also need curl, zip, unzip, and lsof. For an Azure server (`onboard azure`, `site_db.py`) you also need the MySQL client: `sudo apt-get install -y mysql-client` on Ubuntu or Debian, `brew install mysql-client` on macOS (then follow brew's note to add it to your PATH). `node deploy/onboard/onboard.mjs azure --check` fails when it is missing. Terraform 1.5 or later is enough for local state. R2 state needs Terraform 1.10 or later ([#1488](https://github.com/skyphusion-labs/pagefeather/issues/1488)). The commands are the same as in [Start here, step 2](start-here.md#step-2-install-the-tools-in-your-terminal).

### Step 3: get the code

```sh
git clone https://github.com/skyphusion-labs/pagefeather.git
cd pagefeather
```

For a published pre-alpha, copy the tag from the [Pagefeather release](https://github.com/skyphusion-labs/pagefeather/releases). In this clone, run the following command. Replace `<release-tag>` with the tag you copied. For a test of current main, continue directly to step 4.

```sh
git switch --detach '<release-tag>'
```

### Step 4: make your store

1. Put your values in place of the dots. Choose a short site name in place of `my-store`: lower-case letters, numbers and dashes.
2. **PlanetScale** (a host that ends in `.connect.psdb.cloud`): delete the `PLACEMENT` and the `HYPERDRIVE_SQL_MODE` lines. The deploy works out the placement from the host's region (`us-east` gives `aws:us-east-1`), the SQL mode from the provider, and turns the object cache versions off. It prints what it found (#1766). For a new PlanetScale database and its login, see "A new PlanetScale database for this step" below.
3. **Another server:** set `PLACEMENT` to your server's cloud and region, in place of `aws:us-east-1`. It is required. On a strict server (MySQL 8 as it comes), keep the `HYPERDRIVE_SQL_MODE` line. On a relaxed server, delete that line.
4. **Azure** (a host that ends in `.mysql.database.azure.com`): set `PLACEMENT` to `azure:<region>`, the region of your server (it is not in the host name). If [deploy/azure-mysql](../../deploy/azure-mysql/README.md) made your server, delete the `HYPERDRIVE_SQL_MODE` line: its Terraform sets the server's `sql_mode`. For any other Azure server, keep the line, or set the server parameter `sql_mode` to `ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION`. `onboard azure` does not set this parameter. Do not set `HYPERDRIVE_PROVIDER`. The deploy reads it from the host and prints `derived: HYPERDRIVE_PROVIDER=azure` (`deploy/lib/provider.sh`, `provider_from_host`). Setting `HYPERDRIVE_PROVIDER=azure` yourself is allowed and gives the same result; a different value for an Azure host is refused. For `MYSQL_USER` and `MYSQL_PASSWORD`, see "A new Azure database for this step" below.

If a first install says that the WordPress core tables are incomplete, a strict `sql_mode` can be the cause. Set the `HYPERDRIVE_SQL_MODE` line and use a new, empty database: the failed install leaves some tables, and a second deploy does not make the others. This is for a first install only. Do not delete a database that has data.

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

```sh
export ACCOUNT_ID=...                # the same id as CLOUDFLARE_ACCOUNT_ID in the onboarding step
VARIANT=a MYSQL=external \
  MYSQL_HOST=... MYSQL_USER=... MYSQL_PASSWORD=... MYSQL_DATABASE=... \
  PLACEMENT=aws:us-east-1 \
  HYPERDRIVE_SQL_MODE=ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION \
  WOO_ACTIVE=1 MEDIA=1 BENCH=0 NAME=my-store ./deploy/deploy.sh
```

**Two names for one id.** `deploy.sh` needs `ACCOUNT_ID`. The onboarding step ([onboarding guide](onboarding.md#get-planetscale-through-cloudflare)) reads `CLOUDFLARE_ACCOUNT_ID`, or `ACCOUNT_ID` when that is not set. Both hold the same Cloudflare account id. If you exported only one on the other page, export the other too, with the same value.

It connects Cloudflare to your database, makes the site in your account, and installs WordPress and WooCommerce into your database. At the end it prints your site's address. Measured on a 2 vCPU, 2 GB box (Ubuntu 24.04, PlanetScale, WooCommerce on, pi1211 stranger run, [row](https://github.com/skyphusion-labs/pagefeather/issues/1861#issuecomment-7619680130)): the whole deploy took 668 s (11 minutes), and it ended with exit 0. The log showed that the site's cron object ran the deployed build 2 s after the upload. After the upload, `deploy.sh` wakes that object and reads `/_cron-build` for up to 10 minutes ([deploy README](../../deploy/README.md)). The 10 minute wait applies only when the object does not run the new build; the deploy then warns and still ends with success. An earlier run on a 3 CPU machine took 15 minutes, with a 10 minute wait ([#1381](https://github.com/skyphusion-labs/pagefeather/issues/1381), now closed).

**A new PlanetScale database for this step.** Make the database with steps 1 to 6 of [Get PlanetScale through Cloudflare](onboarding.md#get-planetscale-through-cloudflare), with your site name in place of `my-store`. Then make a login for this deploy (`--role admin`: WordPress makes tables, and only admin may on PlanetScale). Use your site name and your organization in place of `my-store` and the dots:

```sh
export PSCALE_ORG=...
pscale password create my-store main deploy --role admin --org "$PSCALE_ORG"
```

By default it prints a table. Use the `username` and the `password` in it as `MYSQL_USER` and `MYSQL_PASSWORD`, `us-east.connect.psdb.cloud` as `MYSQL_HOST` (not the `aws.connect.psdb.cloud` host it prints), and your site name as `MYSQL_DATABASE`. In a script, add `--format json`. The fields are `username` and `plain_text` (the password); the run that measured this read them from that output. This keeps the password off the terminal:

```sh
PW_JSON=$(pscale password create my-store main deploy --role admin --org "$PSCALE_ORG" --format json)
MYSQL_USER=$(printf '%s' "$PW_JSON" | python3 -c 'import json,sys; print(json.load(sys.stdin)["username"])')
MYSQL_PASSWORD=$(printf '%s' "$PW_JSON" | python3 -c 'import json,sys; print(json.load(sys.stdin)["plain_text"])')
unset PW_JSON
export MYSQL_USER MYSQL_PASSWORD
```

The password is shown once. With the table, it is printed on the terminal, so keep it out of logs and tickets: do not run the command where the output is recorded (a CI step, a shared session log), and do not paste the password in an issue. With `--format json`, do not print the variable either. The deploy also keeps it in the Terraform state ([Terraform state holds secrets](../../deploy/README.md#terraform-state-holds-secrets)).

**A new Azure database for this step.** Make a database and a user for this site on your Azure server, with `site_db.py` and the server admin login. The user can reach this one database and nothing else. Your computer must be allowed through the server firewall while it runs: make one temporary rule for one address, run the step, delete the rule by its exact name, and read back that it is gone ([reach the server from your machine](../../deploy/azure-mysql/README.md#reach-the-server-from-your-machine); read the address in the same Cloudflare WARP state you will use, and know that a WARP address is shared). The same rule is needed for `onboard azure`. The database name is lower case letters and digits only (3 to 32, no dash), so use `mystore` for the site `my-store`:

```sh
export AZ_MYSQL_HOST=<server>.mysql.database.azure.com
export AZ_MYSQL_ADMIN_USER=...        # the admin login of the server; never give it to a site
export AZ_MYSQL_ADMIN_PASSWORD=...
CRED_DIR=$(mktemp -d)                 # a folder only you can read
python3 -I deploy/azure-mysql/site_db.py create --database mystore --out "$CRED_DIR/db.json"
```

`create` prints no password. It writes the file (mode 600) with `host`, `database`, `user` and `password`. Read the fields into the environment, as the PlanetScale block does, then delete the file and the admin login. Do not print the variables:

```sh
MYSQL_HOST=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["host"])' "$CRED_DIR/db.json")
MYSQL_USER=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["user"])' "$CRED_DIR/db.json")
MYSQL_PASSWORD=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["password"])' "$CRED_DIR/db.json")
MYSQL_DATABASE=mystore
rm -rf "$CRED_DIR"; unset CRED_DIR AZ_MYSQL_ADMIN_USER AZ_MYSQL_ADMIN_PASSWORD
export MYSQL_HOST MYSQL_USER MYSQL_PASSWORD MYSQL_DATABASE
```

Then run the deploy command above with `PLACEMENT=azure:<region>` and without the `MYSQL_HOST=... MYSQL_USER=...` words (they are already exported). For the `HYPERDRIVE_SQL_MODE` line, follow item 4 above. If you ran `onboard azure` before, delete its Hyperdrive configuration first, as in the next paragraph. Same reason: the deploy makes its own configuration with the same name.

**Delete the Hyperdrive configuration that onboarding made, BEFORE the deploy.** Step 6 of onboarding makes a Hyperdrive configuration named after your site. This deploy makes its own configuration with the same name, and Cloudflare refuses a second one (error 2017, "A Hyperdrive config with the given name already exists"). The deploy does not use the first one, so delete it now, with the id in `onboard.env`. This does not touch the database or the login you just made:

```sh
HYPERDRIVE_ID=$(sed -n 's/^HYPERDRIVE_ID=//p' onboard.env)
./deploy/wr hyperdrive delete "$HYPERDRIVE_ID"
```

The first line reads one value from the file. It does not run the file: [the onboard README](../../deploy/onboard/README.md) says never to `source` `onboard.env`.

(If you skip this, the deploy stops at once with error 2017 and tells you to do it. Delete the configuration, then run the deploy again.)

If the deploy waits with "database not ready yet", Cloudflare could not connect to your database yet. It tries again for up to 10 minutes, and only for that reason. Check the list in "What you need": the host name, SSL, port 3306, the user and the password. Any other error (a name that already exists, a wrong token) stops the deploy at once and prints its message.

### Step 5: get your admin password

```sh
cd deploy/terraform
terraform workspace select my-store
terraform output -raw admin_password
cd ../..
```

Keep this password safe. The folder `deploy/terraform/terraform.tfstate.d/` holds your site's secrets, your database password among them. Do not share it or put it in git. Only this folder can update or remove the site.

**Other ways to install:** many sites on Workers for Platforms, in the [onboarding guide](onboarding.md); every setting, in the [full reference](../../deploy/README.md).

## 2. How do I get to my site?

- **Your site:** `https://my-store.<your-workers.dev-name>.workers.dev`. Step 4 prints it.
- **wp-admin:** add `/wp-admin/` to that address. The user name is `admin`. The password is the one from step 5.
- **The shop:** add `/shop/`.
- **Move an existing WordPress site in:** follow [Adopt an existing site](adopt-existing-site.md). The engineering detail is in [import, variant a and a2](../../deploy/import/README.md#variant-a-and-a2). It loads the database with the `mysql` client (`A_LOAD_VIA=mysql`).

The first settings to check are the same as in [Start here](start-here.md#2-how-do-i-get-to-my-site). To update a release install, fetch the tags with `git fetch origin --tags`, then run the step 3 switch command with the new release tag. On main, use `git pull --ff-only`. In the same clone, run the step 4 command again with the same site name and settings.

## Remove a site

**This deletes the site, its uploaded files and its secrets, but not your database. It cannot be undone.** This page's path removes with `deploy/destroy.sh`, and `deploy/destroy.sh` never deletes a database, also not one that onboarding made for you with PlanetScale. That database keeps billing (about $39 a month for PS-10) until you delete it. Only `deploy/wfp/site remove`, the command of the [onboarding guide](onboarding.md#get-planetscale-through-cloudflare), deletes a database, and only for a site that `deploy/wfp/site add` made. It does not cover a site made with `deploy/deploy.sh`. For a site from this page, delete the database by hand with `pscale database delete <database> --org <organization> --force`, then check with `pscale database show <database> --org <organization>`. `--force` skips the confirmation prompt; without it, a command with no terminal fails (exit 2) and deletes nothing. The last command must answer that the database does not exist (exit 2). It deletes the site's Worker, its bucket of uploaded images and files, Cloudflare's connection to your database, and the site's secrets.

From the `pagefeather` folder, with the same two `export` lines from step 4 in place:

```sh
NAME=my-store ./deploy/destroy.sh
```

It ends with `Deleted workspace "my-store"!`. It also prints a line that starts with `destroy: no deploy/mysql state`: that line is about a `MYSQL=vultr` server, and with your own server you can ignore it.

**It does not touch your MySQL database.** Your database and its tables stay, with your posts, pages, orders and users (on our test, all 53 tables were still there after the remove). Delete them on your server if you want them gone. For a database that `site_db.py create` made on Azure, from the `pagefeather` folder, with the temporary firewall rule in place ([reach the server from your machine](../../deploy/azure-mysql/README.md#reach-the-server-from-your-machine)) and the admin login in `AZ_MYSQL_HOST`, `AZ_MYSQL_ADMIN_USER` and `AZ_MYSQL_ADMIN_PASSWORD`: `python3 -I deploy/azure-mysql/site_db.py drop --database <database> --user <user>`. It reads back that both are gone. Measured on 2026-12-14 (rc1212 W6): `dropped database ... and user ... (read back: 0 and 0)`.

## 3. What are my limits?

Each line has its measured figure and a link to the evidence.

- **Cost:** see the top of this page: $5 a month for Workers Paid, plus whatever your MySQL server costs you ([the database server](cost.md#the-mysql-option-the-database-server)).
- **Not on Workers Free** (measured, ([#2195](https://github.com/skyphusion-labs/pagefeather/issues/2195))). Cloudflare refuses the Worker upload with `CPU limits are not supported for the Free plan` (code 100328). The deploy has made its Terraform resources and the build by then, so run `deploy/destroy.sh`. Without that setting, PHP stops at Free's 10 ms CPU limit ([plan limits](cost.md#plan-limits)). On Free, use the built-in database ([Start here](start-here.md)).
- **Checkout is slow:** the order step took 4.8 to 6.8 s in our tests ([checkout](limits.md#woocommerce-checkout-is-slow-on-the-mysql-option-1218-1210)).
- **WooCommerce admin and bulk product edits are slow:** a product save takes about 2 to 3 s, and a batch of 5 new products took 6.5 s ([admin](limits.md#woocommerce-admin-screens-and-bulk-product-edits-are-slow-on-the-mysql-option-1078)).
- **A page that is not in the cache yet can be slow:** 9 to 12 s under load in our tests ([the cache MISS](limits.md#on-the-mysql-option-a-guest-product-page-that-was-not-cached-yet-was-slow-1277-closed-2026-11-23)). A cached page runs no PHP.
- **A new site's first deploy can wait up to 10 minutes** for its background jobs (WP-Cron and WooCommerce's scheduled actions) to start, and they may not start in that time. The site itself works. The last measured run did not wait: the jobs ran 2 s after the upload (whole deploy 668 s, [row](https://github.com/skyphusion-labs/pagefeather/issues/1861#issuecomment-7619680130)). The earlier wait was tracked in [#1381](https://github.com/skyphusion-labs/pagefeather/issues/1381), now closed.
- **A database query stops after 30 s** ([the query limit](limits.md#a-database-query-is-cut-off-after-30-s-on-the-mysql-option-1359)).
- **You cannot install plugins from wp-admin,** and **email is off until you set it up**, as on the built-in database option ([Start here, limits](start-here.md#3-what-are-my-limits)).

Everything that does not work yet is on the [known limitations](limits.md) page.
