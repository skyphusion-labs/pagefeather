# Does direct MySQL reduce Woo latency at 100 clients?

Experiment for #3709. Use disposable Workers Paid standalone sites lat1221hd and lat1221direct. Keep the same revision, cache options, lean driver, azure:eastus placement and separate storage throughout. No zone routes. This is outside conformance.

1. Use the two matching deploy/azure-mysql/lat1221-*.tfvars with separate backends named in each file. Keep setup restricted to exact operator and loader addresses. Generate separate random passwords for each admin and each site. Use site_db.py with --max-connections 500 on both sites (the helper ceiling). Confirm server 1365, TLS required, site grants, and the normal Azure Hyperdrive pool limit separately.
2. Load the pinned tests/fixtures/sample-store.env fixture on each server. Require the loader's checksum and count checks (2609 products, 900 orders), including admin rotation. Use no live customer data.
3. Use normal Approach A on lat1221hd. For lat1221direct, render a separate standalone lean config with its own resources, using a placeholder for the unused Hyperdrive id. In a disposable build tree run `python3 research/lat1221/render.py runtime/<rendered-config> <direct-terraform-directory>` immediately after apply. The renderer checks the applied state against the ready server in the active Azure subscription, including its resource group, DNS name and experiment tags. Stop if the check fails. Recheck before setting secrets if the deployment was interrupted. Use the resulting runtime/lat1221.toml only on lat1221direct. Set LAT_USER, LAT_PASSWORD and LAT_DB as Worker secrets. Never pass the admin credential. Read back placement and bindings. Verify that only the first Worker has Hyperdrive.
4. Run the Hyperdrive test first. For the direct test only, prepare immediate teardown before opening ingress. On the direct state only, use the module's temporary firewall_open_all=true override with additional_firewall_ipv4=[] for the test window. Review the plan for firewall-only changes. Set LAT_PREFLIGHT=1 for a single warmup request, verify the lat1221-tls event, then remove the flag and read back before timing. Require a verified TLS handshake to the exact Azure DNS name and read back a nonempty session Ssl_cipher before load. No plaintext fallback. On failure, quota alert, interruption or completion close ingress immediately, destroy the disposable resources and verify absence. Never leave the rule active while waiting on review.
5. Use tests/conformance/latency_arm.py with --kind approach-a --site <site> --woo 1 --sub <subdomain> --out <file> and the corresponding site, subdomain and output file from one dedicated Vultr client. Save client CPU, memory and network use. Record execution colo, connect time and repeated query time separately from end-to-end browse, cached and uncached rows at 1 and 100 clients. Compare errors and timeouts alongside p50 and p95. Report as an experiment with its own run record.

Run `node --test research/lat1221/direct.test.mjs` and `python3 research/lat1221/render_test.py` for transport and ownership controls. These use the real lean handshake with simulated streams. They do not establish hosted TLS or latency.

## Close ingress and remove both servers

On completion, error, interruption or quota alert, stop load and immediately remove the direct public rule. Use the direct backend with its restricted setup inputs and no public override. Review and apply the firewall-only reversal and verify that no allow-all rule remains. Remove both test Workers, their test bindings and the dedicated load client. Never wait on a review with a public rule active.

Destroy **lat1221-direct** and **lat1221-hd** separately, even if one failed during setup. For each, use its own initialized directory, the original restricted setup variables and the same subscription. Match Terraform outputs to the exact names below before acting.

| Server | State key | Resource group |
| --- | --- | --- |
| lat1221-direct | azure-mysql/lat1221-direct.tfstate | rg-lat1221-direct |
| lat1221-hd | azure-mysql/lat1221-hd.tfstate | rg-lat1221-hd |

For each row, set SERVER to its server name. Run `terraform plan -destroy -var-file="$SERVER.tfvars" -out=destroy.tfplan`. Verify only that row's resources are targeted before `terraform apply destroy.tfplan`. Require a successful, empty `terraform state list` for each backend. In the verified subscription, both reads below must exit zero and return false. A failed read leaves cleanup unverified. Record both results in #3709.

```sh
az group exists --name rg-lat1221-direct
az group exists --name rg-lat1221-hd
```
