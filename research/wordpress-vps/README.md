# Tuned stock WordPress VPS pair (#5356, #5358)

This experiment provisions a stock WordPress site on each of two disposable
VPSes, one using Docker Compose on Linux and one using a FreeBSD jail. The
stacks are configured as repeatable performance baselines. The workload
command can also target a Pagefeather URL. It does not deploy Pagefeather or
claim a performance difference.

Both sites use WordPress 7.2 and WP-CLI 2.12.0, with the byte checks pinned in
`runtime/build.sh` and `runtime/wp-cli-2.12.0.sha512`. Both use nginx, PHP-FPM
8.3 and MariaDB 11.4. The Linux arm runs three Docker Compose services. The
FreeBSD arm runs all three services in one jail. The installed package and image
patch versions can differ; each bootstrap writes them to
`/var/db/pf-stock-wp/versions` on FreeBSD or `/var/lib/pf-stock-wp/versions` on
Linux. The Linux images use fixed `linux/amd64` manifest digests, resolved from
Docker Hub on 2027-01-02. The files also record effective PHP memory and
OPcache settings and the `php -m` module list. Compare the lists and name any
difference in the run report. This is a site setup trial, not a controlled
benchmark.

## Performance profile

Both arms set PHP memory to 256 MiB, OPcache memory to 256 MiB, 20,000
accelerated files, and a dynamic PHP-FPM pool of at most eight children. Both
set the MariaDB InnoDB buffer pool to 1 GiB, its log file to 256 MiB, and
the connection limit to 100. The FreeBSD jail includes `php83-opcache`;
the Linux image builds that extension plus GD and ZIP to match the FreeBSD
extension set. Both nginx configurations use
automatic worker count, 2,048 connections per worker, sendfile, TCP push,
30-second keepalive, and no gzip. This profile targets the default two CPU,
4 GiB VPS plan. It is a declared starting profile, not a claim of peak speed.

OPcache timestamp validation is off to make repeated reads stable. After a
WordPress code change, restart PHP-FPM before measuring again. Keep the same
WordPress version, content, plugin set, client, request mix, warmup, and
concurrency across targets. Record the image and package patch versions from
the live hosts. CPU scheduling, jail and Docker overhead, and package builds
can still differ between the arms.

Bootstrap sets the same post-name permalink structure on both sites. It checks
the live MariaDB buffer pool, log file size, and connection limit against this
profile. The REST workload accepts only a JSON list, not a 200 HTML fallback.

## Before a paid run

The default pair is two `vc2-2c-4gb` VPSes in `lax`. On 2027-01-02 Vultr's
public catalog listed that plan at $20 per VPS-month, so two running for one
hour would cost about $0.055 before transfer and taxes. Confirm the current
plan, region availability, and OS IDs before applying. The defaults were
Ubuntu 24.04 x64 (`2284`) and FreeBSD 14 x64 (`2212`) in the public `/v2/os`
catalog on that date. Use a unique `run_name` for each pair.

The Vultr credential is read from `VULTR_API_KEY` in the operator environment.
No application secret is sent in user data or the FreeBSD startup script.
Each VPS generates its own database and WordPress admin passwords on first
boot. The admin password is kept at `/root/pf-stock-wp-admin.env` on that VPS.
Terraform state can contain the provider's generated VPS root passwords. Keep
the state in a private, encrypted location and never commit or upload it.

The shared Vultr firewall group has a sentinel rule for a documentation IP
and port. An empty group allows all traffic, so the instance resources depend
on this rule. IPv6 is disabled. The firewall admits no inbound SSH or HTTP
connection from the network, although `sshd` may listen on each VPS. Each site
listens only at `http://127.0.0.1:8080/` on its own VPS.
Use the provider console to inspect the first boot result. A later access
change must add a Cloudflare Tunnel and Access before remote use.

## Provision and inspect

From this directory, with an authorized paid test window:

```sh
terraform init
terraform fmt -check
terraform validate
python3 -I workload-test.py
terraform plan -var='run_name=pfstock-example' -out=pair.tfplan
terraform apply pair.tfplan
terraform output
```

Do not treat `terraform apply` as a site readiness check. Vultr can report a
running VM before its boot script finishes. In each VPS console, read the
bootstrap status, then verify the page:

Linux:

```sh
cat /var/lib/pf-stock-wp/status
cat /var/lib/pf-stock-wp/versions
cat /var/lib/pf-stock-wp/workload-smoke.json
curl -q -fsSL http://127.0.0.1:8080/ | grep 'WordPress baseline'
curl -q -fsSL http://127.0.0.1:8080/wp-login.php >/dev/null
```

FreeBSD:

```sh
cat /var/db/pf-stock-wp/status
cat /var/db/pf-stock-wp/versions
cat /var/db/pf-stock-wp/listeners
cat /var/db/pf-stock-wp/workload-smoke.json
fetch -o /dev/null http://127.0.0.1:8080/
fetch -o /dev/null http://127.0.0.1:8080/wp-admin/
```

`status` must say `ready`. On a failure, the log is
`/var/log/pf-stock-wp-bootstrap.log`. A failed first boot is not a successful
site provision. Save the status, versions and the relevant log lines as run
evidence before teardown. The scripts do not print passwords to the log.

## Workload

Terraform embeds `workload.py` into both boot scripts. The ready marker requires
a small smoke run against `/` and `/wp-json/wp/v2/posts`. The script uses only
Python's standard library. On Linux, run it as `python3
/opt/pf-stock-wp/workload.py`. On FreeBSD, run it in the jail as `jexec
pfstock /usr/local/bin/python3.11 /usr/local/bin/pf-workload.py`.

For a comparison, run the same script from one separate load client that can
reach each target. For example, use these commands with addresses reachable
from that client:

```sh
python3 research/wordpress-vps/workload.py --target stock-linux \
  --base-url http://LINUX_HOST:8080 --requests 1000 --concurrency 8 >linux.json
python3 research/wordpress-vps/workload.py --target stock-freebsd \
  --base-url http://FREEBSD_HOST:8080 --requests 1000 --concurrency 8 >freebsd.json
python3 research/wordpress-vps/workload.py --target pagefeather \
  --base-url https://PAGEFEATHER_HOST --requests 1000 --concurrency 8 >pagefeather.json
```

The current Terraform firewall and loopback listeners do not provide that
client access. Terraform embeds `boot-smoke.py` for local smoke runs now; the
full `workload.py` belongs on the separate load client. This keeps the tested
boot payload at its prior size. Vultr's published Terraform and API references
describe base64 encoding for startup scripts and user data but do not state a
maximum payload size; check the provider limit before changing the embedded
script. A
separate private load-client path is required for a controlled cross-host
comparison. Match content, active plugins, cache state, TLS path, client
distance, warmup and request rate before comparing numbers. Docker, FreeBSD
jails and an edge runtime still have different network and scheduler overhead;
record those differences with each run. The JSON records per-path status
counts, response bytes, elapsed time, attempt rate and latency. A non-200
response or a non-JSON REST answer makes the command fail. The two paths
are anonymous reads only. They do not establish checkout, admin, cache-cold,
or write performance. Save client CPU load and target resource use with each
comparison result.

## First comparison client

The plan in [comparison-plan.md](comparison-plan.md) starts with anonymous
HTML warm, anonymous HTML bypass and REST reads. `workload.py` has a timed
mode for these three cells. It sends `?pfbench=<run-id>` for warm HTML and
`?nocache=<run-id>` for bypass HTML. Use a new run ID for each cell, and verify
the Pagefeather cache state with guest response headers before measuring.
The REST path has no page copy. This client does not implement signed-in,
admin, write or cold-load cells.

For each target, first obtain the expected SHA-256 of that target's exact
response bytes from the verified fixture. The fixture comparison normalizes
host-specific URLs, but the client hash checks the raw response it receives.
Use the same profile, duration, concurrency and arrival rate on every target.
These examples name an unreachable test hostname:

```sh
python3 research/wordpress-vps/workload.py --target stock-linux \
  --base-url https://stock.example.invalid --profile html-warm \
  --run-id trial-001 --expect-body-sha256 "$EXPECTED_SHA256" \
  --duration 120 --warmup-seconds 60 --concurrency 8 \
  --access-client-id-file "$ACCESS_ID_FILE" \
  --access-client-secret-file "$ACCESS_SECRET_FILE" >warm.json

python3 research/wordpress-vps/workload.py --target stock-linux \
  --base-url https://stock.example.invalid --profile html-bypass \
  --run-id trial-002 --expect-body-sha256 "$EXPECTED_SHA256" \
  --duration 120 --warmup-seconds 60 --concurrency 8 \
  --arrival-rate 5 --access-client-id-file "$ACCESS_ID_FILE" \
  --access-client-secret-file "$ACCESS_SECRET_FILE" >bypass-rate.json
```

Use `--profile rest` for `/wp-json/wp/v2/posts`; it needs no run ID. Use
`--target pagefeather` without Access files for the edge target. Credential
files must be owned by the current user, have no group or other permissions,
and contain one nonempty token each. The JSON never includes the target URL or
Access token values. Keep the target URL and credentials in the private run
record.

Without `--arrival-rate`, timed mode is a closed loop: each client worker
starts its next request after the prior answer. `--arrival-rate` instead
schedules requests at a fixed rate and records requests dropped when its
bounded client queue fills. Its reported latency starts at the scheduled
arrival, so it includes time waiting for a client worker. Request-start
latency is also retained. Warmup and measurement share worker connections;
the result counts new connections. Both modes record successful and
all-attempt latency, guest cache-status counts, missing and distinct render
stamps, body hashes and failure counts. For Pagefeather, warm HTML must show
either guest HIT on every request or one stable render stamp; bypass HTML must
show no HIT and more than one render stamp. A failed warmup reports its
status, error and dropped counts. A measured cell stops after 50 consecutive
failed requests and writes the reason. p99 is null until that latency
distribution has at least 1,000 samples. Any failed or dropped request, or a
failed Pagefeather cache check, makes the command exit 1 after writing JSON.
The timed JSON is schema 2; the small boot smoke keeps schema 1.

## Teardown

From the same directory and state, run
`terraform destroy -var='run_name=pfstock-example'`.
Read back that the two instance IDs, startup script and firewall group are
absent in Vultr. Destroying a VPS deletes its WordPress database and passwords.
Never run destroy against another run's state. Keep the state only for a live
pair; remove its exact local state files after confirming the remote resources
are gone.

## Limits

This pair has no external URL. Its home and login page can be checked locally
through the provider console, but the initial scripts do not set up a remote
access path or a load client. The FreeBSD jail uses `ip4 = inherit` so it can
download packages without a NAT setup. It shares the host's network addresses;
nginx, PHP-FPM and MariaDB bind to loopback only. The FreeBSD base userland is
downloaded for the host's 14.x release and checked against that release's
manifest. That manifest comes from the same HTTPS server as the base archive.

PR #5357 records a paid run of the initial scripts. Linux reached ready on its
first boot. The FreeBSD script reached ready in a clean jail on the same VPS
after three fixes. The fresh replacement pair at PR #5377 head `ddec11b6`
reached unattended `ready` on both hosts, passed the two-path local smoke,
and was destroyed with API readback. The [#5358 run record](https://github.com/skyphusion-labs/pagefeather/issues/5358)
has the exact results and limits. The FreeBSD boot script now installs PHP
`zlib`; that addition still needs a fresh live boot before a controlled comparison. The
[comparison plan](comparison-plan.md) sets the next gates.
