# Checkout cache experiment

This experiment asks whether switching the persistent object cache from Workers KV to Upstash Redis changes WooCommerce cart and checkout time on approach A with Azure MySQL through Hyperdrive. The [preliminary measurements](https://github.com/skyphusion-labs/pagefeather/pull/2870) used one KV run followed by one Redis run on the same store. Each run placed four orders. The order of the runs and the small sample limit the comparison.

[adapter.patch](adapter.patch) contains the runtime changes used in those measurements. Redis uses the same selected object-cache groups as KV. The patch adds token-gated cache counters and a request header that clears the in-isolate object cache. [bench.py](bench.py) contains the Store API checkout and query driver. [bench.sh](bench.sh) loads credentials from the test site's Terraform workspace and resolves the site's `workers.dev` URL. The launcher refuses the production account. Use a disposable test site because the driver changes store settings, creates products, and places orders.

> **Historical (pagefeather#3357).** `adapter.patch` is the measurement-only patch used for these runs. Do not apply it to a deployed site: it builds un-namespaced cache keys (every site sharing one KV namespace or one Redis database reads and writes the same keys) and it carries test hooks (`x-pf-test-clear-local-cache`, `x-pf-test-cache`) that a request header can trigger. The Redis backend now lives in `runtime/index/redis-object-cache.mjs`, behind `OBJECT_CACHE_BACKEND=redis`, with a per-site namespace; see `runtime/README.md`. The numbers below stay valid as measurements of the patched code at that date.


## Prepare the measured revision

From this repository, set `bench` to the directory with these artifacts. Set `checkout` to a new directory for the measured code.

```sh
bench="$PWD/research/checkout-cache"
git worktree add --detach "$checkout" 6e0a6ff14fe4cc206f917d28bd2854cb961217a5
git -C "$checkout" apply --check "$bench/adapter.patch"
git -C "$checkout" apply "$bench/adapter.patch"
```

Use Workers Paid and a dedicated Azure Database for MySQL Flexible Server in East US (the measured server used the B1ms tier). Use the standard [site deploy script](../../deploy/deploy.sh) from the measured checkout, with the Azure database connection settings and the test account's `CLOUDFLARE_API_TOKEN`. The KV arm used these settings.

```sh
NAME="$site" VARIANT=a WOO_ACTIVE=1 MYSQL=external HYPERDRIVE_PROVIDER=azure \
  PLACEMENT=azure:eastus A_CRON=0 OBSERVABILITY=0 PURGE_BUDGET_BIND=0 \
  OBJECT_CACHE_L2=1 OBJECT_CACHE_VERSIONS=0 BENCH=0 OPCACHE_A=1 \
  INSTALL_WAIT_S=240 ./deploy/deploy.sh
```

Provide the Azure MySQL CA as a Hyperdrive certificate and set `TF_VAR_mysql_ca_certificate_id` to its ID. Set `TF_VAR_mysql_sslmode=VERIFY_IDENTITY`. Check that Hyperdrive query caching is off and that the generated Worker configuration sets `OBJECT_CACHE_GROUPS = "theme_json"` and `OBJECT_CACHE_TTL = "10"`. The measured Wrangler version was 4.107.0.

## Run KV

Change to a new scratch directory. Keep it for both runs so they use the same product fixture.

```sh
bash "$bench/bench.sh" kv "$checkout" "$site" > kv.jsonl
```

The KV run enables cash on delivery and seeds five synthetic products. Both runs sample the home and product pages, run three sets of 49 timed SQL statements, and submit four checkouts. The driver reads each order back through the admin REST API and checks the payment method, product, quantity, and order status.

## Run Redis

Create a disposable Upstash Redis database. The measured database used the global plan with `us-east-1` as its primary region. In the measured checkout, copy `runtime/wrangler.deploy.$site.toml` alongside the original. Remove the `[[kv_namespaces]]` entry whose binding is `OC_KV` and add `OBJECT_CACHE_BACKEND = "redis"` under `[vars]`. Keep the Hyperdrive binding and the other settings.

Supply `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` through a private JSON secrets file. Deploy the copied configuration with the measured checkout's `deploy/wr deploy --config "$redis_config" --secrets-file "$redis_secrets"`. Run the driver in the same scratch directory after the new version becomes active.

```sh
bash "$bench/bench.sh" redis "$checkout" "$site" > redis.jsonl
```

Keep the raw logs in the scratch directory. Remove synthetic order IDs and isolate identifiers before sharing logs. After the run, destroy the disposable Worker stack, Azure server, and Upstash database.

## Compare checkout under load

Pin both arms to the same commit. Set `BENCH_SHA` to the full commit SHA when using a newer revision. Apply the adapter to that checkout and verify that both Worker versions use the same code, Hyperdrive configuration and selected cache groups.

Seed the fixture once with `BENCH_SEED_ONLY=1`. Alternate backend order across pairs of blocks, such as KV, Redis, Redis, KV. Allow the Worker deployment to settle before running another block. Use these settings with the launcher for each block:

- `BENCH_CHECKOUT_ONLY=1` measures just WooCommerce cart and checkout requests.
- `BENCH_BLOCK` labels the block in the output.
- `BENCH_CHECKOUT_MODE=serial` uses one shopper at a time. `concurrent` uses four separate shopper sessions.
- `BENCH_CHECKOUT_WARMUPS=4` runs four unmeasured checkouts before the sample.
- `BENCH_CHECKOUT_SAMPLES=20` runs 20 measured checkouts per block and mode.

Run both modes for both cache backends. The driver checks the active backend before measuring and verifies each order after the timed requests. The sample records each cart step, checkout submission, total time, and per-request cache and database counters. Use a dedicated Redis database with only `theme_json` cached for this adapter. The load sample omits order and isolate IDs.
