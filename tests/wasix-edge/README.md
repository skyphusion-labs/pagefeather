# WASIX engine smoke on Wasmer Edge

The fixture serves one PHP route. Each request writes and reads 323 in
an in-memory SQLite database and a temporary table on managed MySQL.
The response identifies the engine build and echoes the supplied probe
ID. The verifier checks three fresh IDs and a malformed ID.

For the recorded run, the WASIX engine came from commit `29856dd9`.
The SHA-256 of its `php.wasm` was
`7b02f16be3f222be39346deb04cc5b603a82554380fcefd256bd63e9f66e3796`.
The Wasmer CLI version was 7.6.0.

Copy `wasmer.toml` and `site/` to a scratch directory, then copy the
built engine there as `php.wasm`. Create `app.yaml` with your own Wasmer
account and a new app name.

```yaml
kind: wasmer.io/App.v0
owner: your-account
name: your-disposable-app
package: .
cli_args: ["-n", "-S", "0.0.0.0:8080", "-t", "/app"]
capabilities:
  database:
    engine: mysql
  cdn_cache:
    enabled: false
```

From the scratch directory, deploy with
`wasmer deploy --non-interactive --publish-package --no-wait`. Use the
generated hostname with
`python3 tests/wasix-edge/verify.py https://YOUR-APP.wasmer.app responses.jsonl`.
Delete the disposable app and check that its managed database was removed.

The smoke covers the PHP engine and the two SQL drivers. WordPress and
Azure MySQL need their own live tests.

## Persistent volume and release smoke

For a disposable volume test, use [volume.php](volume.php) as the PHP
router and place a file named `release` with the text `A` in the
package directory mapped to `/app`. Use `fr-roub1` with a volume
named `uploads` mounted at `/app/wp-content/uploads`. Add a sensitive
`PF_PROBE_TOKEN` app setting and keep the token in a private file.

Run `volume-check.py URL A --token-file FILE --receipt HEX --write`,
using a random 32-character lowercase hexadecimal receipt. Change the
package's release file to `B` and deploy with `--no-default`. Run the
same verifier without `--write` on the default URL with `A` and on
the preview URL with `B`. Activate `B`, then activate `A` again. Read
the receipt at the default URL after each switch. Delete the disposable
app and its upload volume after the test.

## Wasmer S3 uploads recovery

Use a new disposable app named `pf-wasmer-s3-*` in Roubaix. Follow the
[Wasmer deployment workflow](../../research/wasmer-edge/README.md) up
to `deploy --stage-only` with persistent uploads. This drill keeps the
app private and uses synthetic files. The stage-only path leaves the
database unused.

```sh
wasmer app volume enable-s3 "$owner/$app" --volume uploads
python3 tests/wasix-edge/volume-transfer-check.py "$scratch/run" \
  --token-file "$token_file" --output "$scratch/proof"
```

The test verifies a nested image and font through S3 and through
authenticated PHP HTTP requests. It repeats the upload, changes one
local fixture, and confirms the conflicting retry leaves the remote
files unchanged. The JSON proof records the file hashes. Remove the
test app and volume after the drill.
