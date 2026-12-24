# Path A comparison clients

These research clients make no requests without `--run`. Run the load clients
on a dedicated Linux machine against disposable sites. Run the one-time
installer only on the operator machine. Never use a customer site or a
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
admissions and drains active requests.

`sent` is `valid` plus `failed`. A failed request is not repeated. A row with
`error: transport` also has `phase` (`connect`, `tls`, `send`, `headers` or
`body`), `reason`, and `ms`. No text of the error, address or URL is written.
The reasons are:

| `reason` | What the client saw |
| --- | --- |
| `timeout` | A socket operation passed the client's own limit (`timeout_s` in the plan line, 30) |
| `connect` | No TCP connection: name, refusal, unreachable or the system's own time limit |
| `tls` | The TLS handshake failed |
| `reset` | The connection was reset or the pipe broke |
| `closed_early` | The connection closed before the reply, or before the body was whole |
| `bad_http` | A reply that is not valid HTTP |
| `other` | Anything else. It is counted the same way |

The limit is for each socket operation, so `ms` of a `timeout` row is at
least that long. A reason says what the client saw, not which side caused it.

In the prefetch profile, `boot_hits` and `nonboot_hits` count valid requests
that served at least one prefetched query in each phase. Any hit fails the
base arm. On either enabled arm, if a window contains PHP boots, at least
one boot must have a hit. Only the warm arm may have non-boot hits, and it
must have at least one if it serves any non-boot requests. A cold arm with
no boots and no hits stays usable with `prefetch_unobserved`. Keep that
window, but do not claim a speedup from an unobserved operation. Exit 1
stops further windows. Never pool a partial block with full repetitions.

### Stage times (#4353)

`stage.py` adds these to `x-trial`, on every arm, and `compare.py` saves one
record per valid request in `requests` of each window line. Times are in ms.

| Field | What it is |
| --- | --- |
| `depth` | Runs in the isolate at arrival, waiting or running |
| `lockMs` | Wait in the PHP queue |
| `bootMs` | PHP boot wait |
| `phpMs` | PHP, database waits included |
| `dbMs`, `dbConnMs` | Statements, and the connects to Hyperdrive |
| `dbWaitMax` | The slowest statement |
| `wallMs` | The run from its grant, boot included |
| `iso` | Isolate id |

`ms - lockMs - wallMs` is the time outside the queue and the run: network,
dispatch, isolate start and the reply. The clock of a Worker moves only at
I/O, so these are wait times and not CPU times. A wait for a pooled origin
connection has no field of its own.

Staging sets `DB_CLOCK_TICK=on` and keeps Worker logs at sample rate 1. A
request that fails or reaches the client limit returns no stage times, so
read its Worker log lines. The added code is in the staged copy only.

The harness gives the runtime a new `Request`, so the runtime does not see
the signal of the client's request. The log lines for a client that left do
not appear in this trial. This is left as it is, so that the arms stay
comparable with earlier runs.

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

### Isolated Workers for Platforms prefetch comparison

Use `wfp.py` only for the disposable research arms. The production WfP
renderer still refuses boot prefetch. Reserve a new empty dispatch namespace
named with a `pf-s4-` prefix, a new private KV namespace and three unused
dispatcher names. Keep this trial separate from standalone placement tests.
Use the same verified packed runtime build for all three arms.

```sh
THROWAWAY=1 python3 -IB research/path-a/wfp.py "$NEW_DIR" "$PREFIX" "$HD_ID" \
  --sub "$SUB" --namespace "$NS" --kv "$KV_ID" --packed-runtime "$PACK_TREE/runtime"
for arm in base cold warm; do
  deploy/wr deploy --dry-run --dispatch-namespace "$NS" --config "$NEW_DIR/$arm.toml" || exit 1
  deploy/wr deploy --dry-run --config "$NEW_DIR/$arm-dispatcher.jsonc" || exit 1
done
```

Review the rendered files. The guest scripts `site-base`, `site-cold` and
`site-warm` have no placement hint or public route. Each public dispatcher
uses the repository dispatcher with only SITES and DISPATCHER bindings.
The KV bulk file `site-map.json` maps each exact public hostname to one
guest with outbound routing disabled. The guest gate checks that origin.
A dry run cannot verify hosting or resource isolation.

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
back. For standalone arms use the following command one arm at a time.

```sh
deploy/wr deploy --config "$NEW_DIR/$arm.jsonc" --secrets-file "$PRIVATE_SECRETS_JSON"
```

For WfP use the following commands for each arm. Keep the two secrets
on the guest only. Confirm the isolated namespace and private KV ID before
any write. After all uploads, import `site-map.json` into that KV with
the KV bulk API and verify each record. Verify that anonymous access and
direct pack access return 404 on all three dispatchers. Also require positive
authenticated checks after setup so a missing mapping cannot pass as a
working gate. Record dispatcher and guest versions separately. At teardown,
also remove and verify the absence of the dispatchers, guest scripts,
trial map and both private namespaces.

```sh
deploy/wr deploy --dispatch-namespace "$NS" --config "$NEW_DIR/$arm.toml" \
  --secrets-file "$PRIVATE_SECRETS_JSON"
deploy/wr deploy --config "$NEW_DIR/$arm-dispatcher.jsonc"
```

### One-time setup (#4312)

Verify independently that the database is empty. Only the base arm accepts
an operator Bearer token on POST `/_install`. Check that missing authorization
and a load credential on the install path both return 404. Store the operator
key alone in a private owner-only file outside the stage. On the operator
machine, supply the exact base origin you verified during deployment.

```sh
python3 -IB research/path-a/install_once.py "$NEW_DIR" "$BASE_ORIGIN" \
  --operator-key-file "$OPERATOR_KEY_FILE" --run
```

The client compares the origin with the staged `setup-origin`, creates
`setup.jsonl` exclusively and records `started` before sending one POST.
Preserve that file separately from the timed windows. The client refuses
another attempt in this directory even if the first reply was lost. This
guard is local to the original directory. Do not delete the record, restage
the same database or retry manually. A lone `started` record means the
outcome is unknown.

Require HTTP 200 with `{"installed":true}` and independent SQL checks of
the schema, site URLs, user and published marker post. Stop on any other
outcome and inspect the database without repeating setup. HTTP 502 can
follow a committed write. The gate returns only `installed:false` and a
fixed reason for setup failures.

| Reason | Observation |
| --- | --- |
| `already_installed`, `password_not_set` | Existing installation or unchanged admin password |
| `install_refused` | Installer reported false |
| `invalid_envelope`, `invalid_output`, `unexpected_result` | Unreadable outer response, malformed inner JSON or unexpected install fields |
| `upstream_reported_installed` | Runtime returned a non-200 status with a completed or existing installation in its report |
| `upstream_status` | Other non-200 runtime response |
| `no_reply`, `unexpected_reply` | The gate or client lost the reply, or the client could not validate it |

The only load operation is GET / with the load Bearer token.
Verify the marker and `x-trial` with one request per arm before a full run.
Use the generated client.json and follow the window instructions above.
Never print the authorization headers, use a token on a command line or
upload credentials with the results. Record the windows, client resources,
flags and version IDs separately from any raw diagnostics.

Afterward remove only this trial's Workers, Hyperdrive configuration,
database resources and client. Check their absence and revoke temporary
credentials. Preserve the sanitized measurements and remove the staging
tree, including all secret files separately provisioned for this run.
