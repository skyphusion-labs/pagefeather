# Azure MySQL server (Terraform)

This directory makes ONE Azure Database for MySQL flexible server for ONE environment (`test` or `prod`). It is the shared MySQL host for approach A and `kind a` sites (sprint az1212, epic #2300, issue #2303). Never make this server in the portal.

**Apply is not part of the PR.** Each environment is applied under its own CR issue (a ledger of names, the teardown command and the read-back). The lead applies.

## What it makes

| Resource | Name | Notes |
| --- | --- | --- |
| Resource group | `rg-pf-mysql-<env>` | In `eastus`, next to the Worker placement `aws:us-east-1`. |
| MySQL flexible server | `pf-mysql-<env><name_suffix>` | MySQL 8.0.21. The name is a public DNS label: it must be unique in Azure. Set `name_suffix` if it is taken. |
| Admin password | none (state only) | `random_password`, 32 characters, URL-safe (`A-Za-z0-9-_.~`), so it can sit in a `mysql://` URL. |
| Server parameters | see below | One `azurerm_mysql_flexible_server_configuration` each. |
| Firewall rule `allow-all` | `0.0.0.0` to `255.255.255.255` | See "Network access". |

### Server parameters

| Parameter | Value | Why |
| --- | --- | --- |
| `require_secure_transport` | `ON` | Every client must use TLS. This is the Azure default; it is set here so a change shows in a plan. |
| `tls_version` | `TLSv1.2,TLSv1.3` | No TLS 1.0 or 1.1. |
| `log_bin_trust_function_creators` | `ON` | The versions cache makes triggers. Azure gives the admin no SUPER privilege. With the binary log on, MySQL refuses `CREATE TRIGGER` for a user without SUPER unless this is ON (MySQL manual, "Stored Program Binary Logging"). Azure lists it as a parameter you can set. |
| `sql_mode` | `ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION` | The same value `deploy/onboard/onboard.mjs` sets with `az mysql flexible-server parameter set` (function `azureRelax`, constant `AZURE_SQL_MODE_VALUE`). It drops the strict modes so WordPress zero dates work. It is server-wide: every database on this server gets it. |

### Network access (child B, #2304)

The default is the public endpoint with TLS required, a generated admin password, and a firewall that allows every address. Hyperdrive egress has no fixed IP range, so an IP allowlist cannot work (the same shape as the cf1209 server in #2084). Child B (the ernst threat model) may change this shape, for example to a private path behind an Access tunnel. Until then it is the variable `firewall_rules`. An empty map makes no rule, and then no client can connect to the public endpoint.

The admin login is for setup only. Per-site databases and least-privilege users are child C (#2305).

## Before you start

You need `terraform` 1.5 or later (1.10 or later for the R2 lock file), and these in the environment. Never put them in a file here.

| Variable | What |
| --- | --- |
| `ARM_SUBSCRIPTION_ID` | The pay-as-you-go subscription. |
| `az login`, or `ARM_CLIENT_ID`, `ARM_CLIENT_SECRET`, `ARM_TENANT_ID` | Rights to make a resource group and a MySQL server. |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | An R2 key pair that can read and write the state bucket. |

The resource provider must be registered once. This module does not register it:

```sh
az provider show -n Microsoft.DBforMySQL --query registrationState -o tsv   # want: Registered
az provider register -n Microsoft.DBforMySQL                                 # if not
```

Check that the SKU exists in the region for your subscription before the first apply:

```sh
az mysql flexible-server list-skus -l eastus -o table
```

## State

The state is in an R2 bucket (proposed name `pf-azure-mysql-tfstate`, private). **The state holds the admin password in clear text.** Treat the bucket like a secret store: no public access, no sharing with a site. The backend is partial. Copy `backend.hcl.example` to `backend.hcl` (git ignores it), put your account id in it, and set one `key` per environment.

## Init, plan, apply

```sh
cd deploy/azure-mysql
cp backend.hcl.example backend.hcl        # edit: account id, and key = azure-mysql/<env>.tfstate
terraform init -backend-config=backend.hcl
terraform plan  -var-file=test.tfvars -out=test.tfplan
terraform apply test.tfplan               # the lead, under the CR issue
```

Use `prod.tfvars` and the `prod` key for production. Never use one state key for both: the two servers then replace each other.

To take the admin password out of the state without printing it:

```sh
umask 077
terraform output -raw admin_password > /Users/<you>/credentials/pf-mysql-<env>.pw
terraform output fqdn admin_login        # not secret
```

## Destroy

Teardown is one command:

```sh
terraform destroy -var-file=test.tfvars
```

Read back that nothing is left (both must fail or be empty):

```sh
az group show -n rg-pf-mysql-test                               # want: ResourceGroupNotFound
az mysql flexible-server list --query "[?starts_with(name,'pf-mysql-test')]" -o tsv   # want: empty
```

Then remove the password file, and the state key if the environment is gone for good.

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
