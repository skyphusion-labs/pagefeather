# Azure MySQL server (Terraform)

This directory makes ONE Azure Database for MySQL flexible server for ONE environment (`test` or `prod`; a sprint server is the third, apart case: see "A second, separate server"). It is the shared MySQL host for approach A and `kind a` sites (sprint az1212, epic #2300, issue #2303). Never make this server in the portal.

**Apply is not part of the PR.** Each environment is applied under its own CR issue (a ledger of names, the teardown command and the read-back). The lead applies.

## What it makes

| Resource | Name | Notes |
| --- | --- | --- |
| Resource group | `rg-pf-mysql-<env>`, or `resource_group_name` | In `eastus`, next to the Worker placement `aws:us-east-1`. |
| MySQL flexible server | `pf-mysql-<env><name_suffix>`, or `server_name` | MySQL 8.0.21. The name is a public DNS label: it must be unique in Azure. Set `name_suffix` if it is taken. |
| Admin password | none made here | You make it and pass it as `TF_VAR_admin_password` (see "Admin password"). It is a write-only argument: it is not in the state or the plan. |
| Server parameters | see below | One `azurerm_mysql_flexible_server_configuration` each. |
| Firewall rules | one for each Cloudflare IPv4 range (15 on 2026-12-12) | From the `cloudflare_ip_ranges` data source. See "Network access". |
| Delete lock (`prod` only) | `pf-mysql-no-delete` | A `CanNotDelete` lock on the server. |

### Server parameters

| Parameter | Value | Why |
| --- | --- | --- |
| `require_secure_transport` | `ON` | Every client must use TLS. This is the Azure default; it is set here so a change shows in a plan. |
| `tls_version` | `TLSv1.2,TLSv1.3` | No TLS 1.0 or 1.1. |
| `log_bin_trust_function_creators` | `ON` | The versions cache makes triggers. Azure gives the admin no SUPER privilege. With the binary log on, MySQL refuses `CREATE TRIGGER` for a user without SUPER unless this is ON (MySQL manual, "Stored Program Binary Logging"). Azure lists it as a parameter you can set. |
| `sql_mode` | `ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION` | The WordPress value (`WP_SQL_MODE` in `deploy/provision/provider-caps.mjs`). It drops the strict modes so WordPress zero dates work. It is server-wide: every database on this server gets it. Terraform is the only place that sets it; `deploy/onboard/onboard.mjs azure` and `site_db.py` write no server parameter (#2306). |

### Network access (child B, #2304)

The server has a public endpoint, with TLS required, a generated admin password and a firewall. A managed database has no shell and no OS for us to patch, so the estate rule for boxes (a tunnel behind Access) does not apply. Port 3306 is the product interface, as it is for PlanetScale.

- **Default firewall:** only Cloudflare's published IPv4 ranges, read from the `cloudflare_ip_ranges` data source on each plan (never a hand list). Hyperdrive connects from those ranges. This is noise control, not authentication: every Cloudflare customer sends from the same ranges, so a stolen password works from a free Cloudflare account. It stops internet scanners, a connection flood, and a stolen password used from a host outside Cloudflare.
- **Bunny sites:** Use the published feed workflow below. Existing plans can still set `bunny_ipv4_addresses` to individual addresses from the feed.
- Set `additional_firewall_ipv4` to keep individual addresses assigned to your own stable egress. The module creates one rule per address with matching start and end values. Supply the complete list of extra addresses you want to keep.
- **Direct Worker connections (#3748).** Keep the standard Cloudflare rules and add the published Worker TCP ranges as described below. The direct plan rejects `firewall_open_all`.
- **Never** the Azure rule `0.0.0.0` to `0.0.0.0` ("allow Azure services"): Microsoft states it admits other customers' subscriptions.
- **Rule limit:** Azure allows at most **500** IP firewall rules per flexible server, and rules are IPv4 only (Microsoft Learn, "Public Network Access Overview", read 2026-12-12). The limit counts the combined plan, including temporary operator addresses. A plan fails above `firewall_rule_limit` (default 480), so 20 rules stay free for the temporary operator and box rules. If Cloudflare ever publishes more than 480 ranges, the plan fails: that is the signal to decide, not to raise the limit blind.
- Rule changes can take up to 5 minutes to take effect (same page).

### Connections of a direct site

Direct MySQL has no pool. Each connection below is a TCP connect, a TLS
handshake and a login on your server.

| What connects | Where | Logins | Open at the same time |
|---|---|---|---|
| A PHP run that reads or writes the database | Worker | 1 | 1 |
| The upload sweep at the start of a media upload, at most about once in 10 minutes | Worker | 1 for each old upload marker, up to 200, one after the other | 1 |
| A PHP run in the cron object, such as a cron leg | cron object | 1 | 1 |
| The upload sweep of the cron tick | cron object | 1 for each old upload marker, up to 200, one after the other | 1 |
| The idle check of the cron tick | cron object | 2 | 1 |
| The idle check before a cron leg | cron object | 2 | 1 |
| A PHP run in an overflow pool object, only with `PHP_OVERFLOW=1` or `always` | pool object | 1 | 1 for each pool object |

So a site has at most 6 connections at the same time from one Worker isolate
and its cron object together: 2 for each Worker isolate, and 4 once for the site
when the cron object is on. 6 is an upper limit from the code. The alarm makes
its idle check before its cron leg, and no call from the Worker runs PHP in the
cron object, so in normal serving it is at most 5.

The overflow pool is off by default. With it on, add 1 for each pool object, up
to `PHP_OVERFLOW_POOL` (default 32). This number is from the code. The pool has
not been run on a direct site.

One upload sweep runs at a time in an isolate, and one idle check of the tick
at a time. A sweep reads no more markers after 10 minutes; the next sweep takes
the rest. A sweep that never ends gives up its place after 21 minutes.

Not counted: a run that the site ended and that is still closing, and a connect
that passed its time limit and lands later (it is closed where it lands). The
number is from the code; a live direct site has not been measured.

Isolates cannot count each other, so only the database limits a whole site. Set
`MAX_USER_CONNECTIONS` for the site user. At that limit (MySQL errors 1040,
1203 and 1226) the Worker does not try again, and a page request gets a fixed
503 answer.

**The check before the stage command prints a configuration.**
`deploy.sh --stage-mysql-direct` first reads the limits of the server
(`site_db.py limits`, which changes nothing). It signs in as the server admin,
with verified TLS, because it reads every account in `mysql.user`. Set
`AZ_MYSQL_HOST` (the same name as `MYSQL_DIRECT_HOST`), `AZ_MYSQL_ADMIN_USER`
and `AZ_MYSQL_ADMIN_PASSWORD`, as for `site_db.py`. Only that one child process
gets them, and they are not stored or printed. The site user gets no new right.
It needs `python3` and the `mysql` client.

It prints no configuration when one of these is true:

- The limits cannot be read, or the account list is not read whole.
- The site user, or another unlocked account, has no connection limit. The
  admin login and the three accounts that MySQL itself makes are not counted.
  The accounts that Azure makes are not measured yet (#4317), so one with no
  limit is refused by name.
- The site user limit is below what the site needs with one isolate.
- All user limits plus 10 for the admin are above `max_connections`.

The check assumes one Worker isolate, which is the least that a site needs and
not a forecast. Only the database limits the real number. The check is made at
this time only: the upload by hand is not checked again, and `worker update` and
`worker rollback` keep a direct site without this check.
When a release raises the connections that the code can open, its release notes tell
the operator of a direct site to run the stage check of the new release before
`worker update`.

**What a direct site does not have.** It has no page versions:
`PAGE_CACHE_VERSIONS` is off, and the render refuses any other value. Page
versions make a new page visible at the next request after a change. Without
them a cached guest page can show old stock or an old price until a purge or
the end of its cache time. This is also the default on a site with Hyperdrive.

### Plan the Cloudflare Worker TCP allowlist

Direct MySQL on Azure is experimental. Test results apply only to the builds
and connection paths named in the run record. Other Cloudflare customers can use
the same egress addresses. The generator widens each feed entry narrower
than a /24 to its entire /24. This admits addresses absent from the feed,
including some in blocks announced by other networks. Require verified TLS
and a unique site password to control database access.

In the site's saved variable file set `firewall_cloudflare_direct = true`,
keep `firewall_cloudflare = true` and leave `firewall_open_all = false`.
Set `firewall_direct_join`: `true` for a new server. For a server that already
has one rule for each direct range, follow [Join the direct rules](#join-the-direct-rules-4717).
The plan fails until you choose.
Use absolute paths for `site_tfvars` and the private `scratch` directory.
From the repository root, with the intended server's backend initialized,
refresh the feed before every plan. The site CLI does not write firewall rules.

```sh
python3 -I deploy/lib/edge_egress.py cloudflare-direct --format azure-mysql-tfvars --output "$scratch/cloudflare-direct.tfvars.json" &&
  terraform -chdir=deploy/azure-mysql plan -var-file="$site_tfvars" -var-file="$scratch/cloudflare-direct.tfvars.json"
```

The generator uses [Cloudflare's local ranges](https://api.cloudflare.com/local-ip-ranges.csv)
in addition to the [standard Cloudflare ranges](https://www.cloudflare.com/ips/).
It covers the additional IPv4 addresses with /24 blocks and combines adjacent
blocks when a CIDR covers exactly that set. The module requires a nonempty
feed with prefixes from /17 to /24 and at most 262,144 additional addresses.
Supply both variable files for each plan, apply and destroy. Keep the generated
file until you verify teardown. A saved plan already contains both inputs.

With `firewall_direct_join = true`, direct ranges that touch or overlap become
one Azure rule. The rules admit exactly the same addresses: two ranges with one
address or more between them always stay two rules. A range that stands alone
is named by its CIDR. A joined rule is named by its first and last address, so
a rule name never changes what the rule admits. A feed change adds and removes
only the rules of the runs that changed. Azure adds about one rule each minute
([#4717](https://github.com/skyphusion-labs/pagefeather/issues/4717)). On the
feed of 26 December 2026, 183 direct ranges became 123 rules. The published
Cloudflare ranges are not joined.

An apply adds the new rules before it removes the old ones, so an address that
stays in the feed is not refused. Limits:

- This order needs one earlier apply of this module version with the same rules.
  Read "Join the direct rules" for a server that has none.
- The old and the new rules are both present for a short time. Azure allows 500,
  and `firewall_rule_limit` counts only the new list. An add above 500 fails and
  the old rules stay.
- Terraform applies the same order to the server and the resource group. A
  change that must replace one of them under the same name now fails, because
  that name is in use. Nothing is destroyed. To do such a change on purpose,
  destroy first (see "Destroy").
- Do not use `-target` for a rule change.

A running site gets no notice of a feed change. It may lose connectivity until
you apply the change. Review additions and removals before you apply. If a
staged connection is refused, refresh the feed and review the new plan before
trying again. Never build a rule from a single observed Worker address.

The #3748 trial uses `pfs4direct1223.tfvars` with its own state key
`azure-mysql/pfs4direct1223.tfstate`. It is in `eastus2` (#4317), so its rows
do not compare directly with older `eastus` rows. Keep it separate from the Hyperdrive
comparison. Use generated data and remove temporary operator addresses before
checking repeated Worker connections and a refusal from outside the allowed
ranges. Destroy the disposable resources and verify their absence.

It also turns on the MySQL audit log (`audit_log_events = "CONNECTION_V2"`,
#4317): connects and disconnects, with the user, the client address and the
error code, in a Log Analytics workspace `pfs4direct1223-audit` in the same
group. It is off for every other server. The workspace needs the providers
`Microsoft.OperationalInsights` and `Microsoft.Insights` to be registered
(Terraform does not register them). Its records hold client addresses: keep
them private and publish counts only. A destroy removes the workspace for
good (`permanently_delete_on_destroy`). If you ever have to delete the group
with `az` instead, first delete the diagnostic setting and the workspace
(`az monitor log-analytics workspace delete --force true`): a workspace that
goes with its group is kept for 14 days.
Read the removal back with
`az monitor log-analytics workspace list-deleted-workspaces --resource-group rg-pfs4direct1223`.

#### Join the direct rules (#4717)

For a server that already has one rule for each direct range. Use one feed file
for both steps, and do not refresh it between them.

1. Set `firewall_direct_join = false`. Plan and apply. The plan must add
   `terraform_data.firewall_order` and must not add or remove a firewall rule.
   If it does, the feed changed: review that change and apply it, then continue.
2. Set `firewall_direct_join = true`. Plan and apply. The plan adds the joined
   rules, removes the rules that they cover, and replaces
   `terraform_data.firewall_order`. Terraform removes a rule only after every
   new rule exists. If the apply stops, run it again.

Do not start with `true` on such a server. Terraform then removes the old rules
before the new rules exist, and needed addresses are refused.

Before **each** apply of a direct server, compare the saved plan with the range file. No rule exists yet, and no `az`
call is made:

```sh
terraform show -json <saved plan> > plan.json
python3 -I firewall_check.py --plan-json plan.json --feed <the direct tfvars.json>
```

Do not apply unless it exits 0.

After **each** apply of a direct server, read the live rules back. A rule that is left over is a failed apply, never a
thing to ignore. Use the same range file as the plan:

```sh
terraform output -json firewall_direct_rules > planned.json
python3 -I firewall_check.py --subscription <subscription id> --resource-group <group> --server <server> \
  --planned planned.json --feed <the direct tfvars.json>
```

It prints `ok` and exits 0 only if the server holds exactly the planned `cf-direct-` rules, and they admit exactly the
addresses of the range file, and no rule of any name starts at `0.0.0.0`. Exit 1 means it is not so; exit 2 means it could not measure. Terraform does not run this
step: it is yours.

### Plan a Bunny allowlist from the provider feed

From the repository root, save the [Bunny CDN IPv4 feed](https://bunny.net/docs/cdn/ip-addresses.md)
as a Terraform variable file. The script combines prefixes only when the
combined range covers exactly the published addresses. Bunny IPv4 prefixes
must be /24 or narrower before and after combining. The Terraform module
applies the same bound. The script leaves the previous file in place if
the download or validation fails.

```sh
python3 deploy/lib/edge_egress.py bunny-cdn --format azure-mysql-tfvars \
  --output "$scratch/bunny-ipv4.tfvars.json"
terraform -chdir=deploy/azure-mysql plan -var-file="$site_tfvars" \
  -var-file="$scratch/bunny-ipv4.tfvars.json" -var='firewall_cloudflare=false'
```

Use absolute paths for both variable files. Set `firewall_cloudflare=false`
in the site's saved variable file to keep the server independent of
Hyperdrive. Keep the default when the server also serves Hyperdrive clients.
With the Cloudflare lookup disabled, supply at least one Bunny range or
explicit IPv4 address. Terraform refuses a plan that would leave the server
without firewall rules. Refresh the feed before planning a firewall change.
Review added and removed ranges before applying it.

Bunny documents this feed for CDN requests to origins. Native Edge Scripting
MySQL egress still needs its own documented network contract. For an
Bunny site (Preview), verify the database probe and scheduled job from
each serving region. See the [Bunny operator guide](../bunny/README.md#check-azure-firewall-drift).

### Admin access (no standing rule)

The admin login is for `CREATE DATABASE`, `CREATE USER`, `GRANT` and the drops. It stays on the operator's machine, in a mode 600 file, and is never given to a Hyperdrive config, a Worker, a contract file, CI or a log. The operator's machine is not in the allowlist, so each session adds one named rule, deletes it by that exact name, and reads back that it is gone. Terraform does not manage these rules (it ignores rules it did not make).

#### Reach the server from your machine

These steps connect to the server from your machine, so each needs the rule below: `onboard azure`, `site_db.py` (create, verify, rotate, drop), `site remove` when it drops the database, and an import into a variant a site (`A_LOAD_VIA=mysql`, [import](../import/README.md#variant-a-and-a2)). Make the rule, run the step, delete the rule. The admin password never goes on a command line: it stays in the mode 600 file and in the environment of the one `site_db.py` or `site` call.

1. **Read your egress IPv4 address.** This is the address the server sees, not always the address of your home or office. With Cloudflare WARP connected it is a Cloudflare egress address, and it changes when WARP connects or disconnects. Read it in the same WARP state you will use for the step, and read it again after any WARP change. Print only the `ip=` line, force IPv4 (an Azure rule is IPv4 only), and refuse anything that is not one dotted quad with each part from 0 to 255, and refuse `0.0.0.0` and `255.255.255.255`. **Keep `RG`, `SRV`, `WHO`, `RULE` and `MYIP` set in this one shell from step 1 to step 6** (a new terminal tab loses them). If the check prints `STOP`, do not go on: `MYIP` is now empty, and step 3 refuses to run with an empty `MYIP`.

   ```sh
   RG=<your-resource-group>; SRV=<your-server>   # your names: `terraform output`
   WHO=<your-name>                               # lower case letters, digits and hyphens
   MYIP=$(curl -4 -s https://www.cloudflare.com/cdn-cgi/trace | sed -n 's/^ip=//p' | tr -d '[:space:]')
   O='([0-9]|[1-9][0-9]|1[0-9][0-9]|2[0-4][0-9]|25[0-5])'
   if printf '%s\n' "$MYIP" | grep -Eq "^$O\.$O\.$O\.$O$" \
      && [ "$MYIP" != 0.0.0.0 ] && [ "$MYIP" != 255.255.255.255 ]; then
     RULE=pf-operator-$WHO-$(date -u +%Y%m%dT%H%M%S); echo "ok: $MYIP, rule $RULE"
   else
     echo "STOP: not a usable IPv4 address: '$MYIP'"; MYIP=; RULE=
   fi
   ```

2. **Look for rules that are already there.** The list must print nothing. A rule you did not make is someone's live session until they say otherwise: do not delete it, and wait or ask. A rule of yours from an earlier session is deleted by its exact name (step 5):

   ```sh
   az mysql flexible-server firewall-rule list -g "$RG" -n "$SRV" --query "[?starts_with(name,'pf-operator-')].name" -o tsv
   ```

3. **Make the rule.** The start address and the end address are both `$MYIP`: one address. Never a range "to be safe", never `0.0.0.0` to `255.255.255.255`, never `0.0.0.0` to `0.0.0.0` (that one means "all Azure services"):

   ```sh
   az mysql flexible-server firewall-rule create -g "$RG" -n "$SRV" --rule-name "${RULE:?}" --start-ip-address "${MYIP:?}" --end-ip-address "$MYIP"
   ```

4. **Wait, then run your step.** A rule can take up to 5 minutes to take effect. A connection that times out with no clear error usually means the rule is not live yet, or the address is wrong. Wait 5 minutes, read the address again in the same WARP state, and only then make a new rule for the new address. The address seen over HTTPS can differ from the one used on port 3306 when WARP and Gateway are on; if the step still times out, do not widen the rule.

5. **Delete the rule by its exact name, right after the step.** Do not use a `trap` in an interactive shell (it runs only when that shell exits, and not at all after a kill, a closed lid or a lost session). Delete by the name in `$RULE`, never by the `pf-operator-` prefix:

   ```sh
   az mysql flexible-server firewall-rule delete -g "$RG" -n "$SRV" --rule-name "$RULE" --yes
   ```

6. **Read back that it is gone.** Run the step 2 list again. It must print nothing of yours. A delete can take up to 5 minutes to take effect, like a create, and the command can run for minutes. A rule left behind is a defect.

Two limits to know:

- **A WARP address is shared.** The rule admits every user of that address for as long as it lives, and the address may already be inside the Cloudflare ranges the default firewall admits (not measured). The admin password is then the only gate, so keep the rule for one session only. A test that a laptop is refused is not valid from a WARP address.
- **The name says who made it.** Two operators in the same second would otherwise share one rule, and one delete would cut both. Keep your name in `WHO`.

### TLS to Hyperdrive (measured pagefeather#2371)

The server forces TLS (`require_secure_transport=ON`, TLS 1.2 and 1.3 only). Hyperdrive's MySQL default mode, `REQUIRED`, checks the server certificate chain against WebPKI but **not the host name**. Measured on 2026-12-12 on `pf-mysql-test`: a config to the server's bare IP address, with the default mode, connected. So any publicly trusted certificate would pass, and a party on the path with one could stand in for the server.

`onboard azure` therefore makes every new config with **`sslmode: VERIFY_IDENTITY`** and **DigiCert Global Root G2** (the root of the Azure chain: leaf, Microsoft TLS G2 RSA CA, Microsoft TLS RSA Root G2, DigiCert Global Root G2) as the CA certificate. Measured with that mode: the host name connects, the bare IP address is refused ("IP address mismatch"), and a wrong CA (ISRG Root X1) is refused.

- **The CA certificate.** The same PEM is also the default client CA of `site_db.py` (the mysql client's `--ssl-ca`, with `VERIFY_IDENTITY`) when `AZ_MYSQL_SSL_CA` is not set; `site_db.py` reads it from that file and checks its SHA-256. The PEM is vendored in `deploy/onboard/azure-ca.mjs` (not downloaded at run time; a test pins its SHA-256 `CB:3C:CB:B7:60:31:E5:E0:13:8F:8D:D3:9A:23:F9:DE:47:FF:C3:5E:43:C1:14:4C:EA:27:D4:6A:5A:B1:CB:5F`). The command looks for an account CA certificate with that fingerprint (the name does not matter) and **reuses** it. Only if none exists does it upload the PEM as `pagefeather-azure-digicert-g2`. Your API token needs **SSL and Certificates**, Write, account scope (it lists and uploads; measured pagefeather#2371: "Access: Mutual TLS Certificates" Read alone gets 403 on the list). With no such permission the command stops before it makes a database.
- **An existing config is not changed unless you ask.** With `HYPERDRIVE_ID` given, `onboard azure` reads the config and prints one line if it does not use `VERIFY_IDENTITY`. To upgrade it in place, add `--tls-upgrade` (or `AZ_TLS_UPGRADE=1`; for the azure provider with `HYPERDRIVE_ID` only, and not with `--check`: the env form is refused with `--check` too, before any request). `AZ_TLS_UPGRADE` must be unset, empty, `0` or `1`; any other value (`true`, `yes`) is refused, not ignored. A left-over `AZ_TLS_UPGRADE=1` makes `onboard planetscale` fail loudly:

  ```sh
  HYPERDRIVE_ID=<config id> PLACEMENT=azure:<region> node deploy/onboard/onboard.mjs azure --name <config-name> --tls-upgrade --dry-run   # plan only, no request
  HYPERDRIVE_ID=<config id> PLACEMENT=azure:<region> node deploy/onboard/onboard.mjs azure --name <config-name> --tls-upgrade
  ```

  It refuses a config whose host is not exactly `<server>.mysql.database.azure.com` (one lower case label: no port, path, trailing dot or space; a `privatelink` name is refused). It does nothing if the config already has `VERIFY_IDENTITY` with the DigiCert G2 CA (matched by fingerprint). Otherwise it reuses the CA (or uploads it if the account has none), sends a PATCH whose body is `{ "mtls": { "ca_certificate_id": ..., "sslmode": "VERIFY_IDENTITY" } }` and nothing else (never the origin or the password), then reads the config back and fails unless it shows that mode and CA. The PATCH is connection-tested before Cloudflare saves it (measured, pagefeather#2380): a wrong CA, a host name mismatch or a wrong password returns 400, code 2015, and the config stays as it was, so a bad upgrade is refused (the error code and message are shown). A PATCH with only `mtls` keeps the origin and password. A CA sent with `sslmode` REQUIRED is refused (code 2007). Token permissions: **Hyperdrive Write** (the PATCH) and **Account: SSL and Certificates, Write** (list and upload the CA). Check the site still connects after the change.
- **Rollback.** `PATCH /accounts/{acct}/hyperdrive/configs/{id}` with the body `{"mtls":{}}` returns 200 and reads back `mtls` as `{}`, the same as a new config without the setting (measured, pagefeather#2380). The CA stays on the account either way (next item).
- **The CA cannot be deleted once a config has used it.** Cloudflare refuses the delete (HTTP 400, code 1476 "Certificate cannot be deleted while in use"), even after every config that used it is gone (measured 2026-12-12). So the CA stays on the account. Teardown never promises to remove it. It is a public root certificate and holds no secret. Because every Azure config shares one, it costs one account entry, not one per site.
- **The cost.** If Azure moves the server to a certificate chain under a different root, every site on it fails to connect until the CA changes. Recover: read the root of the new chain (`openssl s_client -starttls mysql -connect <server>.mysql.database.azure.com:3306 -showcerts`), upload that root as a CA certificate (`wrangler cert upload certificate-authority`, or the `mtls_certificates` API with `ca: true`), then make a new config with that CA id and `VERIFY_IDENTITY` and point each site at it. Changing the vendored root in `deploy/onboard/azure-ca.mjs` makes `onboard azure` do the same for new sites. Microsoft's published Azure CA changes list the roots to expect.
- **Configs made before this change** run `REQUIRED` and keep running. They are not changed for you; use `--tls-upgrade` above.

### Not made here

- **Defender for Cloud** for MySQL is off. It detects, it does not block, and it costs money (not priced here). State the price for `prod` in the CR.
- **A storage alert** is not made here. A full disk makes the server read-only for every site. It needs an action group, which is a decision for the CR.


## Per-site database and user (child C, #2305)

One server holds many sites. Each site gets its own database and its own MySQL user. The user can reach its database and nothing else. `site_db.py` makes them, with the admin login, on the operator's machine. See "Admin access" for how to open the firewall for that session.

```sh
export AZ_MYSQL_HOST=<your-server>.mysql.database.azure.com   # exact suffix .mysql.database.azure.com
export AZ_MYSQL_ADMIN_USER=<admin login>                        # from your mode 600 file; never put it in a Worker or a config
export AZ_MYSQL_ADMIN_PASSWORD=<admin password>
python3 -I deploy/azure-mysql/site_db.py plan   --database mysite            # prints the SQL, connects to nothing
python3 -I deploy/azure-mysql/site_db.py create --database mysite --out /Users/<you>/credentials/mysite-db.json
```

`create` writes the credential file (mode 600, host, port, database, user, password) and prints no password. It makes a random user name. The file is the only thing the onboard step needs. The admin login stays in your shell.

### What the user can do

| Item | Value |
| --- | --- |
| Database and user names | `^[a-z][a-z0-9]{2,31}$`. No underscore (F5: in a database grant, `_` matches any one character and `%` matches any string, so a name with `_` can reach a sibling database). |
| Refused names | `mysql`, `sys`, `information_schema`, `performance_schema`, `root`, `azure_superuser`, `azure_sys`, `flexibleserverdb`, the admin login, and any name that already exists. An existing name is a stop, never a reuse. |
| Grants | `SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, DROP, REFERENCES, TRIGGER, CREATE TEMPORARY TABLES, LOCK TABLES` on the site database only. |
| Never | `GRANT OPTION`, any privilege on `*.*` beyond `USAGE`, any other database, a role, a view, a routine or an event right. |
| TLS | `REQUIRE SSL` on the user. |
| Connections | `MAX_USER_CONNECTIONS` 70 by default (`--max-connections`; it was 20 before #2583). See [Connections per site](#connections-per-site-2583). |

### Connections per site (#2583)

One file holds the numbers: [`deploy/onboard/site-connections.mjs`](../onboard/site-connections.mjs). `onboard azure` imports it, and `site_db.py` reads its text, so the two cannot drift.

- **The Hyperdrive limit is 60.** `onboard azure` sets the new config's `origin_connection_limit` to 60 and reads it back. 60 is Cloudflare's default on Workers Paid, so a Paid config keeps the pool that was measured. Before #2583 the field was not sent. Cloudflare allows 5 to 100 on Workers Paid (API reference, configs create, read 2026-12-15). Approach A runs on Workers Paid only (`deploy/lib/plan-check.sh` refuses Free), so Free's lower range does not apply. Set `AZ_CONNECTION_LIMIT` (5 to 100) to change it.
- **The site user's cap is the limit plus 10: 70.** `onboard azure` passes it to `site_db.py create --max-connections`. The Hyperdrive limit is soft: Cloudflare says Hyperdrive may open more connections under load, and the w4 run read 64 open with a limit of 60. A user cap equal to the limit would refuse that overshoot, and a refusal is the c20 failure.
- **The server must have room.** Before it makes anything, `create` reads `@@max_connections` and the sum of `max_user_connections` of every account that has a cap, as admin. It refuses (exit 1, nothing made) when the new cap plus that sum plus 10 for the admin would pass `max_connections`. The message names the numbers and the two fixes: a smaller `--max-connections`, or a bigger server.

**Why these numbers (measured).** Sprint mr1214, box w4, on a B1ms server, 100 clients that skip the page cache (#2549, #2583): a user capped at 20 gave 3 to 10 % errors and up to 2,083 aborted connections in one window; a user capped at 100, with the config at Cloudflare's default limit, gave 0 errors in 16,382 requests, 0 aborted connections and at most 64 connections open.

**What a server holds.** A B1ms server has `max_connections` 171 (default; Azure allows 10 to 341). At 70 per site and 10 for the admin, 2 sites fit (150). A third site is refused until you raise `max_connections` or give it a smaller cap. A local MySQL 8.4 has 151, which also fits 2.

**Not measured.** A limit of 60 with a cap of 70 under load (the clean run had a cap of 100). How far above the limit Hyperdrive goes on Paid. Whether Azure keeps connections for itself out of `max_connections` (the 10 kept for the admin is a margin, not a measured figure).

**A site made with 20.** Sites made before #2583 have `MAX_USER_CONNECTIONS` 20. Their Hyperdrive config has no limit set, so it already uses Cloudflare's default of 60, and only the user needs the new cap. Raise it with the admin login:

    python3 deploy/azure-mysql/site_db.py cap --database <db> --user <user>      # 70 by default; --max-connections N

`cap` runs `verify` first (one schema, one user, grants on that schema only), so it never changes the admin or a system account. It then runs the room check without the user's own old cap, sends one `ALTER USER ... WITH MAX_USER_CONNECTIONS`, and reads the cap back. No grant, password or TLS rule changes. A run on a user that already has the cap changes nothing. A user above 70 (such as a 100 login) is not lowered unless you pass `--max-connections`; a lower cap skips the room check, since it only frees room. A cap below the config's Hyperdrive limit (60) brings back refusals under load. `cap` does not check `REQUIRE SSL` (`check` does). The change applies to new connections; open ones stay (MySQL manual; not measured with an open Hyperdrive pool).

**Limits of the check.** An account with no cap of its own (`max_user_connections` 0, such as the admin) is not in the sum. Two `create` runs at the same time can each see room for one site. The check runs only in `create` and `cap`: a smaller server later, or a hand `ALTER USER ... WITH MAX_USER_CONNECTIONS`, can overbook the server, and the check does not see it until the next run. An account with 0 is still bounded by the server's global `max_user_connections` when that is not 0, but it is not summed. The check does not lower the caps of existing sites. When the Hyperdrive create fails after the user is made, `onboard azure` drops the database and user through `site_db.py drop`, so their cap leaves the sum; a failed drop is logged with the hand command. A config made before #2583 keeps Cloudflare's default limit, and `HYPERDRIVE_ID` reuse does not change it.

### The grants guard (F6, F8)

Before it writes the credential file, `create` reads `SHOW GRANTS FOR` the new user as admin and passes the lines to `deploy/wfp/grants_check.py --azure`. The guard judges the privilege list. It refuses `WITH GRANT OPTION`, `ALL PRIVILEGES`, a grant on `*.*`, another schema, a name with `_`, `%` or a backslash, a table-level or column grant, and a database grant that is not exactly the set above. It fails closed: a line it cannot parse is a refusal. A refusal drops the user and the database that `create` just made and writes no file. Run it again at any time:

```sh
python3 -I deploy/azure-mysql/site_db.py check --database mysite --user <user>
```

The same strict rules judge the user at run time in the product path, through the site's own Hyperdrive binding, when `HYPERDRIVE_PROVIDER=azure`: `deploy.sh VARIANT=a` (F9) and `site add --kind a`.

### Rotation (F4)

Rotate with `ALTER USER`. Never make a new user name.

```sh
python3 -I deploy/azure-mysql/site_db.py rotate --user <user> --out /Users/<you>/credentials/mysite-rotated.json
```

Then put the new password in the Hyperdrive config of the site (same config id). Why: a trigger runs as the user that made it (its definer). The versions cache makes triggers on `wp_options` (`runtime/cache-versions.mjs`). If the user name changes, the definer no longer exists, and every write to `wp_options` fails. This was measured on a MySQL 8.4 server (`tests/live-isolation-test.py`): with the definer user gone, an `UPDATE` on a table with a trigger fails.

### Server settings (F7)

`site_db.py` never sets a server-wide setting. `sql_mode`, `require_secure_transport`, `tls_version` and `log_bin_trust_function_creators` are set once, in Terraform (this directory). A per-site step must not change what every site on the server sees.

### Remove

`deploy/wfp/site remove <site>` drops the database and the user, fail closed (`deploy/wfp/az-db.sh`, the twin of `ps-db.sh`). Set `AZ_MYSQL_ADMIN_USER` and `AZ_MYSQL_ADMIN_PASSWORD` for the command. Without them both are kept, and the remove prints the hand command. The site can write its own bucket, so the record that names the database is only a claim (F10). The drop needs all of these:

1. A record `made_by: onboard` with the host, database and user.
2. The live Hyperdrive config (the site cannot write it) is MySQL, on the recorded host with the exact suffix `.mysql.database.azure.com`, on the recorded database, with the recorded user.
3. No other Hyperdrive config uses the same host with the same database or user.
4. The server agrees: one schema and one user of those names, and the grants of the user pass the guard (rights on that database and nothing else).
5. You type the database name on the terminal, or `DELETE_DATABASE` equals it. Stdin never counts.
6. `DROP USER`, then `DROP DATABASE` (never `IF EXISTS`), then a read back: 0 schemas, 0 users. Any other answer is "could not check" and a non-zero exit.

### Tests, and what they do not prove

- `deploy/azure-mysql/tests/site-db-test.py` and `deploy/wfp/tests/grants-check-test.py` (offline, with mutants), `deploy/wfp/tests/az-db-remove-test.sh`, `deploy/tests/grants-guard-test.sh`.
- `deploy/azure-mysql/tests/live-isolation-test.py` runs the door against a REAL MySQL 8 server and connects as a site user. The required CI job runs it on a MySQL 8.4 service container (#2324). Set `PF_TEST_MYSQL_PORT` to run it locally. The test covers the MySQL server in that container. Azure checks use a separate test server.
- Not measured on Azure: that the admin login can read `mysql.user` (the remove uses it), that `log_bin_trust_function_creators=ON` lets the site user make triggers, that `REQUIRE SSL` refuses a plain connection, and that the Hyperdrive config connects with the site user under the firewall allowlist. The lead proves these on the test server (CR ledger).

## Before you start

You need `terraform` 1.11 or later (write-only arguments), and these in the environment. Never put them in a file here.

| Variable | What |
| --- | --- |
| `ARM_SUBSCRIPTION_ID` | The pay-as-you-go subscription. |
| `az login`, or `ARM_CLIENT_ID`, `ARM_CLIENT_SECRET`, `ARM_TENANT_ID` | Rights to make a resource group and a MySQL server. |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | An R2 key pair that can read and write the state bucket. |
| `TF_VAR_admin_password` | The admin password (next section). |

The resource provider must be registered once. This module does not register it:

```sh
az provider show -n Microsoft.DBforMySQL --query registrationState -o tsv   # want: Registered
az provider register -n Microsoft.DBforMySQL                                 # if not
```

Check that the SKU exists in the region for your subscription before the first apply:

```sh
az mysql flexible-server list-skus -l eastus -o table
```

## Admin password and state

The admin password is a write-only argument (`administrator_password_wo`, azurerm 4.81). Terraform sends it to Azure and **does not write it to the state or the plan**. The module does not make it: you do, once, into a mode 600 file that only the lead can read.

```sh
umask 077
LC_ALL=C tr -dc 'A-Za-z0-9' < /dev/urandom | head -c 40 > /Users/<you>/credentials/pf-mysql-<env>.pw
export TF_VAR_admin_password=$(cat /Users/<you>/credentials/pf-mysql-<env>.pw)
```

It must be 32 or more characters of `A-Za-z0-9._~-` (it goes into a `mysql://` URL); a plan refuses anything else. The test and prod servers get different passwords. To rotate: make a new value, set it, and raise `admin_password_version`. Azure never returns the password, so the file is the only copy: lose it and you reset it with `az mysql flexible-server update --admin-password`.

The state (R2 bucket, proposed name `pf-azure-mysql-tfstate`, private) still holds the server id, the names and the Cloudflare range list, but no secret. Keep the bucket private anyway. The backend is partial: copy `backend.hcl.example` to `backend.hcl` (git ignores it), put your account id in it, and set one `key` per server (`azure-mysql/test.tfstate`, `azure-mysql/prod.tfstate`, `azure-mysql/<sprint>.tfstate`).

## Init, plan, apply

```sh
cd deploy/azure-mysql
cp backend.hcl.example backend.hcl        # edit: account id, and key = azure-mysql/<env>.tfstate
terraform init -backend-config=backend.hcl
terraform plan  -var-file=test.tfvars -out=test.tfplan   # TF_VAR_admin_password set
terraform apply test.tfplan               # the lead, under the CR issue
```

Use `prod.tfvars` and the `prod` key for production. Never use one state key for two servers: the servers then replace each other.

`test` is a LIVE server: the conformance runs and the ggc.sh site use it. `test.tfvars` and the `test` state key belong to it alone.

The outputs are not secret: `terraform output fqdn admin_login firewall_rule_count`.

## A second, separate server

Make a second server (for a sprint, or to try a change) with its own resource group, name, state key and password. Do not reuse anything of `test` or `prod`.

1. Copy `rc1212.tfvars` to `<sprint>.tfvars`. Set `environment = "sprint"`, `resource_group_name`, `server_name`, and a `sprint` tag. A `sprint` server must set both names, and both names must NOT start with `pf-mysql-` or `rg-pf-mysql-` (the plan fails if they do). `server_name` is a public DNS label, so it must be unique across Azure; Azure tells you at apply time if it is taken.
2. Pick its own state key in `backend.hcl`: `key = "azure-mysql/<sprint>.tfstate"`. Never the `test` or `prod` key: with that key a plan would see the live server and want to replace it.
3. Make its own admin password (see "Admin password and state"), in its own file. Never reuse the value of another server.
4. Plan with `-var-file=<sprint>.tfvars`. The plan must show only new resources (every line `+ create`, none `~` or `-/+`). Any other line means you are on the wrong state key: stop.
5. Tear it down with that state key and `terraform destroy -var-file=<sprint>.tfvars`, then read back with the commands in "Destroy". `az resource list --tag sprint=<sprint>` must print nothing.

Sprint mr1214 (CR #2659) makes five of these, one per MySQL box that runs at the same time: `mr1214p-mysql-1`, `mr1214p-mysql-2`, `mr1214w-mysql-1`, `mr1214w-mysql-2` and `mr1214w-mysql-3`, each with its own `mr1214<lane>-mysql-<n>.tfvars`, group and state key. They are in `eastus2` (the conformance subscription cannot create a server in `eastus`, #4039) and are General Purpose (`GP_Standard_D2ds_v4`, 128 GiB, `max_connections = 800`), not Burstable like `rc1212.tfvars`, so a number measured on one is not comparable with a number from `rc1212-mysql`. `tests/mr1214.tftest.hcl` plans each file. The broker accepts exactly these five hosts (`SPRINT_AZURE_HOSTS` in `tests/conformance/broker/parallel.py`), plus `rc1212-mysql` for the latency lane only (`LEGACY_LATENCY_HOST`). A new sprint server is added to that set in a reviewed PR before a box can use it. The round refuses any other host, `pf-mysql*` first.

With `resource_group_name` and `server_name` unset (the `test` and `prod` files), the names are the derived ones, so those plans do not change. `tests/tf-test.sh` checks that, with mocked providers and no credential.

## Destroy

Check the state key and server first. For direct MySQL, use the saved
feed file from the last apply. Do not refresh it for teardown. Generate a
new file only if you lost the saved one. Pass both files from the repository
root.

```sh
terraform -chdir=deploy/azure-mysql destroy -var-file="$site_tfvars" -var-file="$scratch/cloudflare-direct.tfvars.json"
```

For other servers, run this from the module directory.

```sh
terraform destroy -var-file=<your>.tfvars   # with the state key of that server; needs TF_VAR_admin_password set (any valid value)
```

On `prod` the delete lock makes this fail on purpose: a destroy loses every site's data. Remove the lock first with `az lock delete`, or set `delete_lock = false` and apply.

Read back that nothing is left (both must fail or be empty):

```sh
az group show -n <your-resource-group>                          # want: ResourceGroupNotFound
az mysql flexible-server list --query "[?name=='<your-server>']" -o tsv   # want: empty
```

Then remove the password file, any `pf-operator-*` rule is gone with the server, and the state key if the environment is gone for good.

The Cloudflare CA certificate `pagefeather-azure-digicert-g2` (made by `onboard azure`) is not part of this teardown and cannot be deleted once a Hyperdrive config has used it (code 1476). Leave it; see "TLS to Hyperdrive" above.

## Cost

Pay-as-you-go, USD, 730 hours a month. Read from the Azure Retail Prices API on **2026-12-12** (UTC). The API is public and needs no key:

```sh
curl -q -sG 'https://prices.azure.com/api/retail/prices' \
  --data-urlencode "\$filter=serviceName eq 'Azure Database for MySQL' and armRegionName eq 'eastus' and priceType eq 'Consumption'"
```

Unit prices from that query (`eastus`): Burstable `B1MS` 0.017 per hour; Burstable `B2S` 0.068 per hour; General Purpose 0.0855 per vCore per hour (`D2ds_v4` has 2 vCores, so 0.171; the API lists one price for every General Purpose series, and the SKU name was not checked against the subscription); storage 0.115 per GiB per month (0.23 with zone-redundant HA); backup storage 0.095 per GiB per month.

| | `test` (B1ms) | `prod` (B2s) | Option: `prod` on GP D2ds_v4, no HA | Option: GP D2ds_v4 with zone-redundant HA |
| --- | --- | --- | --- | --- |
| Compute | 12.41 | 49.64 | 124.83 | 249.66 (two servers) |
| Storage | 2.30 (20 GiB) | 3.68 (32 GiB) | 3.68 | 7.36 |
| Backup storage | 0.00 | 0.00 | 0.00 | 0.00 |
| HA | none | none | none | in the compute and storage lines |
| **Month** | **14.71** | **53.32** | **128.51** | **257.02** |

Compute is price times 730. Storage is GiB times the storage price. The sums are exact to the cent from the unit prices above.

What the table does not show:

- **Backup storage is 0.00 only while the backups stay inside the free allowance.** Azure documents that backup storage up to the size of the provisioned storage is free. The price API does not state the allowance, so this is from the Azure documentation and is not measured. Above it, each GiB costs 0.095 per month.
- **The HA storage line** assumes HA bills storage twice (the `Storage ZRS` meter is 0.23, twice 0.115). Not verified against an invoice.
- Outbound data transfer, extra IOPS and the monitoring logs are not in the table. The included IOPS are enough at these sizes.
- A stopped server still bills its storage. Burstable `test` can be stopped with `az mysql flexible-server stop` between runs to save the compute line.

### Why these sizes

- `test` is the SKU the cf1209 conformance server ran (#2084), so a result on it compares with that one. Backup is 7 days, not 1: it costs the same here and a bad migration can be rolled back.
- `prod` is a start. WordPress sends about 60 statements per request in series, so one site waits on latency, not CPU; B2s holds a few sites. Move to General Purpose when the Azure metric "CPU Credits Remaining" runs out. HA is off because Burstable cannot run it and it costs about 5 times more (257.02 against 53.32); turn it on by PR when a customer needs it.

## Verification

`tests/tf-test.sh` (CI runs it) runs `terraform fmt -check`, `terraform validate` and `terraform test` with both providers mocked, using the real `test.tfvars`, `prod.tfvars` and `rc1212.tfvars`. It checks the derived names of `test` and `prod`, the sprint names and tags, and that a bad name is refused. On 2026-12-12 the module was also checked with `terraform fmt -check`, `terraform validate`, and `terraform test` with a mocked `azurerm` provider and the real `cloudflare_ip_ranges` data source (it needs no token): 15 Cloudflare rules for `test` and none named `allow-all`; one `allow-all` rule with `firewall_open_all`; the delete lock on `prod` only; a plan failure above `firewall_rule_limit`; a plan failure for a short admin password. No Azure resource was made and no `terraform plan` against Azure was run (no login on that seat).
