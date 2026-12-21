# FastEdge CLI (Research)

This walkthrough uses a prebuilt Pagefeather WASI component and a
dedicated HTTPS relay. The command is in Research and under
development. The published package runs the deployment script from
a trusted Pagefeather checkout supplied through `--source`.
Pagefeather's supported deployments use Cloudflare primitives.

## Set up the inputs

Build the WASI component with the [FastEdge instructions](../../research/wasi-edge/README.md).
Keep the 12-character hexadecimal `WASI_BUILD_ID` you used for each artifact.
Install Python 3.11 or later, Terraform, and the tools used to build the
component. SQLite setup also uses native PHP to hash the browser login.

Use [the SQLite relay](../../research/wasi-edge/README.md#probe-durable-sqlite-over-https)
with an empty D1 database and initialize the snapshot, assets, and
login budget tables. For MySQL, prepare the database and relay with
[the Azure runbook](../../research/wasi-edge/README.md#research-azure-mysql-and-terraform).
The MySQL fixture needs the native WordPress install, control row, and
captured homepage read profile from that runbook.

Create a private JSON file up to 64 KiB with the relay's generated
`origin` and the bridge bearer as `secret`. For MySQL, add the expected
`database`, `marker`, and WordPress post `title` in the same file.
Keep both files outside the checkout, owned by your account, with mode 600. The CLI puts
app credentials in FastEdge Secrets Manager. Each probe uses a
different key from the relay bearer.

## Deploy and operate a fixture

For SQLite, pass the staged `wordpress` directory for the local login
hash and keep the run's `owner.json` private. The app requires the run's
probe key through the `X-Pagefeather-Probe` header.

```bash
npx pagefeather@0.7.2 fastedge add "$run" --source "$checkout" --kind sqlite \
  --artifact "$component" --build "$build" --wordpress "$staged_site/wordpress" \
  --bridge-config "$bridge_config" --gcore-token-file "$gcore_token"
```

For MySQL, use `--kind mysql` and omit `--wordpress`. The CLI checks
the protected Azure-backed WordPress homepage, database marker, and
binary-column control. It uses the database you prepared.

If an initial SQLite deployment exists but setup failed before committing,
run `fastedge setup` with the same run directory and `--wordpress` path.
If the setup write committed before the response was lost, the CLI
verifies the pending password from its private run directory before
saving it as the operator credential. For an older run without a
pending password, use the saved browser login to create an application
password in WordPress.
Use a different build ID for each update. Keep the private run
directory for checks, rollout, rollback, and removal.

```bash
npx pagefeather@0.7.2 fastedge check "$run" --source "$checkout" --gcore-token-file "$gcore_token"
npx pagefeather@0.7.2 fastedge update "$run" --source "$checkout" --gcore-token-file "$gcore_token" \
  --artifact "$next_component" --build "$next_build"
npx pagefeather@0.7.2 fastedge rollback "$run" --source "$checkout" --gcore-token-file "$gcore_token"
npx pagefeather@0.7.2 fastedge remove "$run" --source "$checkout" --gcore-token-file "$gcore_token"
```

Remove deletes the app, its verified binary, and the CLI-created
FastEdge secrets with no application bindings. The operator owns the
relay and database. After a rollout is interrupted, `fastedge remove`
can report a binary mismatch. Run `fastedge check` with the same run
directory to verify the live deployment and refresh its recorded IDs.
Then retry `fastedge remove`. Keep the Terraform state, ownership
receipt, and operation log private.
The CLI covers the tested fixture site. General MySQL administration,
public checkout, external mail, and custom hostnames remain outside
this workflow.

The packaged CLI completed [the live SQLite lifecycle test](../../docs/results-raw/wasi-gcore-npm-lifecycle-2026-12-16.json).
The MySQL CLI configuration check runs in CI. The reviewed Azure
results come from the underlying fixture tools. In the [read guard retest](../../docs/results-raw/wasi-gcore-azure-read-guard-2026-12-16.json),
the dedicated Azure relay accepted all startup reads, while the
FastEdge WordPress homepage returned HTTP 532 on six of six requests
([#2753](https://github.com/skyphusion-labs/pagefeather/issues/2753)).

A run created before binary ownership receipts were introduced needs
manual recovery. Check the Terraform state against the original
deployment evidence and inventory on the provider account before
deleting resources. The CLI refuses to infer ownership of those
binaries. Keep the run directory if a deployment or removal fails.
