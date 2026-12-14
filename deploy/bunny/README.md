# Bunny deployment with Terraform

This first deployment path gives Terraform ownership of public release Storage, its Pull Zone, and private media Storage. The fixture installer deploys the Edge Script, configures its generated site Pull Zone and Shield, and installs WordPress. Use an existing MySQL schema on Azure or another managed server. The installer can also provision a disposable Bunny Database for the SQLite fixture.

Use a separate state directory for each site. Set the Bunny provider's `BUNNYNET_API_KEY` in your shell. Keep the state directory private. The provider stores Storage passwords in state even though the deployment output contains only resource IDs.

From the repository root, create a private state directory and plan the three resources:

```sh
umask 077
tf_dir=$(mktemp -d)
cp deploy/bunny/terraform/*.tf deploy/bunny/terraform/.terraform.lock.hcl "$tf_dir/"
site_name="pf-edge-$(openssl rand -hex 8)"
bash deploy/lib/tf-init.sh "$tf_dir" -input=false
terraform -chdir="$tf_dir" plan -var="site_name=$site_name" -out=site.tfplan
```

Review the plan and apply it with `terraform -chdir="$tf_dir" apply site.tfplan`. Save the state directory and site name. A second plan with the same site name should report no infrastructure changes.

Build the [fixture assets](../../research/bunny-edge/HANDOFF.md#resources-and-build) and prepare [an empty MySQL schema with verified TLS](../../research/bunny-edge/HANDOFF.md#use-an-existing-mysql-server). Set `run_dir` to a fresh private path. Use the same Bunny account for Terraform and the installer.

```sh
python3 -B research/bunny-edge/deploy-example.py up "$run_dir" \
  --bunny-key-file "$bunny_key_file" --assets "$fixture_dir" \
  --terraform-storage "$tf_dir" \
  --mysql-config "$mysql_config" --mysql-ca "$public_ca_bundle"
```

For SQLite, use the SQLite build and pass `--sqlite` in place of the two MySQL flags. Add `--wordpress-only` for a basic WordPress fixture. Each Terraform state supports one active fixture deployment. Use a fresh state for an independent site. Keep the installer ledger if the install stops partway.

Remove the fixture with `deploy-example.py down "$run_dir" --bunny-key-file "$bunny_key_file"`. The installer removes its script and site Pull Zone. Terraform keeps the asset and media zones, and the operator keeps the MySQL schema. The media zone has Terraform deletion protection. Removing media requires a separate, deliberate change to the Terraform configuration.
