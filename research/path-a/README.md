# Path A comparison clients

These research clients make no requests without `--run`. Use only on a dedicated
Linux load client against disposable test sites. Never use a customer site or a
conformance box. They neither create a deployment nor authorize one. Keep all
input and output files private. Run from the repository root with Python 3.10+
and use the same checkout for every arm.

## Matched WordPress homepage windows (#3794)

Stage the private GET-only homepage probes from #3795. Check the actual build,
site origin, bootstrap SQL mode, schema and marker post, edge and database
placement, request gate, database and object cache settings, and connection
ceilings before running. Keep one dataset and use identical settings except
for the variable under test. Disable page caching, Hyperdrive result caching
and the object cache for the prefetch comparison. Verify that anonymous
requests are refused. Each origin must serve the `x-trial` probe with integer
`boot` (0 or 1), `served` (queries served from prefetch) and `n` (database calls).
A response also needs HTTP 200, at most 2 MiB of HTML, the post marker and
`wp-block-post-title`. No redirects are followed.

A private config file for the prefetch profile looks like this. Replace all
three origins with dedicated Workers under one verified subdomain. Use a
different config per deployment path.

```json
{
  "base": "https://base.example.workers.dev",
  "cold": "https://cold.example.workers.dev",
  "warm": "https://warm.example.workers.dev",
  "marker": "Hello world!"
}
```

The base arm disables prefetch. The cold arm starts prefetch on PHP boot. The
warm arm starts it on every PHP request. These are configuration names. The
cold and warm histograms inside each arm use the actual boot flag. A null
histogram means no such request was observed. For a placement pair replace
`cold` and `warm` with one `placed` origin, and for a transport pair replace
them with one `direct` origin. Both paired profiles require the same probe
contract. Verify the requested placement independently. A missing or unknown
`cf-placement` response cannot establish where the Worker ran. Do not open
database ingress to all addresses for a comparison.

```sh
python3 -IB research/path-a/compare.py --profile prefetch \
  --config "$CONFIG" --seed 23 --clients 1,10,50,100 --seconds 25 --pairs 3
```

Inspect the plan before adding `--run --token-file "$LOAD_FILE"`. Use the
same temporary load-only key on the selected arms, separate from any admin
credential. Supply it in a private regular file owned by the client user,
32 to 255 URL-safe characters. The client always sends an authenticated GET
to the root with no cache, and reuses each client's connection where possible.
The first JSON line holds the planned order. Each completed window emits one
line. The seed shuffles the first order independently at each client count.
Rotation balances all three positions in three passes, or alternates two arms
in paired profiles. Compare complete blocks at each concurrency. A paired
profile needs an even number of passes to balance first position exactly.

Latency uses nearest-rank p50, p95, p99 and maximum in milliseconds over all
valid requests including drain. Throughput counts only valid completions
within the timed interval. CPU samples cover the entire Linux client at
roughly one-second intervals through drain. Missing CPU data or a peak of
95% or above disqualifies the window. The first invalid response stops new
admissions and drains active requests. A base arm serving prefetched queries
also fails the prefetch run. An enabled arm with no observed prefetch use is
marked `prefetch_unobserved`. Retain such windows, but do not claim speedups
from an unobserved operation. Exit 1 stops further windows. Never pool a
partial block with full repetitions.

## Anonymous store replay (#3746)

The gated homepage probes cannot reproduce the older anonymous store control.
Use a separately verified disposable standalone Approach A store with the
matched fixture. Run once per transport on the same client. This adapter uses
the repository's current `latency_arm.measure`, target validator, six cells,
step timeout, and exact credential-free child environment. Its child imports
`tests/load/load.py` to call `products()` and `step()` with WooCommerce enabled
and setup, buyers, admins and cleanup disabled. This is a research replay,
outside any formal round.

```sh
python3 -IB research/path-a/store_replay.py --site "$SITE" --sub "$SUB" --out "$NEW_DIR"
```

Add `--run` only after checking the target. Use a fresh directory each time.
`latency.txt` uses the standard six-integer cell format. `evidence.jsonl`
holds per-cell status counts, answered HTTP latency including errors, client
CPU, and per-5xx UTC start time, status and correlation hash. The first
16 lowercase hexadecimal digits of SHA-256 of the ASCII CF-Ray response
header allow a private log join. Missing or malformed Ray IDs yield null.
The adapter does not export raw Ray IDs, response bodies, cookies or URLs.
The product discovery request precedes each measured step. A timeout or failed
child stops the remaining steps. A measured HTTP 429 or Worker 1102 stops
new requests and later steps. Exit 1 flags incomplete cells, any recorded
5xx, a quota stop or missing or saturated CPU evidence. Check 4xx and
transport failure counts separately even when exit is zero. No status or
correlation value by itself proves the cause of an error.

## Offline checks

```sh
python3 -IB research/path-a/compare_test.py
```

The tests exercise the real guest request loop with synthetic replies,
the full six-cell formatter, seeded schedules, target and private file
refusals, invalid responses, client saturation, drain and failure reporting.
They make no hosted performance claim.

## Staging the lean homepage probes

The stager adapts the experiment in #3795. It only writes files. It accepts
a newly built throwaway WordPress install with the lean engine, Approach A
and no WooCommerce. Use a fresh checkout of one recorded revision, with
no imported content or extra plugins. Work outside any existing deployment.
The default comparison embeds the site ZIP and empty OPcache ZIP as the control did.
There are no remote asset packs to upload. It does not measure a warmed
OPcache deployment or establish Workers for Platforms placement.

```sh
(
  set -e
  cd runtime
  npm ci --ignore-scripts --no-audit --no-fund
  PHP_ENGINE=lean bash prepare.sh
  PHP_ENGINE=lean ENGINE=a WOO=0 bash build.sh
)
THROWAWAY=1 python3 -IB research/path-a/stage.py \
  "$NEW_DIR" "$PREFIX" "$HD_ID" --sub "$SUB" --region azure:eastus --profile prefetch
for arm in base cold warm; do
  deploy/wr deploy --dry-run --config "$NEW_DIR/$arm.jsonc" || exit 1
done
python3 -IB research/path-a/compare.py --config "$NEW_DIR/client.json" --profile prefetch --seed 23
```

Use a new path outside the checkout for NEW_DIR. The stager links the
prepared runtime dependencies into it. Keep the checkout through teardown.
PREFIX starts with `pf-s4-` and ends with a fresh 4 to 37 character suffix.
SUB is the verified Workers subdomain label. HD_ID identifies a new,
cache-disabled Hyperdrive configuration attached to an isolated database.
No account or database credentials belong in the staging arguments.

For the placement pair use another prefix and directory, `--profile placement`,
and the arm names `base` and `placed`. Both disable prefetch. The base defaults
to no placement hint. Use `--control-region aws:us-east-1` for the previous
standalone setting. The requested region must differ. The allowed choices are
`none`, `aws:us-east-1`, `azure:eastus` and `azure:eastus2`. Confirm the
deployed placement and record the observed response locations independently.

### Remote site and OPcache packs

If the embedded build exceeds the upload limit, use a second clean checkout
of the same revision. Set PACK_TREE to its absolute path. Install the pinned
Wrangler under deploy/tools there. Use the repo's local D1 priming step,
which builds the final Hyperdrive drop-in after tracing. Keep ENGINE unset
during priming. Use another new directory for NEW_DIR.

```sh
(
  set -e
  cd "$PACK_TREE/runtime"
  npm ci --ignore-scripts --no-audit --no-fund
  unset ENGINE
  export PHP_ENGINE=lean OPCACHE_A=1 OPCACHE_REMOTE=1 SITE_REMOTE=1 WOO_ACTIVE=0 WOO=0 TRACE=1
  bash prepare.sh
  bash opcache-a.sh
  . ../deploy/lib/remote-packs.sh
  remote_pack_scripts
)
THROWAWAY=1 python3 -IB research/path-a/stage.py \
  "$NEW_DIR" "$PREFIX" "$HD_ID" --sub "$SUB" --region azure:eastus --profile prefetch \
  --packed-runtime "$PACK_TREE/runtime"
for arm in base cold warm; do
  deploy/wr deploy --dry-run --config "$NEW_DIR/$arm.toml" || exit 1
done
```

Use the generated TOML files in place of JSONC for all packed arms. Staging
checks pack lengths and SHA-256 digests, copies only indexed packs, and runs
the repo's remote asset guard on each config. Stop on any staging error.
The packs contain PHP source and bytecode. Keep the ASSETS binding and
Worker-first routing for `/_pf/*`. After deploy confirm an unauthenticated
GET to the actual `/_pf/<build-id>/site-hot.zip` returns 404 before load.
Record this build mode independently. Do not mix packed and embedded
arms or pool the two experiments.

### Hosted operation

Use only the accounts, resources and time window covered by the approved
change request. Check that every Worker name is absent on the intended account
before deploying. Inspect the rendered configs and dry-run output. Keep the
same build, schema, Hyperdrive binding, origin connection limit and SQL mode
on all arms. Use a disposable database user scoped to that one database.
The public request origin is bound to each exact Worker. The synthetic
WordPress site origin is shared across arms.

Create a private owner-only JSON file outside the checkout and staging tree
with independent, freshly generated `SPIKE_TOKEN` and `LOAD_KEY` values.
Use at least 32 random bytes encoded as hex for each. Keep the operator key
off the load client. Supply only the load key through the client's token file.
After authorization, review, the prerequisite checks and secret scan, deploy
each arm with the pinned wrapper and read its deployed version and settings
back. Use the following command for one arm at a time.

```sh
deploy/wr deploy --config "$NEW_DIR/$arm.jsonc" --secrets-file "$PRIVATE_SECRETS_JSON"
```

The private gate accepts an operator Bearer token only on POST /_install.
Install exactly once through base on an empty database. Require HTTP 200
and `{"installed":true}`. Verify the schema and post with independent SQL.
A prior installation or a failed install needs investigation before load.
Check that missing authorization and a load credential on the install path
return 404. The only load operation is GET / with the load Bearer token.
Verify the marker and `x-trial` with one request per arm before a full run.
Use the generated client.json and follow the window instructions above.
Never print the authorization headers, use a token on a command line or
upload credentials with the results. Record the windows, client resources,
flags and version IDs separately from any raw diagnostics.

Afterward remove only this trial's Workers, Hyperdrive configuration,
database resources and client. Check their absence and revoke temporary
credentials. Preserve the sanitized measurements and remove the staging
tree, including all secret files separately provisioned for this run.
