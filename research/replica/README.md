# Disposable b-dosql reader benchmark

Use a fresh isolated checkout and disposable resources only. The harness permits synthetic writes.
Give the two Worker secrets SPIKE_TOKEN and LOAD_KEY independent random values. Use the operator
key for setup. The load key permits a fixed set of test operations. Do not attach real site data.

Build the store once from the repository root for both arms.

```sh
set -e
(cd runtime && ENGINE=b-dosql WOO=1 bash build.sh)
python3 research/replica/seed.py
(
  cd runtime
  export WOO_ACTIVE=1 DEV_ENV=dosql-local OPCACHE_REMOTE=1 SITE_REMOTE=1
  source ../deploy/lib/remote-packs.sh
  bash opcache.sh
  remote_pack_build 1
  mkdir build/trial-assets
  cp -R build/public/_pf build/trial-assets/
)
python3 research/replica/baseline.py "$S/baseline"
```

The staged control replaces capture, transfer, installation and routing with the previous
implementation and disables shared synchronization. Both builds keep identical WooCommerce, remote packs, reader metrics and
L1 object caching. Keep the ASSETS binding private behind the Worker. Check that the actual
site-hot.zip URL rejects anonymous requests before testing. Render the WfP configuration
with `wfp.py NAMESPACE KV_ID - OUTPUT` from each arm. Give each path its own storage.
Use the same path's database for both versions, resetting the product with the recheck mode.

Point S at a private scratch directory containing tokens.json with the two secrets.
Run `python3 research/replica/woo.py HOST` to install, activate, seed and verify. On an
existing 32-product trial use `recheck` after HOST. Both paths must show actual reader cache
hits, a commit, full rollback and a savepoint rollback. Warm the same product before each run.

The isolated client supplies hosts (woo to hostname), product_id, reader_count, key, plan
([["woo",100,45]]) and expiring, write-only result URLs to load.py. It holds 96 readers and
four writers on one product. Writes are paired SQL edits through WordPress, not checkouts.
Record valid completions within the window separately from drained latency and errors.
Run `python3 research/replica/check_history.py RESULT.json` for each result. The verifier
requires all requests to validate and fit a single real-time order starting at Version6.
