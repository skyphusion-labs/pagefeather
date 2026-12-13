# Background jobs on Bunny

Design review, 2026-12-13. Keep PHP and job execution in the site's Bunny
Edge Script. Let an external scheduler tell the script when to check for
work. Keep job state in the site's database. Upstash QStash is the first
managed integration to test. An operator can also supply an HTTPS scheduler.
The public Bunny docs did not identify a native scheduler, queue consumer, or
per-object alarm that covers these uses. [Bunny documentation index](https://bunny.net/docs/llms.txt)

| Current function | Bunny design |
| --- | --- |
| Cron Trigger wakes the MySQL site's cron object, and dispatcher cron starts SQLite snapshots. | A per-site schedule calls an authenticated `POST /_jobs/tick`, initially once a minute. SQLite snapshots use a separate daily schedule and credential. Managed MySQL keeps the database provider's backup path. [Cron trigger](../../runtime/a-cron.mjs), [Snapshot schedule](../../deploy/wfp/README.md#the-scheduled-snapshot-533), [QStash schedules](https://upstash.com/docs/qstash/features/schedules) |
| Durable Object alarm runs bounded WP-Cron and Action Scheduler, including deferred WooCommerce email. It wakes early for urgent work and recovers missing alarms. | The periodic tick reads due work even when the site is idle. Store the next due time in the database. Add a delayed or immediate HTTP wake for new orders and remaining work. The next periodic tick catches a missed wake. Preserve the bounded PHP runner and idle checks. [Cron leg](../../runtime/index/cron.mjs), [Alarm policy](../../runtime/alarm-arm.mjs), [QStash delayed delivery](https://upstash.com/docs/qstash/features/delay) |
| Workers Queue hands off mail for retry and dead-letter handling. The alarm can also drain the durable mail retry store. | Use a private per-site SQL mail outbox. Each row carries the payload, stable message ID, due time, lease, attempts, and outcome. Deliver through the configured mail API and keep exhausted items for operator review. Send QStash only a wake signal. Its dead-letter queue tells us about failed HTTP delivery. The outbox tells us about failed mail. [Current mail consumer](../../runtime/index/email.mjs), [QStash dead-letter delivery](https://upstash.com/docs/qstash/features/dlq) |
| Durable Object alarm coalesces page purges and retries rejected purges. | Enable this work when Bunny guest HTML caching ships. Persist the latest requested purge generation and retry time. A delayed wake sends the due purge, and an older successful purge cannot clear a newer request. [Current purge policy](../../runtime/purge-state.mjs), [Bunny purge API guide](https://bunny.net/docs/cdn/purge-cache) |

## Tick and retry contract

- Route the exact POST to a dedicated handler before normal WordPress routing.
  Return uncached status, verify the configured destination and raw request
  body with the QStash receiver, and support a separate per-site credential for
  an operator-run scheduler. The request can ask the site to check for work.
  The database chooses which work to run. [QStash signature verification](https://upstash.com/docs/qstash/howto/signature)
- Read due WP-Cron and Action Scheduler work from their existing tables and
  options. Keep `DISABLE_WP_CRON` and the Action Scheduler request-runner block
  enabled. Adapt the bounded runner to the Bunny PHP lock and SQL request
  lifecycle. Apply the import and move holds. Check new WooCommerce emails
  promptly while still making progress on old jobs and ordinary WP-Cron hooks.
  Idle checks should avoid booting PHP. [Idle gate](../../runtime/cron-idle.mjs), [Runner guard](../../runtime/php/action-scheduler-alarm-only.php)
- Claim a short per-site runner lease with one conditional write against the
  database primary. Store an owner and generation. Guard lease renewals and
  job completion with the current owner. Keep the PHP lock inside each isolate.
  A scheduler timeout alone does not establish that the previous PHP request
  stopped. Verify termination and expiry behavior on Bunny before automatically
  reclaiming arbitrary PHP executions. Reconcile ambiguous runs and avoid
  clearing all Action Scheduler claims across isolates. [Bunny Database client](https://bunny.net/docs/database/tools/database-client)
- Write mail to the database before acknowledging handoff. Join the originating
  transaction where available. Verify ordering on split-transaction paths and
  replay with the same stable mail ID. Claim a due outbox row atomically, use
  the same provider idempotency key on every retry, and record the provider's
  result before completing it. If delivery is uncertain after the provider's
  dedupe window, leave it for reconciliation. Plugin hooks can have effects
  outside the database and need their own replay rules. [At-least-once delivery](https://upstash.com/docs/qstash/features/at-least-once), [Example mail idempotency window](https://resend.com/changelog/idempotency-keys)
- Budget elapsed time, Wasm memory, and outbound calls per invocation. Check
  the budget before starting another job. Report the oldest due work, last
  successful tick, retry count, and latest snapshot from an independent monitor.
  Keep credentials, recipients, and message bodies out of operational logs.
  [Bunny limits](https://bunny.net/docs/scripting/limits)

## Implementation order

1. **Prove the tick on both databases.** Add one authenticated route and a
   narrow SQL lease. Test concurrent deliveries from two locations and cold
   restarts. Schedule a WordPress post and a WooCommerce action and verify that
   both run on a site with zero visitor traffic. Verify that invalid signatures
   and import holds keep PHP work from starting. Test missed and duplicate ticks.
2. **Add the managed wake and mail outbox.** Use QStash for the periodic tick
   and prompt wake after a committed order. Verify that a new order's email
   is delivered within the existing 30-second smoke-test window even with a
   backlog. This is a proposed release check. Inject a send failure and a crash
   after provider acceptance to test retry, duplicate suppression, and recovery.
   If the fast wake cannot be sent, leave work due for the next regular tick.
3. **Add the daily SQLite snapshot and readback.** Use a consistent database
   export, write it to private Bunny Storage, and restore it into a fresh
   fixture. Keep the daily snapshot schedule independent of the minute runner.
   Pause the schedule on teardown and verify the snapshot's retention policy.
4. **Package and measure.** Create or import the operator's schedule through
   the same install/update/remove workflow as the site. Keep the schedule ID
   in the deployment ledger. A one-minute schedule makes 1,440 deliveries per
   day and 43,200 per 30-day month per site before retries and fast wakes. That
   exceeds QStash's published free limit of 1,000 messages per day. At its
   usage-based rate, the periodic messages alone cost about $0.43 per site per
   30-day month, before Bunny usage. Measure idle SQL cost and wake delay
   before choosing a fleet cadence. Azure Logic Apps
   Consumption is an alternative for operators already deploying Azure MySQL.
   Keep missed-run recovery in the site database on either scheduler.
   [QStash Terraform resource](https://upstash.com/docs/devops/terraform/resources/upstash_qstash_schedule), [QStash pricing](https://upstash.com/pricing/qstash), [Azure Recurrence](https://learn.microsoft.com/azure/connectors/connectors-native-recurrence)

## Signed delivery probe

The 2026-12-13 probe uses a disposable US East QStash schedule and a Bunny
Edge Script with a Bunny Database in New York. It sends synthetic job names
only. The script uses QStash's `Receiver` at version 2.9.0 to verify the raw
body and exact destination. It writes receipt and completion rows in one
SQLite transaction. A unique logical job key keeps repeated scheduled
deliveries from recording extra completions. The workstation reads the
results directly from Bunny Database. [Signature verification](https://upstash.com/docs/qstash/howto/signature)

The delayed test message returns HTTP 503 on its first delivery and HTTP 204
on a successful retry. The two-minute schedule sends the same synthetic job
on each tick. Unsigned and invalid signatures are sent directly as controls
and must produce no receipt rows. This probe exercises transport and durable
completion. PHP, WooCommerce, and recovery of an interrupted PHP runner are
the next implementation checks. [QStash delivery and retries](https://upstash.com/docs/qstash/features/retry)

Two signed ticks recorded one logical completion. The delayed message
returned HTTP 503 on attempt 0 and HTTP 204 on attempt 1. Both signature
controls returned HTTP 401 and left the database empty. Teardown readback
confirmed the schedule, script, Pull Zone, and database were deleted. The
deployed probe source SHA-256 was
`081a3a1b02ca898cf3e37fe960f4eae5aa4da120f426b0e69d47f09b2e711712`.

## WordPress cron wiring

The Bunny adapter enables `POST /_jobs/tick` on a WordPress SQLite site when
`QSTASH_CURRENT_SIGNING_KEY` and `QSTASH_NEXT_SIGNING_KEY` are both set as
Edge Script secrets. Schedule a signed JSON message with `job` set to
`wp-cron` at the site's exact HTTPS `/_jobs/tick` URL. Use the WordPress
Pull Zone cache settings from the [cache smoke handoff](HANDOFF.md#verify-the-wordpress-cache-policy).
The QStash publishing token stays with the operator. [QStash schedules](https://upstash.com/docs/qstash/features/schedules)

Each tick runs at most one due WP-Cron event and returns its count. The
runner takes the isolate's PHP lock and a SQLite claim with a unique owner.
A completed run releases its own claim. A run whose outcome is uncertain
leaves the claim in `_pagefeather_cron_claim` for review. The next signed
tick reports HTTP 503 while the row exists. Before clearing the row, verify
that the original execution has stopped and reconcile the event and its
side effects. The direct `wp-cron.php` route is blocked while the signed
runner is enabled.

This first runner covers WP-Cron on Bunny SQLite. The Action Scheduler
runner, mail outbox, MySQL claim implementation, and automated schedule
provisioning are separate steps in the design.

On a disposable WordPress 7.1.5 SQLite site, the unsigned request returned
401 and the direct cron URL returned 404. A real QStash tick published the
scheduled post while the workstation polled the database. The claim was
released. The deployed script SHA-256 was
`16adeaf4f56bd86fe4b17ae12c30a77e4439ad25dadda809633f1a3e5b513293`.
