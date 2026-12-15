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
