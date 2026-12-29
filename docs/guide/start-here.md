# Start here: put a WordPress site on Cloudflare

**The short version.** Pagefeather runs WordPress on your own Cloudflare account. For a single site, use the [npm steps below](#install-one-wordpress-site-with-npm). The longer checkout path uses a terminal: set up Cloudflare in 6 steps in your browser, then copy and paste 11 command lines on macOS or 15 on Linux. (A line with `&&` or a pipe counts as one. The count is the lines in the code blocks of steps 2, 3, 4 and 5.) There is no one-click installer for a single site yet ([#401](https://github.com/skyphusion-labs/pagefeather/issues/401)). If you have used cPanel and SSH, or a LAMP server, you can do this. On a 2 vCPU, 2 GB Ubuntu 24.04 box, the commands took 316 seconds, about 5 minutes, from the first `apt-get update` to the admin password. The deploy (step 4) was 255 seconds of that. A slower computer takes longer ([measured](https://github.com/skyphusion-labs/pagefeather/issues/1861#issuecomment-7617141870), row `plain1`, pi1211 stranger run). This page has three parts: how to install, how to log in, and what the limits are.

## Install one WordPress site with npm

Use this path for a small WordPress site with built-in SQLite. These examples
target Pagefeather 0.8.0 on npm. You need Node.js 22 or later, a Workers
Free or Workers Paid account with a workers.dev name, and R2 enabled. Free runs
plain WordPress with the [plan limits below](#free-or-paid).

**The token.** Make a Cloudflare API token for that account using
[step 1](#step-1-set-up-cloudflare-in-your-browser). These are the permissions
each step needs. They are read from the code, and we did not run the command
with a token that has fewer:

- To make the site: Workers Scripts Edit, Workers R2 Storage Edit and Workers
  KV Storage Edit. The command makes a KV namespace only when you set
  `OBJECT_CACHE_L2=on`.
- To remove the site with `--delete-data`: the same three, and Cloudflare Pages
  Read. The command reads your Workers and your Pages projects to prove that no
  other script uses the bucket or the KV namespace. Without Pages Read it
  cannot prove that (see the end of this section for what it then does).

Copy your Cloudflare Account ID too.

**Before you install, know what this path does not do.**

- The site gets a `workers.dev` address. There is no `site hostname` command for this install ([support matrix](support-matrix.md)).
- A new site sends no email, and `site add` has no option for a domain or a mail sender. See [Turn on email](#turn-on-email). A rate limiting rule also needs your own domain (a zone).
- `site add` takes no plugin or theme input ([#3247](https://github.com/skyphusion-labs/pagefeather/issues/3247)).

Open an empty directory. Use Bash or Zsh. Enter the token at the prompt and
replace the example account ID with yours. Choose a site name with lowercase
letters, numbers, and hyphens.

```sh
printf 'Cloudflare API token: '; IFS= read -r -s CLOUDFLARE_API_TOKEN && export CLOUDFLARE_API_TOKEN; printf '\n'
export CLOUDFLARE_ACCOUNT_ID=your-account-id
npx --yes pagefeather@0.8.0 site add my-blog --token-file ./my-blog.token
```

`--token-file` names a NEW file where the command saves the site token. It is
not your Cloudflare token: that one stays in `CLOUDFLARE_API_TOKEN`. With no
`--token-file`, the file is `./my-blog.token`.

The command checks the Worker name twice, at least two minutes apart.
During the wait it prints the time left about every 15 seconds. On Workers
Free the run took 179 seconds with `worker add` on version 0.6.0
(2026-12-19). That timing applies only to that run.

When the install finishes, look for `url:` in the text summary. To get JSON
instead, add `--json` to the original command. The address is then in
`result.report.url`. You do not need to run the install again.

Read the admin password from `my-blog.admin.json`, log in, change the
password and delete the admin file. Keep `my-blog.token` private.
Both files are saved with mode 600.

Run the next commands in the same directory. The CLI keeps a local site record in `.pagefeather/sites/my-blog.json`. It stores references to credentials. Keep your token files separate from that record.

To look at your sites, run these:

```sh
npx --yes pagefeather@0.8.0 site list
npx --yes pagefeather@0.8.0 site status my-blog
npx --yes pagefeather@0.8.0 site check my-blog
```

`site status` reads the deployment and tries the public homepage. If the
site is present but the homepage is unhealthy, check the address and HTTP
status before you try another install. `site check` also checks the bundle.
A working homepage alone does not prove that the database or admin login works.

To remove this site and its built-in database, run
`npx --yes pagefeather@0.8.0 site remove my-blog --delete-data --confirm my-blog`. This
deletes the SQLite database with the Worker. It also deletes the media bucket
and the cache namespace, but only when it can prove that nothing else uses
them. With a token that cannot read your Pages projects (no Pages Read), the
command exits 2 and deletes nothing: give the permission and run the same
command again ([when it still deletes the Worker](limits.md#standalone-worker-media-bucket-checks-2254)).
`--confirm <site>` is the site name again, to show you mean it. See
[npm removal limits](limits.md#the-npm-package-npx-pagefeather).

In older releases: 0.7.2 deletes the Worker and the database, keeps the bucket
and the KV namespace, prints `LEFT BEHIND` for each with the command to delete
it by hand, and exits 3. The 0.6.0 message did not name the missing permission;
the 0.7.0 message names the list it could not read
([#3297](https://github.com/skyphusion-labs/pagefeather/pull/3297), read from
the code, not run on a live account). `--confirm <site>` is new in 0.7.0.

In 0.8.0 `worker` is the old spelling of `site`. It works with a note and is
removed in 0.9.0. Do not run `site` on 0.6.0: it prints `"site" was removed in 0.6.0`.

For a WooCommerce store, choose [MySQL on Workers Paid](start-paid.md).

## Turn on email

A new site sends no email. It has no mail sender: Pagefeather does not send from a `workers.dev` address. Until you set one:

- `wp_mail()` returns false, so WordPress and your plugins know that the send failed.
- The WordPress password reset form shows an error, and no email arrives.
- A WooCommerce account page can still say that it sent a password reset link. No email arrives. We read this in WooCommerce's code.
- Site Health shows the critical item "This site cannot send email". If a plugin uses `pre_wp_mail`, which lets it send mail itself, Site Health shows the recommendation "Pagefeather has no mail sender" instead.

This applies to releases after 0.8.0. In 0.8.0 and older, `wp_mail()` still returns true, the email is dropped, and Site Health does not say it.

To set a mail sender on a site that you made with `site add`:

1. Use a domain that has Cloudflare DNS in the same Cloudflare account. In the Cloudflare dashboard, set up that domain in Email Sending.
2. In the dashboard, open **Workers & Pages**, then the Worker of your site, then **Settings**, then **Variables and Secrets**.
3. Add `MAIL_FROM` with an email address on that domain. Then select **Deploy**.

On the Workers Free plan, mail goes only to addresses that you have verified in your account. To send to any address, you need Workers Paid ([Cloudflare's limits](https://developers.cloudflare.com/email-service/platform/limits/), read 2026-12-29).

`site update` keeps the variables of the Worker, so `MAIL_FROM` stays. We read this in the code. We have not tested these steps on a live `site add` site yet.

If you deployed from a copy of the source code, add `MAIL_FROM` and `REPLACE_INPUTS=1` to the command you used to make the site, and deploy again. Without `REPLACE_INPUTS=1` the deploy is refused, because the site remembers its settings ([mail](../../deploy/README.md#mail-for-b-dosql)). A variable that you add only in the dashboard is not part of that deploy.

## At a glance

- **Plan.** Workers Free or Workers Paid. This page is the start for Workers Free. On Workers Paid with MySQL, use [Start here (Workers Paid)](start-paid.md).
- **What it costs a month.** Workers Free: $0. Workers Paid: $5 ([cost](cost.md#plan-limits), read 2026-11-03). Images and files use R2's free tier, 10 GB a month, then a small metered charge.
- **Limits, measured.**
  - On Workers Free: 100,000 Worker requests a day, 5 million database rows read and 100,000 rows written a day, 10 ms of CPU time for each request ([Free or Paid](#free-or-paid)).
  - WooCommerce activated with the [pack store](limits.md#woocommerce-on-workers-free-with-the-pack-store-3212), but memory resets can lose writes. It is [experimental and unsupported](limits.md#woocommerce-on-the-built-in-database-is-experimental-and-unsupported-4557).
  - The built-in database passed 171 of 229 WooCommerce tests in run rc1212 (2026-12-13), against 193 (approach A) and 192 (WfP kind a) for the MySQL option in the same run ([rows](../results.md#2232-rc2-conformance-on-azure-mysql-paid-window-w5-sprint-rc1212)). That is the newest WooCommerce figure for the built-in database. In round cqjdbq (2026-12-25) the MySQL option passed 217 (approach A) and 216 (WfP kind a) of 229 ([rows](../results.md): `#2548`, boxes `cqjdbqp-b01` and `cqjdbqw-b01`).
  - A site resets under heavy WooCommerce load ([limits: #1022](limits.md#woocommerce-on-the-built-in-database-option-the-site-resets-under-heavy-load-a-tracked-limit-1022)). Memory decides how many plugins fit ([limits](limits.md#how-many-plugins-fit)).
  - More: [3. What are my limits?](#3-what-are-my-limits) and the [known limitations](limits.md).
- **Remove it.** [Remove a site](#remove-a-site): one command. On the npm path it needs a token that can read Pages projects to delete everything.

We use two names on this page:

- **The built-in database option.** Your site's database lives inside Cloudflare, next to the site. You need no MySQL server. This page installs this option.
- **The MySQL option.** Your site uses a MySQL database that you run somewhere else. It is for a WooCommerce store. Pagefeather is pre-alpha: test with it, and do not run a real shop on it yet. It has [its own Start here](start-here-mysql.md).

**Which one?** We recommend the MySQL option, with your own MySQL through Hyperdrive. This page, the built-in database, is for WordPress sites. WooCommerce on it is [experimental and unsupported](limits.md#woocommerce-on-the-built-in-database-is-experimental-and-unsupported-4557). It passed 171 of 229 WooCommerce tests in run rc1212 (2026-12-13), against 193 (approach A) and 192 (WfP kind a) for the MySQL option in the same run. In round cqjdbq (2026-12-25) the MySQL option passed 217 and 216 of 229 ([rows](../results.md): `#2548`, boxes `cqjdbqp-b01` and `cqjdbqw-b01`); the built-in database was not run on WooCommerce in that round. The open defects are on the [limits page](limits.md#which-tier-and-the-b-dosql-limits).

## Latency

<!-- latency:begin run=cq61u7 -->
**Latency, run cq61u7** (2026-12-21, build d273d4ba, mode canary, 60 s per step). Tier: Paid, built-in database (`p-paid-dosql`).

| Route | Clients | p50 ms | p95 ms | Requests | 4xx | 5xx | Timeouts |
| --- | --- | --- | --- | --- | --- | --- | --- |
| browse | 1 | 57 | 106 | 593 | 0 | 0 | 0 |
| browse | 100 | 909 | 1993 | 2699 | 0 | 0 | 0 |
| cached | 1 | 34 | 68 | 832 | 0 | 0 | 0 |
| cached | 100 | 952 | 2171 | 2642 | 0 | 0 | 0 |
| uncached | 1 | 465 | 569 | 121 | 0 | 0 | 0 |
| uncached | 100 | 20919 | 29853 | 375 | 0 | 99 | 0 |

The p50 and p95 cover answered requests (any HTTP status). A request with no HTTP answer (a timeout or a broken connection) has no latency and counts only under Timeouts.

The numbers come from one test box in one region at one time. The run file: [`docs/results/latency/cq61u7.md`](../results/latency/cq61u7.md).

Latency is being worked on, and it is one reason Pagefeather is pre-alpha.
<!-- latency:end -->

Each site runs one PHP request at a time on the built-in database. Uncached requests can queue or fail. Read replicas are experimental, unsupported and not in 0.8.0. See [the limits of the queue and the read replicas](limits.md#uncached-requests-can-queue-or-fail-on-the-built-in-database-3668-3815).

## 1. How do I install it?

### What you need

- A Cloudflare account on **Workers Free** or on **Workers Paid**. The built-in database option runs on both. Workers Free costs nothing and has lower limits. Workers Paid costs $5 a month ([plan limits and cost](cost.md#plan-limits)). Read [Free or Paid](#free-or-paid) below before you choose.
- A computer with macOS or Linux. On Windows, use WSL (Windows Subsystem for Linux) and follow the Linux steps.
- A little time for the Cloudflare setup in your browser. The commands then run by themselves.

### Free or Paid

This page installs the built-in database option. It runs on both plans. The plan changes the limits, not the commands.

| Step | Workers Free | Workers Paid |
| --- | --- | --- |
| Step 1, item 1 (sign in) | Do it | Do it |
| Step 1, item 2 (buy Workers Paid) | **Skip it** | Do it |
| Step 1, items 3 to 6 (workers.dev name, R2, token, Account ID) | Do them | Do them |
| Steps 2 to 5 (tools, code, make the site, password) | Same commands | Same commands |

What is different on Workers Free ([plan limits](cost.md#plan-limits)):

- **WooCommerce on Free.** The [Free store run](../results/runs/3212-woo-shop-free.md) completed eight orders with the pack store on. That shell test did not cover this npm package. Use MySQL on Workers Paid for a store. Before the pack store ([#2178](https://github.com/skyphusion-labs/pagefeather/issues/2178)), a deploy with `WOO_ACTIVE=1` failed, activating WooCommerce from wp-admin gave a 500, and `/shop/` gave a 500 (fi1211 stranger run, main d9360b24, rows on [#1861](https://github.com/skyphusion-labs/pagefeather/issues/1861)). A plain WordPress site does install and serve on Free. Before that, WooCommerce editing was already measured as not fitting Free's memory ([#638](https://github.com/skyphusion-labs/pagefeather/issues/638)). Use Workers Paid for WooCommerce. On Workers Paid it installs: the deploy ended with exit 0, WooCommerce 11.2.1 was active, and the shop pages answered ([measured](https://github.com/skyphusion-labs/pagefeather/issues/1861#issuecomment-7618217358), pi1211 stranger run, main 3d8fb89b, `WOO_ACTIVE=1 VARIANT=b-dosql`; see step 4 and "How do I get to my site?").
- **Daily caps.** 100,000 Worker requests a day, and 5 million rows read and 100,000 rows written a day in the site's database ([deploy reference](../../deploy/README.md)). A page served from the cache costs none of the database rows.
- **The Worker has 10 ms of CPU time for each request.** The site's Worker used 1 to 4 ms when measured; PHP runs in a Durable Object ([deploy reference](../../deploy/README.md)).
- **The persistent object cache is off by default, on both plans ([#2648](https://github.com/skyphusion-labs/pagefeather/issues/2648)).** The site gets `OBJECT_CACHE_L2=off`, and no `OC_KV` namespace is made. Reason: we measured it on Workers Free, and a cold page was slower with it ([the run](../results/runs/2648-object-cache-l2.md)). Workers Paid was not measured. The in-memory object cache is a different switch (`OBJECT_CACHE`).
- **To turn it on, set it when you add the site:** `OBJECT_CACHE_L2=on pagefeather worker add ...`. For a site that already exists, run `OBJECT_CACHE_L2=on pagefeather worker update <name>`: it makes the `OC_KV` namespace and binds it. A site with `OBJECT_CACHE=off` (a Free site by default) needs `OBJECT_CACHE=on` in the same command.
- **An update can turn it off.** `worker update` turns the cache off for a site that has `OBJECT_CACHE_L2=on` and no record of a choice, and prints one line with the command that keeps it on. This includes a site where you chose `on` before the choice was recorded. A site with a recorded choice, or with Redis set up (`OBJECT_CACHE_BACKEND`), stays as it is. Redis was not measured. `pagefeather preview update <name>` shows the line before you update.
- **The whole object cache is off on Workers Free ([#3201](https://github.com/skyphusion-labs/pagefeather/issues/3201)).** `worker add` reads your plan with one probe upload before it makes anything. On Free (and when the plan cannot be read, the safe side) the site also gets `OBJECT_CACHE=off`. The SQLite database, the media bucket and the public page cache stay on. `add` prints one line with the plan it read and the defaults it chose. To choose yourself, set `OBJECT_CACHE` or `OBJECT_CACHE_L2` to `on` or `off` in the environment of `worker add`; your value wins. `worker update` takes `OBJECT_CACHE_L2` from its environment to change it. Limit: measured by fetch fixtures, not yet on a live Free account.
- **Other paths need Workers Paid.** The MySQL option stops at Free's CPU limit, and many sites on Workers for Platforms need a paid plan ([cost](cost.md)).

Limit of this page: Free was measured on 2026-11-15 for the memory limit ([#638](https://github.com/skyphusion-labs/pagefeather/issues/638), [From a LAMP host](from-lamp.md)). The steps on this page ran again on 2026-12-13 at RC2, on the Free test account ([row](https://github.com/skyphusion-labs/pagefeather/issues/1861#issuecomment-7673759519)). That was one run, on a test account with earlier residents, not a new sign-up, and the macOS lines of step 2 did not run. A plan limit can change ([cost](cost.md)).

### Step 1: set up Cloudflare (in your browser)

1. Sign up at [dash.cloudflare.com](https://dash.cloudflare.com/sign-up), or sign in.
2. **Workers Paid only:** buy **Workers Paid**: go to **Workers & Pages**, then **Plans**, and choose **Workers Paid**. **On Workers Free, skip this step.**
3. While you are in **Workers & Pages**, note your **workers.dev** name. Cloudflare asks you to choose one the first time. Your site's address uses it.
4. Turn on **R2**: go to **R2 Object Storage** and select **Purchase R2 Plan** (the free tier is enough). Your uploaded images and files are kept there.
5. Make an API token: go to **My Profile**, then **API Tokens**, then **Create Token**, then **Create Custom Token**. Give it these permissions, for your account:
   - Account, **Workers Scripts**, Edit
   - Account, **Workers R2 Storage**, Edit
   - Account, **Workers KV Storage**, Edit (the npm command only)
   - Account, **Cloudflare Pages**, Read (the npm command only, and only to remove a site with `--delete-data`)

   There is no D1 permission: this option has no D1 database. The clone steps 2 to 5 need only the first two. Measured on Free at RC2: a token with exactly those two permissions was enough for `VARIANT=b-dosql MEDIA=1 BENCH=0`, from deploy to login to destroy ([row](https://github.com/skyphusion-labs/pagefeather/issues/1861#issuecomment-7673759519)). No Cloudflare call in the deploy and destroy scripts needs Account Settings Read. An earlier run also had that permission ([row plain1](https://github.com/skyphusion-labs/pagefeather/issues/1861#issuecomment-7617141870)); it is not needed.

   The dashboard calls a permission **Edit**. The account's permission group list (`GET /accounts/{id}/tokens/permission_groups`) calls the same group **Write**: Workers Scripts Edit is the group `Workers Scripts Write`. [deploy/wfp/README.md](../../deploy/wfp/README.md#the-deploy-token) uses the API names.

   Set an end date on the token and delete it when you are done. Cloudflare has no narrower scope than the account, so these permissions reach every Worker and every R2 bucket of the account, not only this site's. If the account holds other Workers or buckets, use a separate test account. The [onboarding guide](onboarding.md) says the same.

   Select **Continue to summary**, then **Create Token**. Copy the token now. Cloudflare shows it only once.
6. Copy your **Account ID**. It is on the right side of the **Workers & Pages** page.

### Step 2: install the tools (in your terminal)

You need git, Node.js 22 or later, and Python 3.11 or later. You also need curl, zip, unzip, and lsof. Terraform 1.5 or later is enough for local state. R2 state needs Terraform 1.10 or later ([#1488](https://github.com/skyphusion-labs/pagefeather/issues/1488)). macOS already has curl, zip, unzip and lsof. If you use an Azure MySQL server (`onboard azure` or `site_db.py`), you also need the MySQL client: `sudo apt-get install -y mysql-client` on Ubuntu or Debian, `brew install mysql-client` on macOS (then follow brew's note to add it to your PATH).

On **macOS**, with [Homebrew](https://brew.sh):

```sh
brew install git node python unzip
brew tap hashicorp/tap
brew install hashicorp/tap/terraform
```

We checked these steps on Linux. The macOS lines are not yet tested on a fresh Mac.

On **Ubuntu or Debian** (and on Windows in WSL):

```sh
sudo apt-get update
sudo apt-get install -y git curl zip unzip lsof python3 gnupg
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo bash -
sudo apt-get install -y nodejs
curl -fsSL https://apt.releases.hashicorp.com/gpg | sudo gpg --dearmor -o /usr/share/keyrings/hashicorp.gpg
echo "deb [signed-by=/usr/share/keyrings/hashicorp.gpg] https://apt.releases.hashicorp.com $(lsb_release -cs) main" | sudo tee /etc/apt/sources.list.d/hashicorp.list
sudo apt-get update && sudo apt-get install -y terraform
```

If you will import an existing site, install the PHP CLI with SQLite support before you run the import. On macOS, use `brew install php`. On Debian or Ubuntu, use `sudo apt-get install -y php-cli php-sqlite3`. Check that `php -m` lists `pdo_sqlite`.

### Step 3: get the code

These steps build one site from a clone. For the packaged SQLite bundle, see [Install one WordPress site with npm](#install-one-wordpress-site-with-npm). For a SaaS zone, see [Onboarding, the npm package](onboarding.md#the-npm-package-no-clone).

```sh
git clone https://github.com/skyphusion-labs/pagefeather.git
cd pagefeather
```

### Step 4: make your site

Type your token at the prompt (it is not shown, and it stays out of your shell history). Put your Account ID in place of the dots. Choose a short site name in place of `my-site`: lower-case letters, numbers and dashes.

```sh
stty -echo; printf 'Cloudflare API token: '; read -r CLOUDFLARE_API_TOKEN; stty echo; echo; export CLOUDFLARE_API_TOKEN
export ACCOUNT_ID=...
VARIANT=b-dosql MEDIA=1 BENCH=0 NAME=my-site ./deploy/deploy.sh
```

It builds WordPress, makes the site in your account, and installs WordPress. At the end it prints your site's address. On our test machine (Linux, 4 CPUs) this took 90 seconds. On a 2 vCPU, 2 GB box a plain WordPress site took 219 s and 256 s in two runs (fi1211 stranger run, [#1861](https://github.com/skyphusion-labs/pagefeather/issues/1861)). A slower computer takes longer.

**WooCommerce at deploy time (`WOO_ACTIVE=1`).** Add `WOO_ACTIVE=1` to the command above to activate WooCommerce when the site is made. The MySQL option's command uses it ([Start here: MySQL](start-here-mysql.md)). For this plain WordPress tutorial leave it out. For the Free test with WooCommerce, see the [pack store limits](limits.md#woocommerce-on-workers-free-with-the-pack-store-3212).

On Workers Paid it works. What to expect, measured on a 2 vCPU, 2 GB box ([row woo1 and woo2](https://github.com/skyphusion-labs/pagefeather/issues/1861#issuecomment-7618217358)):

- The deploy ends with exit 0. It took 361 s and 388 s in two runs. A plain site took 255 s on the same box, so WooCommerce adds about 100 s.
- The log has the line `== activate WooCommerce`, and after it `"installed":true,"version":"11.2.1"` and `"active":true`. The version is the one that run installed.
- Then go to the shop pages in [How do I get to my site?](#2-how-do-i-get-to-my-site).

**If the command stops before the end.** A transient Cloudflare API error can stop `deploy.sh` (in one import run it stopped with exit 1 after 218 s, on a read of the deployments API, and printed that it was stopping). Read the last lines. Run the same command again. Do not go to step 5 until the command ends with exit 0. The general advice is in [If a command stops](operator.md#if-a-command-stops). We did not measure whether a second run always clears the error.

### Step 5: get your admin password

```sh
cd deploy/terraform
terraform workspace select my-site
terraform output -raw admin_password
```

Keep this password safe. The folder `deploy/terraform/terraform.tfstate.d/` holds your site's secrets. Do not share it or put it in git.

**Other ways to install** (one line each):

- **Many sites on one account:** the [site manager](../../deploy/oneclick/README.md), with a Deploy button and no terminal, on Workers for Platforms ($30 a month). See also the [operator guide](operator.md).
- **One MySQL site on Workers Paid, with one command:** [Start here (Workers Paid)](start-paid.md).
- **A WooCommerce store from a clone:** the MySQL option, in [its own Start here](start-here-mysql.md). Pagefeather is pre-alpha: test with it, and do not run a real shop on it yet.
- **All other ways:** [Other ways to install](other-ways-to-install.md).
- **Move an existing site here:** [import from a mysqldump](../../deploy/import/README.md).
- **Move this Free blog to the MySQL option on Azure:** [Move a Free blog to Azure MySQL](move-to-azure.md). The move ran end to end from Workers Paid. A move from Free remains unmeasured.
- **Every setting, for engineers:** the [full reference](../../deploy/README.md).

## 2. How do I get to my site?

- **Your site:** `https://my-site.<your-workers.dev-name>.workers.dev`. Step 4 prints it.
- **wp-admin:** add `/wp-admin/` to that address. The user name is `admin`. The password is the one from step 5. If you lose it, [set a new one](operator.md#lost-the-admin-password).

**If you made the site with `WOO_ACTIVE=1` (WooCommerce, Workers Paid).** Add these paths to the same address:

- `/shop/`, `/cart/` and `/my-account/` each answered 200 on a new site. The shop lists nothing until you add a product.
- `/checkout/` answered 302 to `/cart/` while the cart was empty. That is how WooCommerce answers an empty cart. It is not a fault.
- With a product in the cart, `/cart/` and `/checkout/` each answered 200, and the checkout block was on the page.
- To add a product, use **Products**, then **Add New** in wp-admin. We made the test product through the WooCommerce REST API (201), not in the wp-admin editor. WooCommerce here is experimental and unsupported ([why](limits.md#woocommerce-on-the-built-in-database-is-experimental-and-unsupported-4557)).
- **Checkout cannot finish out of the box.** No payment method is set up (the Store API listed `payment_methods: []`). Placing an order was not tested.
- A new product did not show on `/shop/` right after it was made. The test did not fetch the page again after waiting, so we cannot say if the page cache was the cause ([a changed page can show its old copy](#3-what-are-my-limits)).

Source: [rows woo1 and woo2](https://github.com/skyphusion-labs/pagefeather/issues/1861#issuecomment-7618217358), pi1211 stranger run, main 3d8fb89b, Workers Paid.

**First settings to check:**

1. **Users, Profile:** set your own email address, and change the password if you want to.
2. **Settings, General:** the site title, the tagline and the time zone.
3. **Settings, Permalinks:** choose **Post name** and select **Save Changes**.
4. **Plugins:** activate the plugins you need from the list (see the limits below).

To use your own domain, deploy again with `CUSTOM_DOMAIN=www.example.com` ([full reference](../../deploy/README.md#options)).

## Remove a site

**This deletes the site and everything in it, and it cannot be undone.** It deletes the site's Worker and its database (every post, page, order and user), the bucket with your uploaded images and files, and the site's secrets. If you want to keep your content, make a copy first ([full reference](../../deploy/README.md#remove-a-site-safely)).

From the `pagefeather` folder you cloned, with the same two `export` lines from step 4 in place:

```sh
NAME=my-site ./deploy/destroy.sh
```

Before it deletes anything, it checks that `my-site` is a site this folder made. After it, your site's address answers "not found".

Near the end it prints `Destroy complete! Resources: 5 destroyed.` That count is only the Terraform part: the 4 site secrets and the media bucket. The Worker, and with it the site's database, is deleted before that, on the line `destroy: Worker my-site is gone (API: 404)`. So 5 is the full count, not a partial one (measured 2026-11-23 on a new site).

With the token from step 1, wrangler may also print a red `✘ [ERROR]` line about `/storage/kv/namespaces` and `Authentication error [code: 10000]`. That token has no KV permission. After such a run we read the account with a KV token and found no KV namespace left. You can ignore this line. The command reads the API after the delete, and the `is gone (API: 404)` line is the result (measured 2026-12-11).

## 3. What are my limits?

Each line has its measured figure and a link to the evidence.

- **Cost:** Workers Free costs nothing and has the lower limits in [Free or Paid](#free-or-paid). Workers Paid costs $5 a month. Images and files use R2's free tier, 10 GB a month, then a small metered charge ([plan limits](cost.md#plan-limits)).
- **You cannot install plugins from wp-admin.** The site is code-locked: install, update and edit are off, by design. You can activate and deactivate plugins in wp-admin ([why](from-lamp.md)).
- **You add plugins when you deploy.** [How to add, update and remove plugins and themes](plugins-and-themes.md). In short: add `PLUGINS="slug slug"` to the step 4 command. You can use the 18 popular plugins that are already checked and pinned ([the list](limits.md#the-18-checked-plugins)). Any other plugin has to be pinned first.
- **Memory decides how many plugins fit, not a count.** A page fails at about 117 to 119 MiB of memory. A WordPress-only site uses about 81 MiB on its heaviest admin page, so it has room for several typical plugins ([how many plugins fit](limits.md#how-many-plugins-fit)).
- **Some big plugins do not fit:** Yoast SEO, All in One SEO and Elementor are over the 64 MiB size limit, and Rank Math with WooCommerce runs out of memory ([how many plugins fit](limits.md#how-many-plugins-fit)).
- **WooCommerce here is experimental and unsupported** ([why](limits.md#woocommerce-on-the-built-in-database-is-experimental-and-unsupported-4557)). Under load the site can reset, and a write in progress can be lost. For any store, use the MySQL option ([details](limits.md#woocommerce-on-the-built-in-database-option-the-site-resets-under-heavy-load-a-tracked-limit-1022)).
- **Busy traffic:** one site handles about 5 uncached requests a second. Cached pages cost nothing extra ([evidence: what sets the limit](../research/perf-dosql.md#what-sets-b-dosqls-limit)).
- **A changed page can show its old copy for a while.** A visitor can see the old copy for up to 12 minutes in the worst case. Cloudflare allows 5 cache clears a minute per account after a first burst of 25, and a refused clear is tried again ([evidence](../research/approach-a-purge.md); [Cloudflare's purge limits](https://developers.cloudflare.com/cache/how-to/purge-cache/), read 2026-11-23).
- **Email is off until you set it up.** A `workers.dev` address sends no email, so password-reset emails do not arrive. See [Turn on email](#turn-on-email).
- **On the MySQL option only:** WooCommerce admin screens and bulk product edits are slow ([details](limits.md#woocommerce-admin-screens-and-bulk-product-edits-are-slow-on-the-mysql-option-1078)).

Everything that does not work yet is on the [known limitations](limits.md) page.
