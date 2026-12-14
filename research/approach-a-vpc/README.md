# Approach A over Workers VPC

Can a standalone Pagefeather Worker use Hyperdrive with a Workers VPC
TCP Service to reach a private Azure Database for MySQL Flexible Server?
This experiment tests that path. See [change request #2529](https://github.com/skyphusion-labs/pagefeather/issues/2529).

Use the [Pagefeather test account and resource ledger](../../docs/runbooks/conformance.md#2-accounts-where-each-tier-may-run).
This Terraform root creates a disposable Azure resource group, a VNet, private
DNS, an Azure MySQL Flexible Server, and a VM for the Cloudflare Tunnel
connector. The VM uses a public address for outbound traffic. Its network
security group denies inbound traffic. Manage it with Azure Run Command.
Use a unique resource name. Keep Terraform state and credentials outside Git.

Place a named Cloudflare Tunnel on the connector. Turn on TLS verification
for the TCP VPC Service, using the MySQL hostname on port 3306. Configure
Hyperdrive to use the service ID and disable query caching for the probe.
Connect through a standalone test Worker and confirm that a read-only
query succeeds while Azure public network access is disabled.

For an Approach A test deploy, copy the two `hyperdrive_vpc*.tf.example`
files to `deploy/terraform/` without the `.example` suffix, in an isolated
worktree. Set `TF_VAR_mysql_vpc_service_id` to the TCP VPC Service ID.
Use a fresh database and user per test arm. These files replace only the
Hyperdrive origin shape for the experiment. Run the [conformance harness](../../docs/runbooks/conformance.md)
and [single-site load harness](../../tests/load/load.py) on disposable sites.

Remove the Worker and Hyperdrive configurations before removing the VPC
Service and tunnel. Destroy the Azure Terraform state and read back resource
deletion. Delete the short-lived tokens and credential files.
