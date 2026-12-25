# Disposable checkout trial (#3828)

Use only a new b-dosql store on workers.dev with a disposable database,
no real customers, no payment or mail credentials, guest checkout, active
WooCommerce, no page cache or L2, and working cron alarms. The trial creates
orders, forces a primary restart and invokes WooCommerce's site-wide expired
draft cleanup. Never aim it at a shared store. The fixture refuses to start
when expired drafts are already present.

## Setup

1. Publish `woo-sink.mjs` as a separate Worker with the SQLite Durable Object
   class `WooLedger`, migration `new_sqlite_classes` and binding `LEDGER`.
   Bind a temporary secret `WOO_KEY`. Allow the store's HTTP bridge to call
   the sink host. Include no other test origin in that exception.
   For a sink on the same workers.dev account, add
   `global_fetch_strictly_public` to the store Worker compatibility flags
   before deployment. Keep the existing flags. Without this flag the fetch
   can fail with [error 1042](https://developers.cloudflare.com/workers/observability/errors/).
   This changes routing for all global fetch calls on the test Worker.
2. Install only `woo-fixture.php` from this directory as an MU plugin before
   building the private site. Supply PHP constants `PF_WOO_TEST=true`,
   `PF_WOO_ORIGIN` (store HTTPS origin), `PF_WOO_SINK` (sink HTTPS origin)
   and `PF_WOO_KEY` (the sink key) privately at runtime.

   From the repository root, run
   `python3 research/woo-trial-3828/stage.py /absolute/path/to/throwaway-checkout`
   once before building. This edits the checkout, copies the fixture and
   entry files and patches the HTTP bridge. Do not repeat those edits by
   hand. The patched `runtime/index/boot.mjs` writes the four constants to
   `wp-runtime.php` only when the store has the `WOO_KEY` secret. Use the
   store and sink HTTPS origins without paths for `SITE_ORIGIN` and
   `TRIAL_SINK`. Bind the same 64 lowercase hexadecimal characters as
   the secret on both Workers. Never deploy the staged tree to a production
   site.

   Keep the secret in the Worker bindings. Never embed a key
   in a package, tracked config or static asset.
3. Use the staged `runtime/woo-entry.js` for setup and the entire trial.
   In the store Worker config beside the entry, replace `main = "index.js"`
   with `main = "woo-entry.js"`. The entry and the HTTP bridge must share
   `runtime/woo-gate.mjs`. A second copy cannot see the kill marker.

   This example only illustrates the object and alarm hooks. Do not
   install it as a separate entry.

   ```js
   import site, { PhpRuntime as Runtime } from './index.js';
   import { gate, alarmWithKill } from './woo-gate.mjs';
   export { Pages } from './index.js';

   export class PhpRuntime extends Runtime {
   	instance = crypto.randomUUID();
   	trialIdentity() { return this.instance; }
   	trialAbort() { this.ctx.abort('trial restart'); }
   	alarm() { return alarmWithKill(() => this.ctx.abort(), () => super.alarm()); }
   }

   export default { ...site, ...gate(site) };
   ```

   The [staged entry](../../research/woo-trial-3828/woo-entry.js) passes
   authenticated setup requests to the store before applying the shopper gate.

   Send both HTTPS POST requests with the store `x-spike-token` header.
   Require HTTP 200 and parse the JSON string in `out` for each reply.

   - Call `/_install` with `x-admin-password` and no query. Require
     `installed` to be `true` or `"already"`.
   - Call `/_activate?plugin=woocommerce/woocommerce.php` exactly as
     written. Require both `active` and `installed` to be `true`.

   Stop on any other result. The [smoke test](../../research/woo-trial-3828/smoke.sh)
   also checks that an install without the token returns 404.

   This keeps the scheduled handlers. Disable static asset bypass. Bind
   `SPIKE_TOKEN`, `LOAD_KEY` and `WOO_KEY` separately. Both reservation
   controls require `FAULT_INJECT=sql-fail` on this disposable store.
4. Leave both `CRON_INTERVAL_MS` and `CRON_AS_ACTIONS` unset. Never invoke
   `/_runcron` during grading. The staged entry runs the inherited alarm
   inside `alarmWithKill`. In the staged HTTP bridge only, call
   `afterSinkResponse(url, res, ctx.env.TRIAL_SINK)` immediately after fetch.
   Both functions come from the same `woo-gate.mjs` module. Only the first
   acknowledged kill marker from this sink aborts the active alarm. Retain
   the kill log, the sink marker and the instance change together.
5. Use a private file (mode 0600) on a dedicated Linux client with fields
   `site`, `sink`, `admin_key`, `load_key`, `woo_key`. Use distinct HTTPS
   origins without trailing slashes. Each key is an independent 32-byte
   random secret encoded as lowercase hex. Transfer no provider credentials
   to the client. Verify a private run, an unauthenticated rejection and the
   configured account, cron and host before any load.

## Run

Start a fresh store for every case and client count. Without `--run` this
command emits only a workload plan.

```sh
python3 -IB tests/live/woo_checkout.py --mode plain --clients 1 \
  --config "$PRIVATE_CONFIG" \
  --verifier research/checkout-reconcile/reconcile.py --out "$NEW_RESULT" --run
```

The driver runs the verifier only in `plain`, `contention`, `lost`,
`reserve-get` and `reserve-post`, and only when both drain observations are
in budget. In `claimed`, `kill-before` and `kill-after` it does not run it,
though `--run` still requires the option. Those three modes are graded by the
driver's job status, attempt, effect and kill marker checks. At the end of the
observation they also require no order, the initial stock, no sink event other
than the trial job and kill markers, and no failed action except the killed one.

The fixture refuses to start a store that already has a failed action, of any
hook. The driver prints the hook names, keeps them in the result file as
`refused_hooks`, and creates nothing. Read the failed actions before you
destroy the store.

Every run lists each order once, in any status and with any line items. Only
the two draft controls are left out. An order with no item, or with another
product, fails the run. Each scheduler job of a graded run has one attempt.
The queue counts failed actions of every hook as `failed_actions`. The planned
failure of `retry` attempt 1 is the only one expected. A draft is expected
only with one line of one unit of the trial product. Any other draft fails the
run as an unreconciled order.

The result file also counts `canceled` actions by hook, as `canceled_actions`.
A canceled action does not fail the run, because normal unscheduling also
cancels actions. Action Scheduler also cancels an action that it cannot read,
so look at these counts in a result. A canceled email action does fail the run.

Set `PF_QUOTA_STOP` to the same initially absent marker path for all
clients on the host. A 402 or 429 stops the run, writes that marker and
exits 75. An existing marker prevents new requests. Requests already in
flight may still finish. Stop all other work on a provider quota alert.

Exercise `plain` at 1, 10, 50 and 100 clients. Use `contention` at 10,
50 and 100 to race twice as many shoppers as available units. Every shopper
adds exactly one unit before any submits. A single client has no concurrent
stock race. Use one client for each of `lost`, `reserve-get` and
`reserve-post`. The first drops a successful checkout response at the gate.
The others record a reservation before injecting a failed frame close.
Each records the independent inventory and external events before one
controlled retry with the same intent and cart. This is a fault experiment.
Any extra purchase, reservation, payment decision or notification fails
reconciliation. Do not automatically replay a failed run.

A reservation run expects one reservation. A retry that reaches checkout again
is expected to send a second one, and the run then fails by design, because
#3828 rejects duplicate remote effects. The result file keeps the events from
before the retry (`before_retry`) and after it (`events`).

The fixture observes the COD processing transition and the customer
processing email callback. It suppresses all outbound mail. A second
Worker records every arrival before acknowledging it. A trial job
explicitly schedules one replacement
before failing. A native cleanup job exercises one aged and one fresh
checkout draft. Check that the old draft disappears and the fresh draft
survives. Additional current checkout drafts are reported separately.
The primary restarts after submissions. Observe two matching inventory
and event samples five seconds apart within budget, including the restart.
This does not bound effects after the observation window.

Use the [amended grading rule](https://github.com/skyphusion-labs/pagefeather/issues/3828#issuecomment-8005254626).
The first post-submission inventory fixes the correctness limit at 15 minutes
plus 90 seconds per due action, capped at eight hours. Measure both samples
from the final submission. For a matching pair, `drain_ms` records the first
settled sample and `observed_ms` records the confirmation. A confirmation
exactly at the limit counts. A later one leaves correctness incomplete,
even when the first sample was early. Keep both times in the report.
The speed grade uses the first sample. A drain over ten minutes fails
speed even when reconciliation passes. Both grades must pass. Each store counts all
due and running actions, including competing setup work. Future actions
appear separately. The maximum email wait uses the scheduled and last
attempt times, or the current time for a pending email. Keep the per-leg
alarm log with `as_due`, `as_pending`, `as_actions`, oldest due age,
dead and skipped legs. In the staged cron query record seconds since the
minimum pending due UTC date on each leg, or zero if none. An absent
measurement is unknown. Keep this evidence separate from the client file.

Use one client and a separate store for each abandonment case. `claimed`
leaves a pending claim without starting the action. Expect recovery under
a new claim and one effect. `kill-before` and `kill-after` stop the primary
during the running job on either side of its effect. Observe each for
30 minutes after the first kill marker. Record status transitions, actual
attempt count and effects. A failed action with a lost effect still fails
the trial. Report a missing transition separately. Idle and busy stores
can both delay the cleaner past its five-minute timeout.

The driver measures host CPU over the checkout window using Linux
/proc/stat. A missing CPU sample is null. Keep client telemetry and logs
of unexplained failures separately. The result file is private even on
failure. Compare stock and orders independently against the database,
retain sanitized evidence and destroy both Workers, storage and client.
Record absence and token revocation.

## Offline checks

```sh
python3 -IB tests/live/woo_checkout_test.py
python3 -B research/checkout-reconcile/checks.py
node --test tests/live/woo-gate.test.mjs tests/live/woo-sink.test.mjs
php tests/live/woo-fixture.test.php
```

## Failed email diagnostics (#4319)

Only on the isolated b-dosql fixture, import `emailFailures` from
`woo-gate.mjs` alongside `gate`. Add this method to the private primary
subclass, keeping its existing SQLite namespace and the trial's other
methods and alarm handling.

```js
trialEmailFailures() { return emailFailures(this.ctx.storage.sql); }
```

Add `--email-diagnostics` to a fresh `--mode plain --clients 1` run.
The operator sends POST requests to `/diagnostics/email` on the exact
SITE_ORIGIN. Anonymous and load requests must return 404. Each read
uses the primary's default `wp_` tables without running PHP or claiming work.
A 503 means evidence is unavailable. This includes stores with more than
100 email actions. Empty groups do not establish that mail worked.

The driver records `email_diagnostics` just after checkout, again after
the inventory snapshot and before restart, after the identity changes
and at the end. Each group counts actions sharing the same categories.
These extra requests affect elapsed time. Keep this diagnostic run separate
from speed results. All grades reject either failed or canceled emails.
The queue reports the two counts separately.

For the pinned simple schedule, `full` means 147 and `prefix` means 47.
Compare the stored byte length (`sqlBytes`) with the JavaScript string
length (`jsLength`). SQLite text length (`sqlText`) stops at the first NUL
and normally reports `prefix` even for an intact schedule. The `simple`
shape checks the two serialized timestamps and four embedded NULs.
`truncated_at_nul` requires an exact match to the 47-byte prefix.
The `source` and `data` fields identify the effective argument column and
JSON shape. Both arrays and objects can decode to associative arrays in PHP.
The `processing` event identifies a status transition that can trigger mail.

The fixture records a fixed fetch category after Action Scheduler clears
the corrupt action's logs. A later direct PHP read supplies `phpBytes` and
`phpArgs` only for that cancellation. It cannot prove what the first fetch
saw. A `no_failure_hook` marker means the cancellation hook ran without a
recorded fetch exception in that request. An absent marker is `unobserved`.
Reasons use English patterns from the latest 20 action log entries. Keep
raw logs, schedules, arguments and exceptions out of the report.
