# Does direct MySQL reduce Woo latency at 100 clients?

Experiment for #3709. Use disposable Workers Paid standalone sites lat1221hd and lat1221direct. Keep the same revision, cache options, lean driver, azure:eastus placement and separate storage throughout. No zone routes. This is outside conformance.

1. Use the two matching deploy/azure-mysql/lat1221-*.tfvars with separate backends named in each file. Keep setup restricted to exact operator and loader addresses. Generate separate random passwords for each admin and each site. Use site_db.py with --max-connections 500 on both sites (the helper ceiling). Confirm server 1365, TLS required, site grants, and the normal Azure Hyperdrive pool limit separately.
2. Load the pinned tests/fixtures/sample-store.env fixture on each server. Require the loader's checksum and count checks (2609 products, 900 orders), including admin rotation. Use no live customer data.
3. Use normal Approach A on lat1221hd. For lat1221direct, render a separate standalone lean config with its own resources, using a placeholder for the unused Hyperdrive id. In a disposable build tree run `python3 research/lat1221/render.py runtime/<rendered-config> <direct-terraform-directory>` immediately after apply. The renderer checks the applied state against the ready server in the active Azure subscription, including its resource group, DNS name and experiment tags. Stop if the check fails. Recheck before setting secrets if the deployment was interrupted. Use the resulting runtime/lat1221.toml only on lat1221direct. Set LAT_USER, LAT_PASSWORD and LAT_DB as Worker secrets. Never pass the admin credential. Read back placement and bindings. Verify that only the first Worker has Hyperdrive.
4. Run the Hyperdrive test first. For the direct test, use the guarded window below. The foreground driver must set `LAT_PREFLIGHT=1` for one warmup request, verify the `lat1221-tls` event and a nonempty session cipher, then remove the flag and verify the removal before timing. Stop on a failed check. Never fall back to plaintext.
5. Use tests/conformance/latency_arm.py with --kind approach-a --site <site> --woo 1 --sub <subdomain> --out <file> and the corresponding site, subdomain and output file from one dedicated Vultr client. Save client CPU, memory and network use. Record execution colo, connect time and repeated query time separately from end-to-end browse, cached and uncached rows at 1 and 100 clients. Compare errors and timeouts alongside p50 and p95. Report as an experiment with its own run record.

## Direct test window

Use the verified subscription in `ARM_SUBSCRIPTION_ID` and the matching Azure CLI session. Set `DIRECT_TF` to the isolated direct Terraform directory and `DRIVER` to the foreground command that runs preflight and load. The driver must exit on a quota alert or error. Keep credentials out of its arguments and logs. Use the same Terraform inputs as setup, including the ephemeral admin password.

From the repository root, prepare a saved plan. Inspect it before proceeding. Only the direct server's individual setup rules may be removed and only its temporary `allow-all` rule may be added.

```sh
terraform -chdir="$DIRECT_TF" plan -var-file=lat1221-direct.tfvars \
  -var=firewall_open_all=true -var='additional_firewall_ipv4=[]' -out=window.tfplan
terraform -chdir="$DIRECT_TF" show window.tfplan
```

Use the wrapper for the apply. It checks the direct server identity, the plan and the existing setup rules before opening access.

```sh
python3 research/lat1221/window.py "$DIRECT_TF" "$DIRECT_TF/window.tfplan" -- "$DRIVER"
```

The wrapper starts a 12-minute limit at apply. It closes on success, driver failure, timeout, HUP, INT or TERM. During apply it waits for Terraform to settle before closing. The exit handler cannot run after a host crash or SIGKILL. If the session disappears without a closure result, check the rule immediately from the verified subscription.

## Close ingress and remove both servers

The wrapper deletes only `allow-all` on `lat1221-direct` before Terraform teardown. It checks the full firewall list. Verify the same read independently and record the result in #3709.

```sh
az mysql flexible-server firewall-rule list --subscription "$ARM_SUBSCRIPTION_ID" \
  -g rg-lat1221-direct -n lat1221-direct -o json
```

Require exit 0 and `[]`. A failed read, blank output or any remaining rule leaves closure unverified. If the temporary rule remains, remove it immediately and repeat the read. Never wait for review with public ingress open.

```sh
az mysql flexible-server firewall-rule delete --subscription "$ARM_SUBSCRIPTION_ID" \
  -g rg-lat1221-direct -n lat1221-direct -r allow-all --yes
```

Remove both Workers, their test bindings and the dedicated load client. Keep Terraform refresh enabled so the destroy plan observes the removed rule.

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

## Offline checks

Run `node --test research/lat1221/direct.test.mjs`, `python3 research/lat1221/render_test.py` and `python3 research/lat1221/window_test.py`. The window tests run the wrapper with local substitutes for Azure and Terraform, including a real termination signal. These checks do not establish hosted TLS, firewall closure or latency.
