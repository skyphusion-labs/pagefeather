# Deploy a WordPress site on Cloudflare, then measure it

One command makes the site, installs WordPress and measures it. Everything the site needs is code: Terraform makes the data plane, Wrangler deploys the code from a config that the script writes from the Terraform outputs. You do not copy an id by hand, and you do not click in a dashboard.

```sh
export CLOUDFLARE_API_TOKEN=...   # the default VARIANT=b-do: Workers Scripts, D1 (and R2 if MEDIA=1); not measured. VARIANT=b-dosql has no D1: see docs/guide/start-here.md, step 1
export ACCOUNT_ID=...
NAME=my-site ./deploy/deploy.sh
```

At the end the script prints the site address, the D1 time per statement, the `e2e.sh` result and the page times, and writes them to `deploy/results/<name>-<time>.json`. Remove the site with `NAME=my-site ./deploy/destroy.sh`.

**Tools:** git, Node.js 22 or later, Terraform 1.5 or later for local state (1.10 or later for R2 state), and **Python 3.11 or later** (macOS ships 3.9: install a newer one, for example with Homebrew). `deploy/wfp/site update` refuses an older Python before it changes anything, because its rollback reads the config with `tomllib` (#1385).

## The variants

`VARIANT` picks the design. Measured with this script on 2026-11-05 (one run each, from a laptop; numbers from a fixed Vultr runner will replace them). Uncached median seconds, 10 fresh renders per page.

| `VARIANT` | PHP runs in | Database | Plan | Home | Post | Dashboard | Editor | Database per statement | Result file |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `b-dosql` | a Durable Object | the same object's SQLite | Free | 0.73 | 0.67 | 1.11 | 1.40 | below the clock (no network) | `results/wp-ref-dosql-*.json` |
| `a` | the Worker | MySQL through Hyperdrive (`deploy/mysql`) | Paid | 0.87 | 0.96 | 1.03 | 1.96 | 8 to 9 ms | `results/wp-ref-a-*.json` |
| `c1` | a Container | SQLite on the container disk, Litestream to R2 | Paid | 0.84 | 1.09 | 1.07 | 3.17 | (not reported yet) | `results/wp-c1-*.json` |
| `b-do` | a Durable Object | D1, same location hint | Free | 1.89 | 1.71 | 1.62 | 3.49 | 10 to 13 ms | `results/wp-ref-do-*.json` |

Every variant passed `e2e.sh` 17 of 17 after a fresh install. `c1`: first start 85 s (image and install), cold start 22 s.

## What it makes (variant `b-do`)

| Part | Made by | Where |
| --- | --- | --- |
| D1 database (WordPress tables) | Terraform | `deploy/terraform/main.tf`. Primary in region `LOCATION`. |
| Secrets (salt, spike token, admin password) | Terraform (`random_password`) | Terraform state. Sent with `wrangler deploy --secrets-file`, in the same version as the code. |
| R2 bucket for the media library (`MEDIA=1`) | Terraform | `deploy/terraform/main.tf` |
| Worker and the PHP Durable Object | Wrangler | `runtime`, config `wrangler.deploy.<name>.toml` (written by `deploy.sh`) |
| WordPress install | `deploy.sh` (`/_install`) | Runs inside the PHP object |

The Worker serves static files and the page cache. Every request that needs PHP goes to one Durable Object, which runs WordPress in PHP (WebAssembly) and talks to D1. This runs on Workers Free: the Worker uses 1 to 4 ms of CPU per request (the Free limit is 10 ms), and the object has the CPU for PHP. Measured on 2026-11-05 on a Free account; see [docs/research/approach-b.md](../docs/research/approach-b.md) section 8i.

## Variant `c1`: WordPress and WooCommerce in a Container (Workers Paid only)

```sh
export CLOUDFLARE_API_TOKEN=...   # see "Token for c1" below
export ACCOUNT_ID=...             # an account on Workers Paid
VARIANT=c1 NAME=my-shop ./deploy/deploy.sh
```

Containers are on Workers Paid only. On Workers Free the deploy fails. The code is `research/c1-woo-container`; [docs/research/approach-c1.md](../docs/research/approach-c1.md) explains it and has the measurements.

| Part | Made by | Where |
| --- | --- | --- |
| R2 bucket `<name>-db` (the Litestream replica of the SQLite file) | Terraform | `deploy/terraform/c1.tf`. Location hint `LOCATION`. |
| R2 bucket `<name>-media` (uploads) | Terraform | `deploy/terraform/main.tf`. Always made for c1. |
| R2 key for Litestream: object read and write on `<name>-db` only | Terraform (`cloudflare_account_token`) | `deploy/terraform/c1.tf`. The S3 access key id is the token id; the secret is the SHA-256 of the token value. |
| Secrets (salt, admin password, ops token) | Terraform (`random_password`) | Terraform state. Sent with `wrangler deploy --secrets-file`, in the same version as the code. |
| Worker, the container application `<name>-store` and its Durable Object | Wrangler | `research/c1-woo-container`, config `wrangler.deploy.<name>.toml` (written by `deploy/variants/c1-config.sh`) |
| WordPress and WooCommerce install | The first container | `php/install.php`, when the replica bucket is empty |

There is no D1 database for c1. WordPress uses SQLite on the container disk, and Litestream copies every change to `<name>-db` (1 s interval). The container has no key for the media bucket: the Worker serves and writes uploads through its R2 binding.

What `deploy.sh` does for c1 (`deploy/variants/c1.sh`):

1. Terraform: the buckets, the Litestream key and the secrets.
2. Build the image tree (`research/c1-woo-container/build.sh`).
3. Write the Wrangler config from the Terraform outputs. `PUBLIC_HOST` is `<name>.<subdomain>.workers.dev`; the script reads the subdomain from the API before the deploy, because WordPress uses it as its address.
4. `wrangler deploy --secrets-file ... --containers-rollout immediate`. Wrangler builds the image with Docker, so Docker must run on the machine.
5. Wait for the container rollout of the deploy to complete (issue #106): the containers API, application `<NAME>-store`, the newest rollout whose `target_version` is the application's `version`, until its `status` is `completed`. The application's version moves only when a rollout completes (issue #126, measured on `wp-c1-w92b`: version 2 for about 6 minutes while "2 -> 3" ran). So when a rollout starts FROM that version (`current_version` is the version, `target_version` above it), the deploy follows the newest such rollout. A `reverted` rollout, a `replaced` one with no rollout from its version for `ROLLOUT_REPLACED_POLLS` reads, or none completed in `ROLLOUT_TIMEOUT`, fails the deploy. The version comes from `GET .../applications/<id>` on each read (the list answer is stale), and a new application at version 1 with no rollout at all counts as placed. If the API cannot be read 3 times in a row, it waits a fixed `ROLLOUT_WAIT` instead and says so. Then stop the container once (`POST /_store-stop`). A container that starts before the rollout ends runs the old image; the next request starts one from the new image. On a new site there is no container yet, and the stop does nothing.
6. Wait for `GET /` to answer 200 (`first_start_s`). On a new site this includes the install.
7. `e2e.sh`, `tests/a/bench.py`, then one cold start: stop the container and time until a new container (a new id in `/_boot.txt`) restored the database from R2 and answers `GET /` (`cold_start_s`).

The query count per page comes from the mu-plugin `php/query-count.php`: it sends `x-d1-calls`, the header the harness reads (the Worker sends it only on a request with the valid `x-spike-token`, or on every request when `PERF_HEADERS=on`; the harness sends `SPIKE_TOKEN` when it is set), with the number of SQLite queries of the request. C1 sends no database time per query (the SQLite driver times queries only with `SAVEQUERIES`), so `db_ms` for C1 is empty, not 0.

### c1 options

| Variable | Default | Meaning |
| --- | --- | --- |
| `INSTANCE_TYPE` | `standard-1` | Container instance type. c1 is CPU bound: about 3 requests per second on `standard-1` (1/2 vCPU, 4 GiB), about 6 on `standard-2` (1 vCPU, 6 GiB), measured with APCu (docs/research/approach-c1.md). |
| `PHP_WORKERS` | 2 on `basic`, 4 on `standard-1`, 8 on `standard-2` | PHP-FPM children (issue #99; PHP built-in server processes before), 256 MB each. `basic` (1 GiB) dropped a connection with 4. |
| `IDLE_SECONDS` | `900` | The container stops itself after this many seconds with no request (see below). |
| `OBJECT_CACHE` | `apcu` | `apcu`: the APCu object cache drop-in (about 20 % less CPU per page, docs/research/approach-c1.md). `none`: no object cache. |
| `REPLICA_PATH` | `store` | Path of the Litestream replica in the replica bucket. Another path restores and writes another database; `store` stays as it was. |
| `QUEUE_RUNNER` | `local` | `local`: WP-Cron and Action Scheduler run from inside the container every `CRON_SECONDS` (10), and the Action Scheduler async loopback is off (issue #45). `loopback`: the loopback, as before. |
| `AS_TIME_LIMIT` | `5` | Seconds one queue run may take (Action Scheduler's default is 30). A long run holds one PHP server process, and a shopper whose connection lands there waits for it. |
| `PAGE_CACHE_TTL` | `120` | Seconds a storefront page stays fresh at the edge (visitors with no cart, session or login; docs/research/approach-c1.md, Storefront edge cache). A change purges it sooner. |
| `PAGE_CACHE_ZONE_TTL` | unset (off) | Seconds (1 to 31536000) a stored page may stay at a zone cache (`deploy/zone`). Sent as `cdn-cache-control` only on answers that the Worker stores. A Worker purge does not reach the zone copy. See [deploy/zone](zone/README.md). |
| `PAGE_CACHE_SWR` | `600` | Seconds after that during which the edge serves the old copy while it renders a new one |
| `QUEUE_LIMIT` | `16` | Requests the container may have in hand before a page, cart or add to cart gets 503 with Retry-After (0 = no limit). Checkout, payment callbacks and admin are always let in (docs/research/approach-c1.md, Bounded queue). |
| `RETRY_AFTER` | `5` | The Retry-After seconds of that 503 |
| `FLOW_LIMIT` | 2 x `QUEUE_LIMIT` | The higher cap for a shopper already in a cart flow (a Cart-Token or a WooCommerce session); never below `QUEUE_LIMIT` |
| `CONTAINER_TIMEOUT_S` | `60` | Seconds a shopper request (pages, cart, checkout, payment callbacks) or an operator request (`/_*`) waits for the container to answer before a 504 and its queue slot back (0 = no limit, issue #93). |
| `CONTAINER_EXEMPT_TIMEOUT_S` | `900` | The same for wp-admin, wp-login.php, logged-in users and REST with an Authorization header, which can be long (an import, an export). Never unbounded by default: unbounded requests to a dead container pinned the Store object to an old deploy (issue #105). 0 = no limit. |
| `WARM_START` | `off` | `product`: a product view (`/product/`, `/shop`, a product category or tag) starts the sleeping container in the background, so the first cart after a sleep is warm. At most once per `WARM_GAP_S` (`60`). `WARM_PATHS` (a regular expression) replaces the product paths. Cost: a container that would have slept stays awake up to `IDLE_SECONDS`. Issue #73: the first add to cart after a sleep, median 10.0 s with `off` and 5.1 s with `product` (3 trials each, docs/research/approach-c1.md). |
| `WARM_WP` | `on` | After every container start, one request from inside the container (`container/warm.php`, through nginx on `127.0.0.1:8081` only) boots WordPress and WooCommerce in PHP-FPM and compiles the Store API files, so the first shopper request finds OPcache and APCu warm. It writes nothing and sends no cookie. Issue #92: in the clean warm-start trial the first PHP request took 5.04 s and the next 0.26 s (docs/research/approach-c1.md). The boot log shows `warm: start` and `warm: done {...}`. |
| `CHECK_WAIT` | `600` | Seconds to wait after the deploy until the Store object is from this deploy (c1_check) |
| `PUBLIC_HOST` | `<name>.<subdomain>.workers.dev` | The address WordPress uses |
| `ROLLOUT_TIMEOUT` | `600` | Seconds to wait for the container rollout to complete |
| `ROLLOUT_POLL_S` | `10` | Seconds between two reads of the rollout |
| `ROLLOUT_REPLACED_POLLS` | `6` | Reads of a `replaced` rollout with no rollout from its version (and no newer version) before the deploy fails |
| `ROLLOUT_WAIT` | `60` | The fallback: seconds to wait before the one stop when the containers API cannot be read |
| `START_TIMEOUT` | `900` | Seconds to wait for the first 200 |
| `BOOT_LOG_WAIT` | `180` | Seconds after a container is first seen running until its boot log must exist in the replica bucket |
| `STALL_S` | `300` | Seconds with no new boot log line and no 200 before the deploy fails the start as stuck |

The wait for the first 200 also reads the boot log (issue #103, `deploy/variants/c1-bootwatch.py`). The container PUTs it to the replica bucket as `<REPLICA_PATH>.boot-<start epoch>.log` (`container/bootlog.sh`). The deploy reads the newest log with a start epoch at or after the stop (less 10 s for the clocks), with the Litestream key, and prints each new line as `boot: ...`. It fails before `START_TIMEOUT` in two cases:

- A container runs (`running` in `/_store-info`), but there is no such log `BOOT_LOG_WAIT` s after it was first seen running: the container did not reach `bootlog.sh`. While the platform has placed no container (`running` false), the deploy waits on, up to `START_TIMEOUT`, and then says that the platform started no container, which is a placement or start problem that a redeploy does not fix (issue #120: a new application's first container came after 4 minutes on 2026-11-06). That message also shows each distinct error the containers API gave during the rollout wait, and the API's state now, so the log names the platform as the cause. If `/_store-info` cannot be read, `BOOT_LOG_WAIT` counts from the stop, and the deploy says so.
- The log got no new line for `STALL_S` s and there is still no 200: the start stopped. The message shows the last line, which is the last step that ran.

Every failure names the answers that the `GET /` probes got (for example `probes 36 (503 x36)`). Both stuck messages give the recovery for a stuck container (a deploy with a changed `INSTANCE_TYPE`, issue #93). If the bucket cannot be listed (for example a 403), the deploy says so once and waits only for the 200, up to `START_TIMEOUT`, as before. The stall age is measured on the laptop, from when the deploy last saw the log grow, so a container clock that is off does not change it. The log is uploaded every 10 s for 10 minutes and then every 60 s, so `STALL_S` must stay well above 60 s. The longest silent step is the install on a new site, which now has a line before and after it; a whole first start on a new site took 98 s on 2026-11-06 (`docs/results.md`).

### How the container sleeps

The container disk is lost when the container stops. The next request starts a new container, which restores the database from `<name>-db` (`litestream restore`), then serves.

The `sleepAfter` of the Container class did not stop the container (measured 2026-11-04, docs/research/approach-c1.md). So the container stops itself: every request except `/ping` and `/_boot.txt` marks the time, and a loop in `container/entrypoint.sh` checks once a minute. After `IDLE_SECONDS` with no request it sends SIGTERM to Litestream, which finishes its sync, and the container exits. Platform health checks hit `/ping`, so they do not keep it awake.

### What c1 costs

From [Containers pricing](https://developers.cloudflare.com/containers/platform/pricing/), read 2026-11-05. Memory and disk bill for the provisioned size of the instance type while the container runs; CPU bills only while busy.

| | Included in Workers Paid each month | Then |
| --- | --- | --- |
| Memory | 25 GiB-hours | $0.0000025 per GiB-second |
| CPU | 375 vCPU-minutes | $0.000020 per vCPU-second |
| Disk | 200 GB-hours | $0.00000007 per GB-second |

`standard-1` is 1/2 vCPU, 4 GiB memory, 8 GB disk. The 25 included GiB-hours are about 6 awake hours of `standard-1` a month (about 25 of `basic`, 1 GiB). After that, an awake `standard-1` is about $0.038 an hour for memory and disk ($0.036 + $0.002), about $27 for a month awake all the time, plus CPU while busy. A site that sleeps (`IDLE_SECONDS`) bills only for its awake hours. R2 storage and operations for the two buckets bill as R2.

### Token for c1

The token in `CLOUDFLARE_API_TOKEN` must be able to: deploy Workers (Workers Scripts edit), make Containers and push their image, make R2 buckets (Workers R2 Storage edit), and make an account API token (Account API Tokens edit), because Terraform makes the Litestream key. Without the last one, `terraform apply` fails at `cloudflare_account_token.litestream`. The deploy also reads the container rollout (`c1_wait`, issue #106); "Workers Containers Write", which making Containers needs, is enough for that (read 2026-11-06: applications and rollouts both 200 with a token that had only that group).

**Account API Tokens edit is a high-risk permission.** A token that can make tokens can make one with any permission and no end date, and deleting this token does not delete the tokens it made. Use a short end date on it. After the deploy, list the account's tokens and delete any you do not know. After `destroy.sh`, check that the Litestream token is gone. **Make this token in the dashboard.** Cloudflare refuses API Tokens edit on a token made through the API (error 1001, [deploy/wfp/README.md](wfp/README.md#the-bucket-keys-273); measured on 2026-12-11 for a minted token with `Account API Tokens Write`, [#2199 comment](https://github.com/skyphusion-labs/pagefeather/issues/2199#issuecomment-7613549557)), so a script cannot make it.

### Mail for b-dosql

`b-dosql` has no mail program either. `php/wp-mail-queue.php` hands each `wp_mail()` to the Worker, which sends it with the `send_email` binding after the request. The From address is `MAIL_FROM` when you set it. When you do not, and the site host is a domain that can send (not `workers.dev`), the address is `wordpress@<that host>`. A `workers.dev` site sends nothing until you set `MAIL_FROM`: until then `wp_mail()` returns false and Site Health says that the site cannot send email. The display name is `MAIL_FROM_NAME` only. It is not the name WooCommerce, and it is not `wordpress@skyphusionwp.dev`, unless you set that address yourself for a demo.

The binding can send from that one address. A different From on the message becomes the Reply-To, except an address that cannot receive mail (`example.com`, `workers.dev`, and the other reserved names). The domain has to be onboarded for Email Sending or the send fails. The c1 mail section below says how to onboard a domain. `skyphusionwp.dev` is one such domain only when you set `MAIL_FROM` to an address on it.

### SMTP with a WordPress mail plugin

Add WP Mail SMTP to the site build and activate it. Choose **Other SMTP**.
Use the relay's DNS name, enable authentication, and enter the credentials
with the plugin. Choose **SSL** for port **465** or **TLS** for port **587**.

For standalone Cloudflare Workers, pass `SMTP_PLUGIN_RELAY=smtp.example.com:587` to `deploy.sh`.
On Bunny, pass `--smtp-plugin-relay smtp.example.com:587` to the installer or
set `SMTP_PLUGIN_RELAY` in the Edge Script environment. The WordPress
settings can submit mail only to this endpoint. The relay setting pins the
host and port. The plugin chooses the account credentials. To restrict
recipients, use `MAIL_ALLOWED_TO` on Cloudflare or `--mail-allowed-to` on
Bunny with 1 to 10 comma-separated addresses. The SMTP bridge checks
every envelope recipient before connecting. Bunny SMTP-only sites can
use this setting without a Resend sender, token or mail outbox.

Live tests confirmed delivery on port 465 for standalone Approach A,
Cloudflare b-dosql, and Bunny SQLite. Bunny SQLite also delivered on port
587. A b-dosql send on port 587 failed. See the
[live mail plugin results](../docs/engineering/plugins.md#live-mail-feature-checks-2026-12-15).

This setting enables WordPress's PHPMailer hooks and replaces the default
Pagefeather mail queue for the site. Keep the mail plugin active while the
setting is present. The send waits for the relay's reply for up to 4.5
seconds. Pagefeather does not retry plugin SMTP sends. If the relay drops
the connection before acknowledging the message, check the relay before
resending. A message can have up to 50 recipients and 256 KiB of encoded
MIME, including attachments. Port 25 and plugins that open their own
socket have no SMTP transport here.

### Mail for c1 (issue #104)

The container has no mail program. `php/c1-mail.php` (a mu-plugin on `pre_wp_mail`) sends each `wp_mail()` to the Worker through the outbound path (`http://worker.internal/`). The Store object then sends it with a [Cloudflare Email Service](https://developers.cloudflare.com/email-service/) `send_email` binding. Without the settings below, the site sends no mail, and every `wp_mail()` returns false with the code `c1_mail_not_configured`. The failure fires `wp_mail_failed` and is counted in `/_store-info` (`mail`) and `/_stats.php?what=mail`. Mail is never lost in silence.

Before you deploy:

1. Your sending domain must use Cloudflare DNS, on the same account. Email Sending is in beta and needs Workers Paid to send to any address: 3,000 messages a month are included, then $0.35 per 1,000 (Email Service pricing, read 2026-11-06).
2. Onboard the domain or a subdomain for sending. Wrangler 4.107 can do it: `deploy/wr email sending enable mail.example.com`, or `./deploy/email-sending.sh enable mail.example.com`. The dashboard can too: Email Service, Email Sending, Onboard Domain. This adds DNS records: an MX, an SPF TXT and a DKIM TXT on a `cf-bounce` name, and a DMARC TXT on `_dmarc`. Read them with `deploy/wr email sending dns get mail.example.com`, or `./deploy/email-sending.sh status mail.example.com` for the account list. A subdomain keeps the records off your main domain, so mail already set up there is not changed. `skyphusionwp.dev` is the demo sending domain for this repository when `MAIL_FROM` is an address on it. Onboarding it is a zone change. The script does not run it for you.
3. Set `MAIL_FROM` to an address on that domain.

`deploy.sh` checks the domain before the deploy, with the same API that `wrangler email sending list` uses. If the domain is not onboarded and enabled, it stops. That check needs a token with Zone Read and "Email Sending Write". Email Sending Write is an ACCOUNT-scoped permission group, not a zone one (read from the account's permission groups, 2026-11-06). The onboarding itself needs Email Sending Write, Zone Read and DNS Read. Removing records that are left behind needs DNS Write on the zone. Whether a deploy with a `send_email` binding needs Email Sending Write as well is NOT measured: both live deploys of #104 used a token with every group. It matters only with `MAIL_CHECK=0`, because the check itself needs that group (the open question is recorded on #104).

| Option | Default | Effect |
| --- | --- | --- |
| `MAIL_FROM` | none | The address the site sends from. The binding can send from this address only. When WordPress asks for another From (a plugin, a contact form), that address becomes the Reply-To. |
| `MAIL_FROM_NAME` | the name WordPress asks for | The sender name |
| `ADMIN_EMAIL` | `MAIL_FROM` | The admin user's address and the site's address, set when a NEW site is installed. New-order mails go here, so use a mailbox that someone reads. With `MAIL_FROM` set, the install also sets WooCommerce's From address (Emails settings) to `MAIL_FROM`. |
| `MAIL_ALLOWED_TO` | none | For a test deploy: 1 to 10 comma-separated addresses. The `send_email` binding can send to these only (`allowed_destination_addresses`). Every variant: c1 since #104, `a` and `b-*` and deploy/wfp since #1056 (a recorded wfp setting). Needs `MAIL_FROM`; a bad list is refused before any step. |
| `MAIL_CHECK` | `1` | `0` skips the domain check (for a negative test only) |

The Reply-To: when WordPress or a plugin asks for another From, that address becomes the Reply-To, so a reply reaches it. A Reply-To that cannot receive mail is dropped: the reserved `example.com`, `example.org`, `example.net`, `.invalid`, `.test` and `localhost`, and `workers.dev`. On an EXISTING site (one restored from a replica, so not installed again), the install values stay as they were. Set the admin email (Settings, General) and WooCommerce's From address (WooCommerce, Settings, Emails) to real addresses once. The customer mails otherwise carry the old From, `admin@example.com` from the first install, which the Worker now drops as a Reply-To, and no reply reaches you.

To stop sending from a domain: `deploy/wr email sending disable mail.example.com --force`. Without `--force`, in a shell with no terminal, it prints "Not disabling." and EXITS 0, so a script reads success where nothing changed (Wrangler 4.107, measured 2026-11-06). The disable removed 5 of the 6 records and left the DMARC TXT on `_dmarc`, so delete that record yourself, then check that the domain is gone from `deploy/wr email sending list`.

Limits (Email Service): 50 recipients a message (to, cc and bcc together), 25 MiB with attachments, and 32 attachments. The mu-plugin refuses a message over a limit before it is sent. The Worker does not retry: a transient send error is a failure that the counter shows.

### Remove a c1 site

```sh
NAME=my-shop ./deploy/destroy.sh
```

`destroy.sh` reads the variant from the site's Terraform state and runs `deploy/variants/c1-destroy.sh`: it deletes the container application `<name>-store`, then the Worker, then empties both buckets (R2 refuses to delete a bucket that has objects), then Terraform deletes the buckets, the Litestream key and the secrets. To empty the media bucket, Terraform first gives the Litestream key that bucket too (`teardown = true`); the Worker and the container are deleted at that point. The database replica and the uploads are deleted. Nothing is kept. A key change can take some seconds to reach R2: `deploy/variants/r2-empty.sh` tries a refused (401 or 403) list or delete again for up to `R2_RETRY_S` (90 s), and logs the first refusal and when it was accepted. On 2026-11-06 the first delete in a media bucket that had objects got 403 just after the key was widened (issue #115).

## Variant `b-dosql`: the database in the PHP object

The same Worker and PHP object as `b-do`, with `DB_IN_DO=on`: each statement runs on the object's own SQLite storage (`ctx.storage.sql`), so a query is not a network call. There is no D1. One object holds the site: one writer, data in the object, point-in-time recovery for 30 days ([Durable Objects](https://developers.cloudflare.com/durable-objects/)). Move a site in or out with `runtime/dbmove.py` (`/_dbexport`, `/_dbimport`). An import has one request per part. From the first part until the part with the end line, the site answers each visit with 503 and `Retry-After`, runs no PHP and runs no cron (#4984). The routes that take the operator token still work. Nothing ends this by time: if an import stops in the middle, send the whole import again with `replace=1`. Details: [docs/research/approach-b.md](../docs/research/approach-b.md) section 8j.

To import an existing WordPress site from a mysqldump, use `deploy/import.sh`: see [deploy/import/README.md](import/README.md).

**The remote packs are on by default (#598), as on every deploy/wfp site.** OPcache and `site.zip` leave the bundle as packs under `/_pf/` (#563, #569), and the config gets `run_worker_first = ["/_pf/*"]`. `OPCACHE_REMOTE=0` turns both off; `OPCACHE_REMOTE=1 SITE_REMOTE=0` keeps the OPcache packs only. The rule is one file, `deploy/lib/remote-packs.sh`, which deploy/wfp sources too. #598's live run (issuecomment-6934185301, a WooCommerce store on Paid): without the packs, 14 of 40 `post-new.php` requests answered 500 with an isolate memory reset, and the object's isolate turned over on about every request; with them, 0 of 40 on one isolate. Before the upload, `deploy/wfp/remote_assets_check.py` refuses a packed build whose config lacks `/_pf/` first.

On Workers Free the object's SQLite has daily limits: 5 million rows read and 100,000 rows written (a public page reads about 160 to 220 rows; an admin page writes about 30 to 40). A page cache hit costs neither.

## Variant `a`: PHP in the Worker, MySQL through Hyperdrive (Workers Paid)

```sh
VARIANT=a MYSQL=vultr VULTR_API_KEY=... MYSQL_ZONE_ID=<zone> MYSQL_HOST=mysql-mysite.example.com NAME=my-site ./deploy/deploy.sh
```

`MYSQL=vultr` makes the database box with `deploy/mysql` (MariaDB with SSL; port 3306 open to Cloudflare's IPv4 ranges only; no SSH; $10 a month). `MYSQL=external` uses your own server: `MYSQL_HOST`, `MYSQL_USER`, `MYSQL_PASSWORD`, `MYSQL_DATABASE`. A public server must have SSL. For a server behind a Cloudflare Tunnel and Access (CR #141, `tests/ssh-source`), set `MYSQL_ACCESS_CLIENT_ID` and `MYSQL_ACCESS_CLIENT_SECRET` instead: Hyperdrive reaches it with the service token, the box opens no inbound port, and no SSL is needed. Give Hyperdrive the host **name**: by IP address it measured about 44 ms per query, by name about 7 ms ([docs/research/approach-a.md](../docs/research/approach-a.md)). On Workers Free this variant stops at the CPU limit.

After the upload, `deploy.sh` calls `/_cron-wake` once (spike token) to pull the cron object's alarm in to now (or, on a fresh site with no alarm yet, to arm one at now, #1381), then reads `/_cron-build` for up to 10 minutes and warns if that alarm has not run the new build (#1354, #1152); a failed wake does not fail the deploy (#1360).

### AWS and Google Cloud MySQL origins

Use an existing **RDS for MySQL** instance, an **Aurora MySQL** writer endpoint, or a **Google Cloud SQL for MySQL** instance. This setup creates the Hyperdrive config. Create the database and a user that has access to that database only before you deploy. Live WordPress installs on these origins are not measured here.

1. Set `HYPERDRIVE_PROVIDER=aws` or `HYPERDRIVE_PROVIDER=gcp`. Set `MYSQL_HOST` to the RDS instance name, the Aurora cluster writer name, or the Cloud SQL public IPv4 address or DNS name. Set `MYSQL_DATABASE`, `MYSQL_USER` and `MYSQL_PASSWORD` for the site user. `MYSQL_PORT` defaults to 3306.
2. Allow Hyperdrive to reach the public endpoint. Upload the database CA to the same Cloudflare account and set `MYSQL_CA_CERTIFICATE_ID` to the returned ID. Use the RDS CA for AWS and the instance server CA for Cloud SQL. AWS and Cloud SQL DNS origins use `VERIFY_IDENTITY`. For Cloud SQL, use the DNS name on the server certificate. A Cloud SQL IPv4 origin uses `VERIFY_CA` and requires a per-instance CA. Use a DNS origin for an instance with a shared CA. [Cloud SQL server identity verification](https://docs.cloud.google.com/sql/docs/mysql/configure-ssl-instance#server-identity-verification)
3. Set `PLACEMENT` to the database region, for example `aws:us-east-1` or `gcp:us-central1`. Run `VARIANT=a NAME=wp-site deploy/deploy.sh` for a standalone site. For Workers for Platforms, run `KIND=a deploy/wfp/site add wp-site` with the same database inputs.

The database must use a WordPress-compatible server SQL mode. `deploy/wfp/site add` gives a new site with no mode `ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION` ([#4514](https://github.com/skyphusion-labs/pagefeather/issues/4514)). `deploy/deploy.sh` (`VARIANT=a`) does the same ([#4909](https://github.com/skyphusion-labs/pagefeather/issues/4909)). When you set no `HYPERDRIVE_SQL_MODE`, it reads the live Worker before any change. A live Worker keeps the value of its serving version (the version at 100% of the newest deployment), or keeps none. A new site (no Worker and no recorded inputs) gets that default. It refuses when the site has recorded inputs but no Worker, or when it cannot read the Worker, with no single version at 100% too: set `HYPERDRIVE_SQL_MODE` to the value the site had, or to empty for none. A mode that you set is used as it is, and an empty one means none. PlanetScale is the exception: it needs its own mode, so it replaces an empty value with that mode. The versions cache needs the site user to create triggers. When binary logging restricts trigger creation, use the database parameter group or flags to allow it, or set `OBJECT_CACHE_VERSIONS=0` to leave that cache off. [RDS trigger requirements](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/CHAP_Troubleshooting.html)

The provisioning path covers public endpoints with database password authentication and server-side TLS. Existing unlabelled RDS configs keep their previous path until the operator selects `aws` or supplies a CA. The operator manages cloud networking, CA rotation and the database lifecycle. Use the Aurora writer endpoint for failover. [Aurora writer endpoint](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/Aurora.Endpoints.Cluster.html) [Cloud SQL connection guide](https://developers.cloudflare.com/hyperdrive/examples/connect-to-mysql/mysql-database-providers/google-cloud-sql/) [Hyperdrive TLS modes](https://developers.cloudflare.com/hyperdrive/configuration/tls-ssl-certificates-for-hyperdrive/)

### Variant `a`: the measured site (#666)

A plain `VARIANT=a` deploy is the approach-A site that every #296 run measured. Before #666, deploy.sh rendered none of these settings, so the measured site could only be deployed with a hand-made config. `deploy/tests/a-render-test.sh` diffs deploy.sh's render against that bench config (`deploy/tests/a-render/`), so the two cannot drift apart again.

- **Always rendered:**
  - the object cache: `OBJECT_CACHE`, `OBJECT_CACHE_GROUPS` theme_json, `OBJECT_CACHE_TTL` 10;
  - its L2: `OBJECT_CACHE_L2`, with the binding `OC_KV` to the site's own KV namespace, which Terraform makes (`<name>-oc`, output `oc_kv_id`);
  - lazy MEMFS nodes: `LAZY_NODES`, `LAZY_CACHE_MB` 4.

  These come from the same source as the provisioning path, `aVars` in `deploy/provision/wp-site-config.mjs` (through `deploy/provision/a-vars-toml.mjs`). `a-site-config-test.mjs` holds that source to `[env.a-paid-lean]`.

| setting | what it does | needs |
|---|---|---|
| `A_CLIENT` | `lean` (default) deploys `index-a-lean.js`, the hand-rolled MySQL client (#218). `mysql2` deploys `index-a.js`, which deploy.sh deployed before #666. Use `mysql2` for comparison only: on it failed uploads are not cleaned up and `PAGE_CACHE_VERSIONS` stays off (#1117) | |
| `PHP_OVERFLOW` | **off by default** since #1277 (previously on, #1119). `1` opts in: a queued PHP request moves to a Durable Object pool instead of waiting behind a long run in its isolate (#646, `docs/research/approach-a-overflow.md`; about 38 USD per million moved requests). **Why off:** a Durable Object runs where it was first made and its location hint (`wnam`) is a region, so the pool's objects sit far from the database. Measured on cf759hl (#1277): about 3x the cost per query (SJC 2.9x, a fresh `wnam` object in Denver 3.7x), 79% of moved requests paid a cold boot, and a moved request cost about 3.1 s against about 1.1 s waiting in place: a net loss of about 2 s at the median, break-even only at the p95 wait. **Opt in** only where the pool's objects are measured near the database, or where long lock waits are the problem and a pool cost is acceptable. Renders `PHP_OVERFLOW`, `PHP_OVERFLOW_POOL`, the `PHP_RUNTIME` binding and its migration (the cron driver binds `PHP_RUNTIME` itself when the pool is off). `always` is a measurement arm (#714). **An existing site:** a recorded `PHP_OVERFLOW=1` is kept (a redeploy without it is refused as a difference); a site whose record has no `PHP_OVERFLOW` ran the pool by the old default, and a redeploy now turns it off and says so (keep it with `PHP_OVERFLOW=1 REPLACE_INPUTS=1`) | |
| `PHP_OVERFLOW_POOL` | the pool size, 1 to 128 (deploy.sh refuses more, #714). Unset is 32, the measured default (#646) | overflow on (not `PHP_OVERFLOW=0`) |
| `WOO_HPOS_CACHE` | **on by default** (#296 step 3: with `OBJECT_CACHE_VERSIONS`, checkout went from 334 to 258 queries per order, and completion at 250 shoppers rose in 3 of 3 pairs). WooCommerce's HPOS Data Caching (#697; `hpos_datastore_caching`, off by default in WooCommerce 11.4.2): the must-use plugin answers its option "yes". On approach A the cache lives for one request only (group `orders_data`, which the object cache does not persist there). `off` leaves WooCommerce's own setting | |
| `OBJECT_CACHE_SEQLOCK` | **Removed** (skyphusion-labs/pagefeather#2307). It was an experimental trigger-free cache signal; measured at about 5% fewer statements, inside the noise, and correct only with the KV L2 off. Unset it; `0` is accepted; any other value refuses the deploy. The versions cache (`OBJECT_CACHE_VERSIONS`) is the signal on Azure and any provider that has triggers; PlanetScale has none, so options stay per request there | |
| `OBJECT_CACHE_VERSIONS` | **1 by default** (#296 step 3). Options in the cross-isolate cache under an exact version (#668, #686). `0` turns it off. Exact only when Hyperdrive does not cache queries (#650): deploy.sh's Terraform and `deploy/onboard` make the config with caching disabled. The one-click path takes its config from `deploy/onboard`; it refuses a config that caches (#650, fail closed) before it makes anything. Both caches have the same off switch there: `OBJECT_CACHE_VERSIONS=0` and `WOO_HPOS_CACHE=off` (`aCacheInputs`, `deploy/provision`) | |

`deploy.sh` renders the Worker config itself, so a binding that you added by hand (a second Hyperdrive binding, for example) can be lost at the next deploy (#4362). Check for it after each deploy.

### Variant `a` admin settings (#394)

The admin memory fixes built on the b-dosql path, for approach A (b-dosql has the two pack settings on by default, above). All of them are off unless set, so a deploy without them is the deploy of before. The rules are in `deploy/a-settings.sh` and are checked before any step:

| setting | what it does | needs |
|---|---|---|
| `OPCACHE_A=1` | primes OPcache on the D1 build, as `runtime/opcache-a.sh` does (#218): no Docker, no local MySQL. With `WOO_ACTIVE=0`, it primes WordPress and omits WooCommerce from both builds by default. An empty cache fails the deploy. Unset keeps the Docker MariaDB path, and without Docker that path ships no primed OPcache | |
| `OPCACHE_REMOTE=1` | every OPcache file leaves the bundle, as packs under `/_pf/` (#563). The config gets `run_worker_first = ["/_pf/*"]` | `OPCACHE_A=1` (it records the file trace, cut to A's zips by `trace-filter.py`) |
| `SITE_REMOTE=1` | `site.zip` leaves the bundle too (#569) | `OPCACHE_REMOTE=1` |
| `RECYCLE_WASM_MIB` | the runtime recycle line, 64 to 240 MiB (#602). Unset is the engine's own default: 140 on the lean engine, 100 on npm (#771). Variants `a`, `b-dosql` and `b-do` (#1022) | |
| `PHP_MEMORY_REUSE=on` | a recycled runtime hands its WebAssembly memory to the next boot (#598, #705), with `BOOT_GATE=on` optional. Off by default: it failed #724's bars on lean (#598). The rules are `deploy/lib/memory-reuse.sh`, the same as deploy/wfp. Variants `b-dosql` and `b-do` only (#1022); variant `a` refuses it (#724) | `BOOT_GATE=on` needs it |
| `PF_ENGINE_JS`, `PF_ENGINE_WASM` | build with another engine, for example the lean-trim artifact of the `pagefeather-engine` workflow (#592). Every variant | both, or neither |

Before the upload, `deploy/wfp/remote_assets_check.py` refuses a remote build whose config lacks the `ASSETS` binding or `/_pf/` first. It is the same guard that deploy/wfp runs.

### Engine download settings

`LEAN_BASE_URL` in [the engine lock](../runtime/engine.lock) sets the download base for the pinned engine. Set `PF_ENGINE_BASE_URL` to use a mirror. The build adds each asset name to the base URL and checks the file against its pinned SHA-256 hash.

Use a public base URL. Keep logins and signed query strings out of both settings. The URL may appear in deploy records or error logs. For private assets, download each file separately with its signed URL and check both hashes against the engine lock. Then set `PF_ENGINE_JS` and `PF_ENGINE_WASM` to the local files.

### Workers Logs (`OBSERVABILITY`, variants `b-do`, `b-dosql` and `a`)

Off unless set; the values are deploy/wfp's (`deploy/observability.sh`). `0` renders an explicit `enabled = false`; `1` logs events only (our structured lines and uncaught exceptions, no request metadata); `full` adds the invocation logs, each request's outcome, URL, client IP and user agent, so it is for a throwaway only, and enforced: `full` needs `THROWAWAY=1` on the run (an explicit statement that the site is a throwaway; without it the deploy is refused, so an unmarked site fails closed), and it is refused for a site in `deploy/live-sites/` even with `THROWAWAY=1`. With `1` or `full`, right after the upload `deploy/wfp/obs_settings.py redact-or-off` sets `redact_query_string` and reads it back; if it does not read back, the logs are turned off and the deploy fails.

This check applies to Workers observability. An account or zone Logpush job uses its own dataset and fields. If you set up Logpush, review its fields separately before you send request logs to a destination.

Pagefeather does not create Logpush jobs. `deploy/wfp/up.sh` checks the account and any configured Custom Domain or SaaS zone for existing jobs. It reports jobs it finds and says when it cannot list them. Listing requires [Logs Write](https://developers.cloudflare.com/api/logpush/account-jobs/methods/list/). A deploy can use its usual token when it lacks that permission.

**A hand-run deploy resets the redaction (#1410).** Any `wrangler deploy` of a config with logs on (a `--var`, a hotfix, a re-upload) sets `redact_query_string` back to false, because the pinned wrangler has no config key for it. So run Wrangler only through `deploy/wr`: after every successful `deploy` of a TOML config that turns logs on, it runs `obs_settings.py redact-or-off` for that script (`--env`, `--name` and `--dispatch-namespace` are read) and reads it back. If the redaction does not stick, it turns the logs off and exits 3; with logs on and no `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` to check with, it also exits 3. A `--dry-run` skips the step. A copy of `deploy/wr` without `deploy/wfp/obs_settings.py` next to it exits 3 after a real deploy, so the rollback mirror (`rollback_deploy_dir`) carries that file. A deploy outside `deploy/wr` must re-run `python3 -I deploy/wfp/obs_settings.py redact-or-off - <script>` itself.

### Before you start `wrangler tail` on a live site

On a site with PHP in a Durable Object (variants `b-do` and `b-dosql`), a start or a stop of `wrangler tail` can replace the object that runs. The next request can then be a cold start.

- **Look at the stored Workers Logs first**, if the site has them on. `deploy/doctor <site>` [reads them](#check-a-sites-health-deploydoctor-652). They are off by default: a site that was deployed without `OBSERVABILITY=1` has no stored logs to read ([Workers Logs](#workers-logs-observability-variants-b-do-b-dosql-and-a)). To turn them on, you must deploy again, and a deploy can also replace the object.
- **If you must use a tail**, start it well before the time that you want to look at, and leave it on. Stop it when the site is quiet.

Limits of this statement:

- It was measured on 2026-12-30 on an experimental build ([#3793](https://github.com/skyphusion-labs/pagefeather/issues/3793)), not on `main`. The check on `main` is open ([#5175](https://github.com/skyphusion-labs/pagefeather/issues/5175)).
- Cloudflare documents the start, not the stop. [Durable Objects known issues](https://developers.cloudflare.com/durable-objects/platform/known-issues/) says that a software update can replace an object, and that "Enabling `wrangler tail` or Cloudflare dashboard logs requires a software update."
- It was not measured on a Workers for Platforms site.
- It was not measured if a read of stored Workers Logs has an effect on the object.

## Why `LOCATION` matters

`LOCATION` is the location hint for both the D1 primary and the PHP object. The same hint puts them in the same region. Measured on 2026-11-05 (`tests/do/probe`): 14 to 20 ms per D1 statement in the same region, 38 to 60 ms in different regions. A page makes 30 to 70 statements. Pick the region of your readers: `enam` (Eastern North America), `wnam`, `weur`, `eeur`, `apac`, `oc`.

The hint is not a promise. An `enam` object landed in EWR two times in three and in ORD once. The script measures D1 from the object after the install (`/_d1ping`), so you see where it landed.

## Options

| Variable | Default | Meaning |
| --- | --- | --- |
| `NAME` | (required) | Site name: the Worker, the D1 database and the bucket. Lower case letters, digits and hyphens, 1 to 30, not starting or ending with a hyphen; `deploy.sh`, `destroy.sh` and `import.sh` refuse any other value before they do anything (#2235). A first deploy (no resources in the state for `NAME`) also refuses a `NAME` whose Worker is already on the account, so it never replaces another Worker's code: it reads `GET .../workers/scripts/NAME`, goes on only on a clean 404, refuses on 200 and fails closed on any other answer. |
| `LOCATION` | `enam` | Region hint for D1 and the PHP object |
| `PLACEMENT` | required for an external MySQL | Variant `a`: where the Worker runs, next to its database (#1054). `<aws\|gcp\|azure>:<region>` (for example `aws:us-east-1`, the PlanetScale `us-east` region), `host` (Cloudflare probes `MYSQL_HOST`:`MYSQL_PORT`), or `smart`. `MYSQL=vultr` defaults to `aws:us-east-2` (deploy/mysql's box is in ord). Measured on cf759hw: `aws:us-east-2` against an Azure westus2 database ran 2 to 5 times slower than `azure:westus2`; `host` placed in ORD, not next to the database. |
| `MEDIA` | `0` | `1` makes an R2 bucket for uploads. Without it, uploads do not persist. R2 must be turned on for the account first. |
| `DESTROY_MEDIA` | unset | `1` lets this run delete the site's media bucket and every upload in it. Without it, a deploy that would delete an existing media bucket is refused before any change (#1108): an existing site with a bucket and `MEDIA` not `1`, or any plan that deletes an R2 bucket. Pass `MEDIA=1` on every deploy of a site that has media. |
| `REPLACE_INPUTS` | unset | Each deploy records its inputs (the settings in `deploy/lib/recorded-inputs.sh`, never a secret) in the site's Terraform state. The next deploy of that site is refused if its inputs differ, with each difference printed, including a setting given last time and missing now. `1` replaces the record on purpose (#1108). A key in that record that this build does not know stops the deploy and names the key. `1` drops those keys and names each one (#1285). A site deployed before #1108 has no record, and records on its next deploy. |
| `BENCH` | `1` | `0` skips the measurements |
| `N` | `10` | Runs per page in the page benchmark |
| `VARIANT` | `b-do` | `b-do`, `b-dosql`, `a`, `c1` (see above) |
| `SITE_ORIGIN` | `https://<name>.<subdomain>.workers.dev` | The site's own address (`scheme://host[:port]`). WordPress's `WP_HOME` and every link come from it, not from the first request (issue #33). Give it for a custom domain. On workers.dev the deploy stops if Wrangler's address differs. `c1` uses `PUBLIC_HOST` instead. |
| `CUSTOM_DOMAIN` | unset | #1262: puts the site on that hostname as a Workers Custom Domain (`wrangler deploy` creates it, with its DNS record and certificate). The hostname must be in an active zone on the account and not `*.workers.dev`; it is checked before any step. `SITE_ORIGIN` becomes `https://<host>` (an explicit, different `SITE_ORIGIN` is refused). A recorded input. `deploy/destroy.sh` removes the domain before the Worker and reads back that none remains. |
| `WP_CLI_ENDPOINT` | unset | #1258: `on` serves `POST /_pf/wp-cli` and puts `wp-cli.phar` (WP-CLI 2.12.0, 7,142,777 bytes, about 7 MB) in `site.zip`. Unset is a 404, the WP-CLI modules are not loaded, and the bundle does not contain the phar. `on` needs `CUSTOM_DOMAIN`, `ACCESS_AUD`, and `ACCESS_TEAM`. A recorded input. The 7 MB counts against the 64 MiB Worker limit. |
| `ACCESS_AUD` | unset | #1258: the Access application AUD. Use the same application as the wp-admin gate (#1260). A recorded input. Not a secret. **Setting ACCESS_AUD or ACCESS_TEAM also turns on the admin token check on this site (#1700):** the Worker then refuses any `/wp-admin/*` or `/wp-login.php` request that lacks a valid Access token for this audience (403), and any non-canonical spelling of those paths (400). If this Access application does not cover `wp-admin` for the site's hostname, nobody can reach the admin. Set both or neither. The check does not cover `/xmlrpc.php` (its own switch, `XMLRPC`, off unless `on`) or REST requests that WordPress authenticates itself, such as application passwords on `/wp-json/*`: those never pass through `wp-admin`. |
| `ACCESS_TEAM` | unset | #1258: the Cloudflare Access team name, one lower-case label. The Worker fetches `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs` (cached up to an hour; an unknown key id refetches once a minute at most). A recorded input. Not a secret. See ACCESS_AUD for the admin token check this also turns on. |
| `ORIGIN_MOVE` | unset | #1262: a site's origin (an explicit `SITE_ORIGIN`, else `https://<CUSTOM_DOMAIN>`, else the workers.dev default) never changes by `REPLACE_INPUTS=1` alone. WordPress keeps `siteurl` and every absolute URL in its content (uploads, links, menus) at the old origin, and the deploy never rewrites them. `ORIGIN_MOVE=1` with `REPLACE_INPUTS=1` moves it on purpose; then set `siteurl` to the new origin and search-replace the old origin in the database (for example with WP-CLI's `search-replace`). |
| `HTTP_ALLOW_HOSTS` | `.wordpress.org,.woocommerce.com,.gravatar.com` | Hosts `wp_remote_*()` may call. A leading dot is that name and its subdomains. An empty value denies every host. `*` allows every http(s) host. A custom list replaces the default, so keep the WordPress hosts in it. Payment hosts are not included. The site's own host is always refused, so PHP cannot call itself and wait behind itself. |
| `PDF_INVOICE` | unset | `on` (variant `b-dosql` only) turns on PDF order invoices (`php/pdf-invoice.php`, #765): the Browser Rendering binding `BROWSER` and the download-signing secret `INVOICE_TOKEN` (Terraform output `invoice_token`). Metered, so opt-in. `off` or unset binds nothing. Turn it on with a full deploy, not `CODE_ONLY=1`, which skips the secrets. The same switch as deploy/wfp and one-click's `WP_PDF_INVOICE`. |
| `PACK_STORE` | `b-dosql`: on when the plan is Workers Free or cannot be read, off on Workers Paid. Other variants: unset | `on`, `off` or unset; any other value refuses the deploy and names the variable. Keeps one copy of each code pack in the site's Durable Object, so a later boot reads it from storage and spends no subrequest (`runtime/pack-store.mjs`, pagefeather#3176). On `b-dosql`, `deploy.sh` probes the plan once (the probe upload of variant a, deleted and read back 404; none when you set the value) and prints one line saying which default it chose and why. The value you set always wins. It needs a Durable Object: on variant `a` and kind `a` it does nothing and the runtime logs why. `deploy/wfp` renders only a value you set (Workers for Platforms is Paid). Recorded (#558). Evidence: pagefeather#3176 (the store cuts a cold WooCommerce page from 256 fetches to 0) and pagefeather#3196 (on live Free with the store off WooCommerce never activated; with it on no request used more than 7 subrequests). The switch that renders it: pagefeather#3212. **Cost on Paid.** An account whose plan cannot be read gets the store ON, so a Paid account that cannot be read (for example a token without the right scope) gets it too, and on Paid the stored packs are billed as Durable Object storage (up to `PACK_STORE_MAX_MIB`, default 256 MiB; the rows billed are not measured). To avoid it on Paid, set `PACK_STORE=off` on the deploy (the plan is then not probed). **Free to Paid.** A site that moves from Free to Paid and is deployed again with `PACK_STORE` unset gets the store OFF; the packs it already stored stay in the Durable Object storage, unread and still billed, because nothing deletes them when the switch is off. To keep them, set `PACK_STORE=on` (they are read again at once). To drop them there is no command today that drops only the packs: `destroy.sh` removes the Worker and with it the Durable Object, which holds the site's database too, so use it only for a site you mean to remove (pagefeather#3223 asks for a drop path). On Free, the first PHP page after a deploy or an evict can return 500 or 503 (a Durable Object memory reset, pagefeather#1572, pagefeather#3294) whether the store is on or off; later pages pass ([run file](../docs/results/runs/3212-pack-store-memory-free.md)). |
| `DEPLOY_STATE` | `local` | `r2` keeps Terraform state in an R2 bucket (`STATE_BUCKET`, `STATE_ENDPOINT`, and an R2 key in `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`) |

Each `NAME` has its own Terraform workspace, so two sites never share state.

## When a database query does not answer (#1359)

On approach A, each MySQL query has a time limit on both Hyperdrive and direct connections.

Direct connections are experimental: they have not passed their live test, and no deploy command puts one live yet.

| setting | default | what it bounds |
|---|---|---|
| `DB_QUERY_TIMEOUT_MS` | `30000` (unset renders nothing; the engine default stands) | How long one query may take, in milliseconds. Digits only, 1 to 600,000. Rendered when set, on variant `a`, on `deploy/wfp` kind a, and on one-click. A bad value stops the deploy and names this setting. Recorded: a later deploy that leaves it out is refused as a difference. |

When the query reaches the limit, the Worker destroys the connection and reports MySQL error 2013 to WordPress. It never retries the statement or reuses the connection. A lost connection inside a transaction also fails the rest of that request.

**Check the Worker log.** Hyperdrive logs `@event` set to `query-timeout`. A direct connection logs `@event` set to `mysql-direct-failure` with `reason` set to `query_timeout` and `errno` set to `2013`. A direct failure returns HTTP 503 to the visitor.

Each direct failure event includes only the event name, a fixed `reason` from the table below and a numeric `errno` (zero when unavailable). It omits `ms`, credentials and server messages.

| Direct reason | What the bridge observed |
|---|---|
| `config_invalid` | The transport settings are invalid. No login was attempted. |
| `name_not_found` | The socket reported `ENOTFOUND`. Workers did not report it in our measurement (25 December 2026), so a wrong name shows as `tcp_refused`. |
| `tcp_refused` | The connection failed before a greeting or the cause is unknown. A wrong host name and a host that cannot be reached look the same. Check the name first. |
| `greeting_invalid` | The initial handshake was malformed or unsupported. |
| `greeting_refused` | The server sent an error in its first packet. |
| `no_tls_offered` | The server did not advertise TLS. |
| `tls_refused` | The TLS upgrade failed, or the connection ended before the first bytes came through TLS. The certificate can be the cause (name, issuer or end date). A server that closed after TLS with no answer looks the same. |
| `plugin_refused` | The bridge refused the authentication plugin or a plugin switch. |
| `auth_refused` | The verified server answered the login with a complete MySQL error packet. This alone does not prove a bad password. |
| `connect_timeout` | The connection or handshake exceeded its time limit. |
| `query_timeout` | The query exceeded its time limit. |
| `query_failed` | The direct query failed and the bridge could no longer use the connection. |

**Why it exists:** a query that never answers held its PHP run, and with it the isolate's PHP lock. Every later request on that isolate was then refused with a 503, for as long as the isolate lived (cf759hl, #1277: one isolate for 56 minutes).

**When the client hangs up:** this bound may not fire for a run whose client left. On an approach A site, where the Worker gets the client's signal, such a run can hold the lock of its isolate for up to 25 s before it is ended (#1359). If that timer does not fire, the next request ends the run from 30 s. A cached page view is not ended this way. See "When the client disconnects" under [When a PHP object does not answer in time](#when-a-php-object-does-not-answer-in-time-703-708).

Ending a run closes its database connection and sends the database no cancel, so a statement the database is already running is not stopped by the engine (#4412).

**Why 30 s:** in three full WooCommerce suite runs (12,175 requests), no request came near it. The highest average per query in any request was 214 ms. The longest requests (product batches, 46 to 49 s of database time) are thousands of queries of about 14 ms each. Those totals cannot rule out one long query inside a batch, which is why the bound can be raised.

**Setting it:** set `DB_QUERY_TIMEOUT_MS` to the number of milliseconds (digits only, 1 to 600,000). `deploy.sh` (variant `a`), `deploy/wfp` (kind a) and one-click render it as a plain variable. Unset renders nothing, so the engine's 30 s default stands. A value outside that range stops the deploy and names `DB_QUERY_TIMEOUT_MS`. The value is recorded with the site's other inputs. A later deploy that leaves it out is refused as a difference (`REPLACE_INPUTS=1` replaces the record on purpose; on `deploy/wfp`, `DROP_SETTINGS=DB_QUERY_TIMEOUT_MS` drops it).

## When a PHP object does not answer in time (#703, #708)

Every request the front Worker hands to a PHP Durable Object (the b-dosql object, and approach A's overflow pool) has two time bounds. They are recorded settings: give one to `deploy.sh`, `deploy/wfp/site` or the one-click provisioning (`deploy/provision`, `objectTimeInputs`) and it is rendered into the Worker's `[vars]` (`deploy/object-time.sh`), and `deploy/wfp` keeps it on later updates (`site_settings.py`). Unset means the code default.

| setting | default | what it bounds |
|---|---|---|
| `OBJECT_CALL_DEADLINE_S` | `90` | How long the Worker waits for the object to START answering (#703). `off`, or 1 to 600 s. `off` turns it off. Install, import and cron are exempt. |
| `OBJECT_START_BY_S` | the deadline minus 30 s, or minus a third of a deadline under 90 s (`60` for the default `90`) | How long a request may wait in the object's PHP queue before it would start (#708). `off`, or 1 to 600 s. A request not started by then never runs. `off` restores the behavior before #708. An explicit value is at most the deadline minus that run allowance (`60` at `90`); a larger one is refused when the site is deployed, with the cap in the message. With the deadline `off`, any value from 1 to 600 applies. Control paths (`/_*`: `/_evict`, `/_hold`, the exports) and cron never get one. |

What the client sees:

| answer | headers | meaning |
|---|---|---|
| 503 | `x-object-deadline: queued`, `x-write-loss: none`, `x-overloaded: 1`, `Retry-After: 5` | The request waited past its start-by and **never ran**. Nothing was written. It is safe to retry. |
| 500 | `x-object-deadline: no-answer`, `x-write-loss: unknown` | A request that can write (not GET, HEAD or OPTIONS) STARTED, and the object did not answer within the deadline. It **may have saved** (an order, for example). The client should check before retrying. |
| 503 | `x-object-deadline: no-answer`, `Retry-After` | The same for a GET, HEAD or OPTIONS that the gateway sent once only. It usually has nothing to save, but a GET that writes may have saved, even twice (#1009). Check before you try again. |
| 500 | `x-object-deadline: no-answer`, `x-write-loss: unknown` | A GET, HEAD or OPTIONS that the gateway sent a second time and that the object did not answer in time (#5086). Nothing proves what the second send saved. Check before you try again. |

Every answer of the object path that the edge never keeps carries `x-pf-call`: an answer whose `cloudflare-cdn-cache-control` (the Worker's own edge directive) says `no-store`, such as the cart and checkout, and every failure answer above (no edge directive, `cache-control: no-store`), the request's correlation id (a random id, no request data). A cacheable page does not carry it: the edge would give one request's id to every later visitor. It is the same id that the Worker's `overflow`, `overflow-local` and `object-deadline` lines and the object's `php-lock` and `perf` lines carry, so a client-seen answer can be found in the logs. `deploy/doctor` counts the `object-deadline` lines, split by the answer (500 or 503).

**What the start-by can prove (#752, #754).** In a deployed Worker or Durable Object, `Date.now()` moves only at I/O, and a timer turn does NOT move it (measured on #714 and #752). When a request that queued behind another gets its turn with under 30 s left on its (possibly stale) clock, the PHP lock first makes ONE real subrequest, the tick.

- **The tick's target:** the site's own `/_tick`. The front Worker answers it with an empty 204, before any object call. Measured on #754 (round 2): a tick that times out or fails STILL moves the clock to the real time, so every decision is made on the true clock. The FIRST tick after a CPU stretch usually aborts at once, because its 2 s timeout was set on the frozen clock and has already passed in real time.
- **After the tick SETTLES, ok or error,** the lock re-reads the clock and decides by the start-by. A failed subrequest still moves the clock (measured on #754).
  - Late: shed, `why: start-by`.
  - Time left: granted.
  - The client disconnected: shed, `why: disconnect`.
  - Only a clock that did NOT advance across the tick is unknown: shed, `why: tick-failed` (fail safe).
- **Every recheck logs a `php-lock` line with event `recheck`:** late, clockMs, the tick's outcome, and its error text.
- **Every shed answers the retry-safe 503** (`x-object-deadline: queued`, `x-write-loss: none`): nothing ran. One exception (#5086): when the shed answers a second send, and nothing proves that the first send saved nothing, the client gets `500` with `x-write-loss: unknown`.
- **Cost:** one subrequest per contended request with under 30 s left, inside that request's own invocation. Workers Free allows 50 subrequests per invocation. An uncontended request, or one with 30 s or more left, never ticks.

**The escape hatch for a live site:** `OBJECT_START_BY_S=off` on that site's next `deploy/wfp/site` update or `deploy.sh` run restores the behavior before #708: no start-by, with #703's deadline unchanged. `deploy/wfp` records it, so a later update keeps it; `DROP_SETTINGS=OBJECT_START_BY_S` returns to the default. Do not set it in the dashboard: the next deploy writes `[vars]` again and erases it.

**When the client disconnects (#721).** Every site Worker sets the compatibility flag `enable_request_signal` (the specific flag; the compatibility date is unchanged). `pagefeather site update <name> --edge cloudflare-wfp` adds it to a site that does not have it (#4408). With it, a client that drops the connection CAN abort the PHP object's `request.signal`. On #721's plain probe Worker it did so in 206 to 298 ms; without the flag it never fires. On a pagefeather site it often does NOT reach the object: see "What it does not catch" below.

- **What it adds:** when the abort DOES reach the object while a request is still QUEUED in the PHP lock, that request sheds and never runs. That holds on arrival, while it waits, or at its turn. It logs `php-lock` event `shed` with `why: disconnect`, and never a `granted` line. The request behind it keeps its place and still waits for the run ahead.
- **What it does not catch (measured on #755, 2026-11-16):**
  - **A hang-up while the request is queued behind a CPU-bound run,** which on b-dosql is every PHP run. The abort usually never reaches the object, or reaches it only after the lock has granted the request, so the abandoned request RUNS. #755 step 5: 0 of 6 shed; step 7: 1 of 5. The site's Worker saw the hang-up far more often (5 of 5 in step 7), but the Worker does not tell the object (#829, unscheduled).
  - **A guest page through the cached Pages hop:** the Worker sees the hang-up, but the object never does (#823).
  - **A site with logs ON** (`OBSERVABILITY` 1 or full), two measurements with different results:
    - November 2026 (#755), plain Workers on workers.dev: with script-level `[cache] enabled = true` and `redact_query_string = true` the signal did not fire.
    - 24 December 2026, a Workers for Platforms user Worker behind the dispatcher: with both settings on the signal fired for 72 of 72 requests on the default route (the cached `Pages` route does not get it, see below).
    - The cause of the difference is not known, so this limit stays: if the signal does not fire, a waiter whose client left stays in the queue. Redaction is set only with logs on, so a live site with logs off (the default) does not have it.
  - **On deploy/wfp, an older dispatcher:** the dispatcher template sets the flag (#807). A dispatcher uploaded from an earlier template does not have it until it is uploaded again.
- **Approach A sites, where the PHP lock is in the Worker (#1359).** Where the Worker gets the client's signal, a queued request whose client left leaves the queue at once and never runs. The cached page route does not get it:
  - **A cached page view whose client left still runs to its end (#4408).** A guest page view that misses the page cache is answered by the cached `Pages` entrypoint, and that inner call does not get the visitor's signal. Cloudflare passes it on only with the flag `request_signal_passthrough`, which pagefeather does not set, because it applies to every request the Worker forwards. So the request keeps its turn, renders, and releases the lock.
  - Measured on 24 December 2026 on Workers for Platforms with the bench's compatibility date (2026-07-01, with `enable_request_signal`), once with query redaction off and once with it on: the platform did not cancel the inner call in 141 of 141 page views whose client left. 23 of these waited for the lock, and all 23 ran. This is measured behaviour, not a platform promise: we did not find it in the Cloudflare docs, and it can change.
  - **A run whose client left can hold the lock of its isolate for up to 25 s** before it is ended (#1359), where the Worker gets the signal. If that timer does not fire, the next request ends the run from 30 s. A cached page view is not ended this way.
- **The bound is the start-by,** not the shed. A request whose start-by has passed is never run (#708, #754), so an abandoned request costs at most one PHP run that begins before its start-by.
- **What still relies on the start-by:** a caller that waits without disconnecting, such as a client whose timeout is longer than the start-by. The start-by is unchanged, and `OBJECT_START_BY_S=off` turns off only the start-by.
- **Its own off switch:** `OBJECT_DISCONNECT_SHED=off` (`on` or `off`; unset is on), a recorded setting like the two above (`deploy.sh`, `deploy/wfp/site`, the one-click `objectTimeInputs`). With it off, a queued waiter ignores its caller's disconnect and only the start-by applies. The compatibility flag stays on either way, because the 499 answer and the detached container forward below are right with or without the shed.
- **A started run always finishes.** The signal never stops PHP once it runs (the object's handler is not cancelled; measured on the edge). An order that started is saved or not as before. No write path uses the caller's signal: PHP's outbound HTTP has its own timeout, and the checkout container forward detaches it (`signal: null`).
- **A disconnect while the call is in flight:** the Worker answers `499` with `x-write-loss: unknown` for a method that may write (`none` for GET, HEAD and OPTIONS), and logs `m: disconnect`. No client reads that answer. It exists so a disconnect is a counted line, not an exception. A POST that started may have saved, because the object run goes on. A disconnect during a second send logs `x-write-loss: unknown` for every method (#5086).

## Remove a site safely

`NAME=my-site ./deploy/destroy.sh` (with `CLOUDFLARE_API_TOKEN` and `ACCOUNT_ID`) finds the state as `deploy.sh` keeps it (`deploy/tf-backend.sh`): local in the clone that deployed the site, or `DEPLOY_STATE=r2` from any clone. It checks all of this before it deletes anything:

- The workspace `NAME` must exist. It is never made here.
- The state's `name` output must be `NAME`. A backend or workspace that points at another site is refused.
- A deploy that stopped partway leaves a state with no outputs, or only some of them. A `c1` state (the `variant` output is `c1`, or it holds the bucket `NAME-db`) that holds only its buckets, its passwords and its key, with no Worker `NAME` and no `deploy/mysql` state for `NAME`, is removed. Any other such state is refused before any delete, with a list of what it holds: run `deploy.sh` again with the same `NAME`, then `destroy.sh`.
- A `backend_override.tf` that an earlier `DEPLOY_STATE=r2` run left in this clone is refused when `DEPLOY_STATE` is not `r2`. It holds that run's state key, maybe of another site. `deploy.sh` and `import.sh` refuse it too.
- Without `sites/<name>.tfvars` in this clone, the variables come from the state's outputs. Each output is read on its own. If a read fails, or `account_id`, `name`, `variant` or `location` has no value, the script stops and nothing is deleted. A state with no `media_bucket` value is a site with no media bucket.
- The Worker is deleted by its name (`NAME`), so the clone's Wrangler config is not needed.
- For variant `a` with `MYSQL=vultr`, the box's root (`deploy/mysql`) needs its `sites/<name>.tfvars`, or `MYSQL_ZONE_ID` and `MYSQL_HOST` as for `deploy.sh`: its zone is no output. If no box state is found, the script says that a box, if there is one, is NOT removed.
- For `c1`, the teardown apply targets the Litestream key only.
- A site with a media bucket (`MEDIA=1`): a temporary R2 credential for that one bucket is minted first, from the deploy token (`deploy/wfp/r2_temp.py`, #1031). It needs Workers R2 Storage Write, not API Tokens Write. If the mint is refused, the script stops and nothing is deleted. The credential empties the bucket in step 3 and expires after `R2_TEMP_TTL` (3600 s).

Tests: `deploy/tests/destroy-test.sh` (offline, local state, an `npx` stub) and `deploy/tests/site-vars-test.sh` (the variables from the outputs, a stand-in Terraform).

## Which child process gets which secret (#2233)

`deploy.sh` needs `CLOUDFLARE_API_TOKEN`, and for variant a a database password and maybe an Access client secret. The build downloads code (npm packages, WordPress, plugins) and runs Node and PHP on it, so it gets none of them:

- `npm ci`, `prepare.sh`, `build.sh`, the OPcache run and the pack steps run with no `CLOUDFLARE_API_TOKEN` (also `CLOUDFLARE_API_KEY`, `CF_CURL_TOKEN`), no `TF_VAR_mysql_*`, no `MYSQL_PASSWORD`, no `MYSQL_ACCESS_CLIENT_*`, no `VULTR_API_KEY`, no PlanetScale token, and no `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` or `AWS_SESSION_TOKEN` (with `DEPLOY_STATE=r2` that key reads the state, which holds the database password; `deploy/lib/child-env.sh`, `nosecrets`). The OPcache run is `wrangler dev --local`, which needs no account token.
- `TF_VAR_mysql_password` and the two Access client values are never exported by `deploy.sh`. A `terraform` function hands them to the Terraform process and to no other child. The `MYSQL_*` values you gave are made unexported at the start (`child_env_init`); the shell keeps them for the copy. The `terraform` function starts no `env` program, so no value is on an argument list.
- `terraform init` (`tf_init`) gets none of those secret names except the three `AWS_` names, which the R2 state backend needs.
- This is a denylist. Only the names above are removed. Any other secret you exported (`GITHUB_TOKEN`, `NPM_TOKEN`, another `TF_VAR_`) still reaches every child, the build included.
- Wrangler and the Cloudflare API calls (`cf_curl`) get the Cloudflare token; they get no database secret.
- `deploy/onboard/onboard.mjs` spawns each child with an explicit allowlisted environment: `pscale` gets the PlanetScale token and no Cloudflare token; `az` gets no secret of ours; `terraform init` gets no credential; `terraform` (the Vultr box) gets the Cloudflare and Vultr tokens and no database secret. A call with no environment is refused.

Not covered: the `c1` variant's own build (`deploy/variants/c1.sh`), `deploy/wfp`, and Docker's CLI during the variant a OPcache priming still inherit the environment. `deploy/tests/child-env-test.sh` and `deploy/onboard/tests/child-env-test.mjs` hold the guards.

## Terraform state holds secrets

The admin password, the salt and the spike token are in the state. For variant `a`, the MySQL password is in the state too: `deploy/deploy.sh:322` sets `TF_VAR_mysql_password`, and `deploy/terraform/main.tf:76` stores it in `cloudflare_hyperdrive_config.wp`. Keep it private: the local state is in `deploy/terraform/terraform.tfstate.d/` (ignored by git). To read the admin password:

```sh
cd deploy/terraform && terraform workspace select my-site && terraform output -raw admin_password
```

## What is measured

| Measure | How |
| --- | --- |
| D1 per statement, from where PHP runs | `/_d1ping`: 20 reads, three times |
| Pages and admin work end to end | `runtime/e2e.sh` (17 requests: pages, login, editor, a REST write) |
| Uncached page times | `tests/a/bench.py`: home, a post, search, dashboard, editor, posts list; 10 fresh renders each; median, queries and database time per page |

## Onboarding Phase 1: provider choice to a Hyperdrive config

For variant `a`, `deploy/onboard/onboard.mjs` turns a database PROVIDER choice (one of `azure` (a shared Azure MySQL server: one database and one user for each site), `external`, `planetscale` (supported: one Cloudflare bill, but slower), `vultr`; there is no default and the provider is required) into a ready Hyperdrive config (caching disabled) pointing at it, and prints its id, so a site can then be spun up against it. The output is `HYPERDRIVE_ID` and `SQL_MODE` (set only for PlanetScale, which is strict). It does not deploy a Worker. See [onboard/README.md](onboard/README.md).

## Not yet in this directory

- Variant: approach B in a plain Worker on Workers Paid.
- Measurements from a fixed vantage (a Vultr runner), with p95 and p99, concurrency and the cold path.
- Plugins and WooCommerce runs (`tests/plugins/plugins.py`, `runtime/tests/woo.py`) as part of `deploy.sh`.
- The SSH import (`SSH=`, `deploy/import/README.md`) run against a real server, and `a` on MariaDB with a separate target (issue #31). `b-dosql`, `c1`, `a` and `a2` have the import from a dump and a `wp-content` archive, or from a server over SSH.

## Redeploying a live site's code (CODE_ONLY=1)

`CODE_ONLY=1` (fleet-chezmoi#2620) redeploys the code of a b-dosql site that already exists, from any
clone, with no Terraform state: `MEDIA_BUCKET` and `SITE_ORIGIN` replace the one Terraform output and
the origin; the secrets persist; the install and the measurements are skipped. `DRY_RUN=1` with it
builds and renders without uploading a Worker. It skips the plan probe because the probe
writes a temporary Worker. It defaults to `PACK_STORE=on` for Free. Set `PACK_STORE=off`
to preview the Paid default. The live sites it serves are pinned in `deploy/live-sites/`, and
`.github/workflows/deploy-workers.yml` runs it (manual dispatch from main), after checking the live Worker
matches the site file. `deploy/tests/code-only-test.sh` and `deploy/live-sites/tests/check-live-test.py`
hold the refusals.

Before a CODE_ONLY redeploy, compare the rendered config with the live Worker's active version:
`python3 -I deploy/live-bindings-diff.py <name>` (read only; needs `CLOUDFLARE_API_TOKEN` and
`CLOUDFLARE_ACCOUNT_ID`, or `--live-json FILE` offline). It checks binding names and types both ways and the
plain vars, and secrets by name only. Exit 0 match, 1 difference, 2 could not measure (an unknown toml
section is 2, never skipped). A secret that exists live only is listed as "secret kept". Tests:
`deploy/tests/live-bindings-diff-test.py` (#3003).

## Check a site's health: `deploy/doctor` (#652)

`deploy/doctor <site>` reads the site's Workers Logs and tells you what it sees. It only reads. It changes nothing.

```
CLOUDFLARE_API_TOKEN=... ACCOUNT_ID=... deploy/doctor <site> [--hours 24] [--service NAME] [--json]
```

- It finds the site's name in the logs. It tries `<site>`, `site-<site>` (deploy/wfp) and `wp-<site>` (deploy.sh). It picks the name with the most rows. `--service` sets the name.
- Zero rows is never healthy. Doctor says it cannot see the site, and gives the reasons.
- With `OBSERVABILITY=1` the logs hold console lines only. Doctor says that failures cannot be counted. It does not say "0 failures".
- With request logs on, it counts each result (ok, out of memory, out of CPU time, exception, canceled), for the Worker and the Durable Object. It gives CPU and total time p50 and p95, and the slowest paths.
- Cloudflare computes every count and percentile over the whole window, in a few calls. Doctor reads single requests only for a few examples of failures, and it calls them examples.
- It reads Pagefeather's own lines by their field `m`, never by message text.
- It counts Pagefeather's own log lines and names the header each one matches (`x-isolate-reset`, `x-write-loss`, `x-overloaded`, `x-php-lock`, `x-boot`). A start-by shed (#708) is a `php-lock` line with event `shed`, the same as a `PHP_QUEUE_SHED_MS` shed. Its answer also says `x-object-deadline: queued`.
- It says "memory resets happened" or not. It never counts the runtime's reset line, because that line is not one per failed request.
- It never prints a query string, SQL text, a client IP or a token. It warns when the site's logs do not hide query strings.
- Exit status: 0 no failures found, 1 problems found, 3 cannot see the site, cannot count failures, or a read failed, 2 a usage error.

### The post-install check: `deploy/doctor --check <origin>` (#1723)

A new or updated site is judged as the operator and as a visitor before it is called done. Three checks, each fail closed (a missing header, a non-200, a timeout or a body that does not parse is red):

1. The operator GETs `/`, the shop (when WooCommerce is on) and one product page. `x-d1-failures` must be `0`. The paths follow the permalink mode the Store API shows for a product (#1799). Path form (pretty permalinks): `/shop/` and the product path. Query form (plain permalinks): `/?post_type=product` and `/?product=<slug>`. The only query form requested is exactly `/?product=<slug>`, a slug of `a-z`, `0-9` and `-` (200 characters at most); any other query is skipped with a warning, so the token never goes to a path a reply made up. A red check prints the error number and the first 120 characters of `x-d1-first-failure`. That text can hold site data: it is not for `docs/results.md` or an issue, and it is left out when `CI` is set.
2. A guest GETs each page twice. The second answer must be `cf-cache-status: HIT`. A `BYPASS` names the page as not edge-cached; read check 1 for the cause (a failed statement is never cached, #766).
3. Approach A: `/_ocversions`. With `OBJECT_CACHE_VERSIONS` on, a missing table is red, unless the Worker answers `x-oc-versions: no-table` (the #1720 fail-safe), which is a warning when you run the check by hand. The check that `deploy/wfp/site` (`site add` and `site update`) runs sets `VERSIONS_REQUIRED=1`: that door installs the table itself, so there it is red, with the fix named (`OBJECT_CACHE_VERSIONS=0` for a provider that cannot make triggers, or `POST /_ocversions?op=install`). A table with a missing or old trigger, or with no version row, is red always. The flag is your `OBJECT_CACHE_VERSIONS` (`0` or `1`) when you set it. When you do not, the check reads the site's own setting from the `objectCacheVersions` field of the `/_ocversions` answer (a PlanetScale site has it off). There is no default. When the setting cannot be read, the check prints `could not check` and fails; it never passes.

```
SPIKE_TOKEN=<the site operator token> [CHECK_KIND=a|b-dosql] [WOO_ACTIVE=0|1] [OBJECT_CACHE_VERSIONS=0|1] [VERSIONS_REQUIRED=0|1] deploy/doctor --check https://site.example
```

The token is one environment variable of that one process. It is never an argument (curl gets it by `-K` on stdin), no request that carries it follows a redirect, and the origin is the one you name, never one read from a reply. Hardening: the check ignores the caller's curl config (every curl call starts with `-q`); an `http://` origin is refused unless the host is `localhost` or `127.0.0.1`; a product path is requested only if it is plain (it starts with `/`; has no empty segment (`//`), no `.` or `..` segment, no `%`, no backslash and no control character; and its first segment does not start with `_`), otherwise it is skipped with a warning; reply values are printed as printable ASCII only. Exit 0: passed. 1: a check failed. 2: usage.

Where it runs: the end of `deploy/wfp/site add` and `site update` (a red check fails the command, the site stays as it is; `POST_CHECK=0` skips it and says so), and `deploy/provision/cli.mjs add --kind a` (`deploy/provision/site-check.mjs`, the same checks in node; the report goes to stderr; `POST_CHECK=0` skips it). The one-click manager (a Worker) does not run it: a Worker cannot judge its own edge cache from inside the request, so it needs a screen of its own (pagefeather#1734). Tests: `deploy/doctor-lib/tests/site-check-test.sh`, `site-check-mutations.sh`, `deploy/provision/tests/site-check-test.mjs`, and `deploy/wfp/tests/post-check-test.sh` (the real `post_check` body of `deploy/wfp/site`, run under `/bin/bash` and every other bash version on PATH; run it on macOS too, because CI has bash 5 only and the bash 3.2 parse error is seen only there).

A new Worker does not answer evenly in its first seconds: a part of the edge can still answer `404` or `500` after another part answered `200` (pagefeather#4501, seen on 2026-12-24). After the first `200`, the node check asks such an answer again when it carries no mark of the site. A mark is an `x-d1-*`, `x-pf-*`, `x-php-*` or `x-entrypoint` header, or the WordPress REST `Link` header; a `404` with the WordPress `rest_no_route` JSON (what a site without WooCommerce answers to the shop request) and a `500` with a body are also the site's own answer. The answers of one run share one limit of `waitMs` of pauses (90 s in the CLI, `POST_CHECK_WAIT_S`; 30 s in the Workers), and the output says which request was asked again and how often. The admin login of `worker add` and `site add` waits in the same way, with its own limit. After the first `200`, an answer with a mark is judged at once. The limit counts the pauses only, so slow answers make the run longer. When the limit ends, the check fails and names the last status. With `waitMs` 0, nothing is asked again. `deploy/doctor --check` does not ask again.

A new site can answer `404` with `x-wfp-error: no-site` while its site map entry is still reaching the edge (KV reads can lag a write by about 60 s). The node check (`deploy/provision/site-check.mjs`; the CLI `add`, the provisioning Worker and the one-click manager) waits on that one answer, and only that one, up to `noSiteWaitMs`: 75 s in the Workers (60 s plus margin; about 25 more subrequests at 3 s each, inside the paid plan's 10,000) and at least 75 s in the CLI (`POST_CHECK_WAIT_S`, default 90). Each retry is logged with the elapsed time, the status and the reason. If it is still `no-site` at the bound, the result is not a pass and not FAILED: the site was not judged. The CLI prints `site check: NOT REACHABLE YET (site map still propagating); re-run the check` and exits **3** (0 passed, 1 FAILED, 3 not reachable yet; the doctor also uses 3 for "cannot see the site"); the Worker replies `check: { passed: false, pending: true, items: [PENDING] }` and the Add Site screen says "not reachable yet". Any other answer (another status, a 404 without `no-site`, a header failure) is FAILED as before, and waits no longer than `waitMs` (pagefeather#1784). This is also true for a `404` or `500` with a mark before the first `200`. A Worker that fetches a workers.dev address in its own account gets the platform's `404` with the body `error code: 1042` and no `x-wfp-error`, for ever (`runtime/self-fetch.mjs`; measured 2026-12-08 09:07Z: a live site that was 200 from outside, and a hello Worker, both 1042 from inside a Worker; example.com 200). That is not propagation, so the check does not wait on it. It stops at once on that signature (never on a hostname), sends no operator request, and the result is not a pass and not FAILED: the Worker replies `check: { passed: false, notChecked: true, items: [NOTCHECKED] }`, the Add Site screen says "not checked", and the CLI runs from outside and keeps the real check: there a 1042 body can only be forged, so it is an ordinary 404 (FAILED); the stop is on only for the Worker callers (`postInstallCheck`). `POST_CHECK_WAIT_S` must be whole seconds; anything else is refused before the site is made, and `checkSite` throws on a `waitMs`, `noSiteWaitMs` or `retryMs` that is not a finite number of ms, 0 or more. Run `deploy/doctor --check` on the site from outside. The shell twin `deploy/doctor --check` is unchanged: re-run it a minute later.

The facts are in `deploy/doctor-lib/facts.py`. The wording is a first draft in `deploy/doctor-lib/words.py`; new wording goes there only. Test: `python3 -I deploy/doctor-lib/tests/doctor-test.py`.
