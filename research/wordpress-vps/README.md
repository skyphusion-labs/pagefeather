# Stock WordPress VPS pair (#5356)

This experiment asks whether we can provision a stock WordPress site on each
of two disposable VPSes, one using Docker on Linux and one using a FreeBSD jail.
It does not measure or claim a performance difference. Pagefeather is not
installed on either site.

Both sites use WordPress 7.2 and WP-CLI 2.12.0, with the byte checks pinned in
`runtime/build.sh` and `runtime/wp-cli-2.12.0.sha512`. Both use nginx, PHP-FPM
8.3 and MariaDB 11.4. The Linux arm runs three Docker Compose services. The
FreeBSD arm runs all three services in one jail. The installed package and image
patch versions can differ; each bootstrap writes them to
`/var/db/pf-stock-wp/versions` on FreeBSD or `/var/lib/pf-stock-wp/versions` on
Linux. The Linux images use fixed `linux/amd64` manifest digests, resolved from
Docker Hub on 2027-01-02. This is a site setup trial, not a controlled benchmark.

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
curl -q -fsSL http://127.0.0.1:8080/ | grep 'WordPress baseline'
curl -q -fsSL http://127.0.0.1:8080/wp-login.php >/dev/null
```

FreeBSD:

```sh
cat /var/db/pf-stock-wp/status
cat /var/db/pf-stock-wp/versions
cat /var/db/pf-stock-wp/listeners
fetch -o /dev/null http://127.0.0.1:8080/
fetch -o /dev/null http://127.0.0.1:8080/wp-admin/
```

`status` must say `ready`. On a failure, the log is
`/var/log/pf-stock-wp-bootstrap.log`. A failed first boot is not a successful
site provision. Save the status, versions and the relevant log lines as run
evidence before teardown. The scripts do not print passwords to the log.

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
after three fixes. A fresh Terraform instance with the final FreeBSD script
has not been tested. Record each later run, its result, and teardown separately.
