# Wasmer research handoff

The Pagefeather WASIX deployment is experimental. Start with the
[deployment guide](README.md). Use a private disposable site and
synthetic data. Record the Wasmer plan, region, engine SHA-256,
deployment commit, and Azure version in the results.

## Reproduce the deployment

The [WASIX workflow](../../.github/workflows/wasix-smoke.yml) builds
the engine on Linux x86_64, verifies it in Wasmer, and checks that a
prepared WordPress package stages privately. The packaged engine
artifact includes its checksum. It contains no provider credentials.

Use a fresh schema and user on the Azure test server. Use Roubaix when
the app needs persistent uploads. Stage before installing. Sample the
primary and preview addresses with `firewall-plan`. Verify MySQL TLS
from the app after every firewall update. Record any new source address
before changing the firewall. Keep Azure access limited to exact
source addresses.

Use `--managed-mysql --region fr-roub1` to repeat the drill with the
app's own managed database. Its TLS trust setup differs from the
Azure certificate-verified configuration. The Wasmer-managed path
requires encryption and follows the provider's private-CA connection
setup. [Wasmer database guide](https://docs.wasmer.io/edge/learn/databases/#connect-to-your-database)

## Run the recovery drill

Prepare the disposable source as `pf-wasmer-drill-*` with WooCommerce
and a persistent volume. Stage the source, add a synthetic font file
at `wp-content/uploads/fonts/proof.woff2`, and install the source.
The font can come from the pinned WordPress theme in the package.

```sh
python3 tests/wasix-edge/wordpress-check.py seed "$source_run" "$scratch/proof.json"
```

The check creates a virtual product and one bank-transfer order. It
uploads a synthetic image, checks the native WordPress thumbnail and
font, and records hashes. It also measures twelve requests with four
concurrent clients. Use `check --diagnose` before and after a release
preview, activation and rollback.

Pause writes and export with `backup --wasmer-volume`. Keep the
source credentials and proof in the private scratch directory. Prepare
a fresh schema and destination app. Stage the destination, restore the
archive with `--from-origin` when its hostname changes, and verify the
recovered uploads before the final deploy. The destination uses the
administrator password restored from the source database.

```sh
python3 tests/wasix-edge/wordpress-check.py verify "$destination_run" "$scratch/proof.json" \
  --admin-from "$source_run/credentials.json"
```

On Wasmer-managed MySQL, export the database before removing the
source app. A Free account can reuse its app slot for the destination
after the source app is gone. Remove the disposable apps and delete
only the Azure group created for this drill. Verify resource absence.
Keep the run records if any cleanup fails.

## Run the plugin lifecycle smoke

Prepare a separate private disposable app named `pf-wasmer-plugins-*`
with persistent uploads and no WooCommerce. Run the fixture prepare
step before deployment. It adds a protected test router to this
package only. Stage the app and enable S3 on its uploads volume. In
the commands below, `plugin_app` is the Wasmer owner and app name.
Supply the pinned ZIP files as `lifecycle-zips/SLUG.zip` under uploads. The private
fixture verifies each ZIP again before extraction. It checks install,
activation, and deactivation in separate requests.

```sh
python3 tests/wasix-edge/plugin-lifecycle-check.py prepare "$plugin_run"
python3 research/wasmer-edge/deploy-example.py deploy "$plugin_run" --stage-only
wasmer app volume enable-s3 "$plugin_app"
python3 research/wasmer-edge/deploy-example.py restore-uploads "$plugin_run" "$plugin_upload_tree"
python3 research/wasmer-edge/deploy-example.py deploy "$plugin_run"
python3 tests/wasix-edge/plugin-lifecycle-check.py check "$plugin_run"
```

Remove the fixture app and uploads after the check. If the app uses
managed MySQL, remove its database too.

## Remaining qualification

Exercise native scheduler delivery and SMTP on the intended plans.
Run `tests/wasix-edge/cache-live.py` on the disposable public recovery
app configured with `--cache-path /`. Check custom checkout paths,
authenticated requests, and responses that set cookies. The first
live storefront run exposed a cookie bypass gap. The updated policy
passed on a small live PHP fixture and on a fresh live WooCommerce
store. Repeat the controls for your store configuration. Measure
cold and warm latency separately. WordPress uses its request-local
object cache on this path. The Bunny Redis cache uses a JavaScript
bridge. A Wasmer persistent cache would need a PHP drop-in and
separate qualification.

The first staged ZIP check could not find the three plugin entry files
after extraction on the mounted uploads volume. See the
[measured plugin run](../../docs/results.md#wasmer-plugin-lifecycle).
Run WordPress conformance only when its authorized bucket and prefix are
available. The deployment smoke and recovery drill use no conformance
bucket.
