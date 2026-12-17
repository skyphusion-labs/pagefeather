# Pagefeather on Azion Functions

Can Azion Functions run Pagefeather with durable SQLite or MySQL storage?
The first check tests the PHP engine and HTML delivery on the default Azion
hostname. [Change request #2788](https://github.com/skyphusion-labs/pagefeather/issues/2788)

The script creates a Function, Application, Deployment, and Workload for one
probe. It builds explicit versions, activates a Release, polls until the
matching artifact responds, and removes the resources in reverse order. It
checks removal through the provider API. The account uses Azion API v6,
which the Azion Terraform provider does not support.
[Azion deploy model](https://www.azion.com/en/documentation/fundamentals/deploy-model/)

## Run the runtime gate

Use an existing test account with an Azion API v6 token. Install Python 3,
Node.js, and the dependencies locked in `runtime/package-lock.json`.
Create a private scratch directory for the bundles and resource records.

```sh
scratch=$(mktemp -d)
mkdir "$scratch/jspi" "$scratch/asyncify"
bash research/azion-edge/bundle-engine.sh jspi "$scratch/jspi"
python3 -I research/azion-edge/probe.py TOKEN_FILE "$scratch/jspi.json" \
  --engine-bundle "$scratch/jspi/worker.mjs"
```

The control requires Wasm to return 42, verifies probe authentication, and
checks the HTML response. The engine gate expects PHP 8.3.36 to send a message
to an asynchronous JavaScript callback and return `8.3.36:echo-ok`. The script
checks the revision on each response. Keep the resource record if teardown
fails. Repeat the same command with `--cleanup-only` to retry removal.

Try the `asyncify` bundle with its own resource record if the host lacks JSPI.
This uses the upstream PHP 8.3 build from the pinned npm package. Both builds
check the Wasm digest before compilation. A local Node.js 26.15.0 control ran
the generated bundles. Each returned `8.3.36:echo-ok`, including Asyncify
with both JSPI APIs disabled. A changed asset failed the digest check.

## Site checks

After a hosted PHP pass, use dedicated synthetic fixtures for the four cases.

| Workload | SQLite | MySQL |
| --- | --- | --- |
| WordPress | Sign in, publish a post, and read it and an uploaded image back after a fresh invocation. | Same checks using a dedicated MySQL schema through the existing HTTPS relay pattern. |
| WooCommerce | Read a product, add it to a cart, place a synthetic offline order, and confirm the committed order and item from a separate request. | Same checks through the MySQL relay. |

Azion SQL uses a writable primary and read replicas. Verify the transaction
boundary and read-after-write behavior before using it for site state. The
Azion runtime does not expose low-level TCP sockets. The existing
[FastEdge research](../wasi-edge/README.md) documents the HTTPS relay pattern
for MySQL.
[Azion SQL Database](https://www.azion.com/en/documentation/products/store/sql-database/)
[Azion Runtime](https://www.azion.com/en/documentation/devtools/runtime/how-it-works/)
