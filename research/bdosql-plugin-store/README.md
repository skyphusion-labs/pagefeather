# Plugin storage experiment for b-dosql

Can a site install a plugin in wp-admin, save its files in the site's own SQLite storage, and execute it after a fresh PHP runtime and a fresh Durable Object isolate?

The experiment runs in local workerd. It requires a build with `PLUGIN_SQLITE_PROBE=on` and local Wrangler variables `CODE_LOCK:off PLUGIN_SQLITE_PROBE:on`. The deployment scripts do not enable the experiment. Each run starts with a new local site and keeps the same storage through that run's process restarts. The runner stops only its own Wrangler server and keeps evidence and state under the printed temporary directory.

## Reproduce

The tested prototype and runtime hooks are in commit `255b83932d8836e671a94dc77d9d25a8cb1384bf`. The research record on current main contains the runner and results. The merge queue squashes the PR, so fetch its head ref to recover the tested commit from a fresh clone. Then open the tested commit in a separate worktree.

```sh
git fetch --no-tags origin refs/pull/2779/head
git worktree add --detach ../pagefeather-plugin-probe 255b83932d8836e671a94dc77d9d25a8cb1384bf
cd ../pagefeather-plugin-probe
```

From that worktree, install the locked dependencies in `deploy/tools` and `runtime`. Prepare the pinned engine with `runtime/prepare.sh`. Build this lean WordPress fixture and run the controls and lifecycle checks.

```sh
cd runtime
PLUGIN_SQLITE_PROBE=on WOO=0 ./build.sh
cd ..
bash research/bdosql-plugin-store/run.sh locked 'PLUGIN_SQLITE_PROBE:on'
bash research/bdosql-plugin-store/run.sh directory 'CODE_LOCK:off'
bash research/bdosql-plugin-store/run.sh directory
bash research/bdosql-plugin-store/run.sh upload
PF_PLUGIN_SLUG=seo-by-rank-math PF_PLUGIN_ENTRY=seo-by-rank-math/rank-math \
  bash research/bdosql-plugin-store/run.sh directory
PF_PLUGIN_SLUG=wordpress-seo PF_PLUGIN_ENTRY=wordpress-seo/wp-seo \
  bash research/bdosql-plugin-store/run.sh directory 'CODE_LOCK:off PLUGIN_SQLITE_PROBE:on'
```

The second command that starts a site is the red control. Its plugin installs and activates, then vanishes on restart. The final command reproduces the Yoast activation failure in #1714. The ZIP test exercises WordPress's own upload and replacement forms and verifies both executed PHP and served CSS. It injects a save error inside the SQLite transaction after removal of the old chunks and verifies recovery of the previous version. It also checks deletion after another process restart. The directory checks use current WordPress.org packages. Record their reported versions when comparing runs.

## Scope of the prototype

The store uses a manifest and 1 MiB BLOB chunks. On boot it mounts file nodes through the existing lazy filesystem. A successful write or delete drops the warm runtime after the request, so the next request picks up the stored code. Build-owned slugs are protected. The experiment uses a 32 MiB unpacked package limit, a 64 MiB store limit, and the existing request body limit for uploaded ZIP files. These are test bounds.

A release needs independent authorization of the outer admin request, integration with request-frame recovery and backup and restore, and host-side package validation. The SQLite save fault proves the code store transaction. It does not cover a crash after that transaction succeeds and before the WordPress request finishes. The probe collects the WASM size at the end of sampled requests. It leaves production peak isolate memory and CPU unmeasured.

## Readout

The [result rows](../../docs/results.md#b-dosql-plugin-storage-experiment-407-458) distinguish the code-lock control from the loss-of-persistence control. The design worked through the normal lifecycle for the fixture and Rank Math. Retain #458 for general availability. A supported-plugin pilot would need compatibility gates, request-frame recovery for code and WordPress data, and a production-equivalent headroom test.

The local test used the existing prepared engine from the workspace. The tested WASM SHA-256 was `63a6332fa153db6fc0720e61062e3f9b462b64d731e2e00642af0248ed47b2a5`. The site bundle SHA-256 was `e3c722c35ac51555b79da1ec0cc8c1c3dc0713d82b9cbca50c86f86db20baba8`.

The PHP, shell and JavaScript syntax checks passed. The repository precheck failed the Workers for Platforms reference test `deploy/provision/tests/wrangler-toml-test.mjs`. Its shell shim did not record the render child's environment. The same 13 assertions failed in the main checkout at `21b7a58d`.
