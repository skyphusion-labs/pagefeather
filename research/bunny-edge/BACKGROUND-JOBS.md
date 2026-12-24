# Background jobs on Bunny

Design review, 2026-12-13. Keep PHP and job execution in the site's Bunny
Edge Script. Let an external scheduler tell the script when to check for
work. Keep job state in the site's database. Upstash QStash is the first
managed integration to test. An operator can also supply an HTTPS scheduler.
The public Bunny docs did not identify a native scheduler, queue consumer, or
per-object alarm that covers these uses. [Bunny documentation index](https://bunny.net/docs/llms.txt)

| Current function | Bunny design |
| --- | --- |
| Cron Trigger wakes the MySQL site's cron object, and dispatcher cron starts SQLite snapshots. | A per-site schedule calls an authenticated `POST /_jobs/tick`, every two minutes by default. SQLite snapshots use a separate daily schedule. Managed MySQL keeps the database provider's backup path. [Cron trigger](../../runtime/a-cron.mjs), [Snapshot schedule](../../deploy/wfp/README.md#the-scheduled-snapshot-533), [QStash schedules](https://upstash.com/docs/qstash/features/schedules) |
| Durable Object alarm runs bounded WP-Cron and Action Scheduler, including deferred WooCommerce email. It wakes early for urgent work and recovers missing alarms. | The periodic tick reads due work from SQL and skips PHP when no WordPress work is due. The site cannot ask for an early tick, so due work waits for the next one: up to 2 minutes at the default schedule. [Cron leg](../../runtime/index/cron.mjs), [Alarm policy](../../runtime/alarm-arm.mjs), [QStash delayed delivery](https://upstash.com/docs/qstash/features/delay) |
| Workers Queue hands off mail for retry and dead-letter handling. The alarm can also drain the durable mail retry store. | Use a private per-site SQL mail outbox. Each row carries the payload, stable message ID, due time, attempts, and outcome. The SQL claim allows one runner to drain the outbox at a time. Deliver through the configured mail API and keep exhausted items for operator review. Send QStash only a wake signal. Its dead-letter queue tells us about failed HTTP delivery. The outbox tells us about failed mail. [Current mail consumer](../../runtime/index/email.mjs), [QStash dead-letter delivery](https://upstash.com/docs/qstash/features/dlq) |
| Durable Object alarm coalesces page purges and retries rejected purges. | Enable this work when Bunny guest HTML caching ships. Persist the latest requested purge generation and retry time. A delayed wake sends the due purge, and an older successful purge cannot clear a newer request. [Current purge policy](../../runtime/purge-state.mjs), [Bunny purge API guide](https://bunny.net/docs/cdn/purge-cache) |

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

## Deploy and monitor

The [disposable installer](HANDOFF.md#automated-mysql-example) sets the two QStash signing keys and
registers the periodic tick for either `--sqlite` or the Azure MySQL fixture.
Pass `--qstash-token-file FILE`. The default `--cron '*/2 * * * *'` sends 720
periodic requests each day, plus retries. The installer does not give the
QStash API token to the site. That token can create, read, and delete every
schedule in your Upstash account. The token stays with you, and the site gets
only the two signing keys and the region. Use a dedicated QStash instance or
token for the site when available. [QStash pricing](https://upstash.com/pricing/qstash)

### A site that an older release installed

Releases before this change also stored your QStash API token in the site
secret `QSTASH_WAKE_TOKEN`. Run `bunny update` on that site. It deletes the
secret, reads back that it is gone, and removes the copy in `site.env`. If it
cannot delete the secret, it fails before it switches the release. Run it
again. Then rotate the QStash token, because the old site held it.

If `bunny update` cannot run on that site, or it is refused, rotate the token
now. Do not wait for the update.

To rotate, open **Reset Token** in Upstash and finish with **Rotate Tokens**.
The first button, **Reset...**, only shows the next token, and the old token
keeps working. The immediate reset of their Developer API (`rotate-token`) also
ends the old token. See [Reset Token](https://upstash.com/docs/qstash/howto/reset-token).
Prove it: run `bunny-jobs check` (below) with the old token in `QSTASH_TOKEN`.
The refusal is exactly this line:

```text
error: QStash schedule read returned HTTP 401
```

Any other result is not the proof. The check also exits nonzero for a stale
heartbeat or a missing schedule, and then the token was accepted. The status
401 has not been measured here. Then set the new token and run the check
again.

Later `bunny update` and `bunny-jobs` commands need the new token. You do not
rotate again after the update. Until an update removes the old entry, a 0.7.2
site only loses its early wake: it logs `cron-wake-failed`, and due work waits
for the next tick. If you replace the signing keys too, the site's copies of
the old keys no longer verify a tick.

The packaged CLI can reconcile schedules on an installed example using its
private `run.json` ledger. Set `QSTASH_TOKEN` through your local secret store.
Set `BUNNY_PROBE_TOKEN` to the site's probe secret for `check`. Run that check
from an independent monitor. It exits nonzero for a missing schedule, a stale
heartbeat, a stale or missing successful QStash delivery, a stuck claim,
overdue or exhausted mail, or a missing or stale configured snapshot. The default heartbeat threshold is 900 seconds. The first check can
fail until the scheduler records a successful tick and any configured backup.

```sh
npx pagefeather@0.7.2 bunny-jobs start --ledger /path/to/run.json
npx pagefeather@0.7.2 bunny-jobs check --ledger /path/to/run.json --max-age-seconds 900
npx pagefeather@0.7.2 bunny-jobs stop --ledger /path/to/run.json
```

The signed `POST /_jobs/tick` verifies the request body and destination.
It runs up to two due Action Scheduler actions and one due WP-Cron event.
WooCommerce mail gets priority in the first action slot. The runner sends at
most one outbox message per tick. Checkout does not wake the site early.
Its mail and deferred work wait for the next scheduled tick: up to the
schedule period, which is 2 minutes by default. Because the outbox sends one
message per tick, queued mail leaves at most one message per period (720 a day
at the default). A shorter `--cron` period shortens the wait and sends more
requests. The signed runner disables the direct `wp-cron.php`
route. [QStash delivery logs](https://upstash.com/docs/qstash/api-reference/logs/list-logs)

A completed run releases its SQL claim. When the outcome is uncertain, the
claim persists and signed ticks return HTTP 503. Pause delivery and confirm
that the PHP invocation has stopped. Reconcile its Action Scheduler claim,
WP-Cron changes, and pending mail before deleting the corresponding owner row
from `_pagefeather_cron_claim`. Match the specific owner when deleting.
Automatic expiry could start a second copy of a PHP action whose outcome is
unknown.

## Mail

Pass `--resend-token-file FILE --mail-from ADDRESS` to enable the durable
outbox. The sender must be verified by the provider. Use `--mail-allowed-to`
with a test recipient when running a fixture. The outbox stores the message
before accepting the PHP handoff. Retries use the same provider idempotency
key. A successful send clears the stored payload. The runner marks permanent
failures, seven failed attempts, or a delivery beyond the retry window for
operator review. Attachments and CC/BCC are unsupported. The encoded message
limit is 60,000 bytes. [Resend idempotency keys](https://resend.com/changelog/idempotency-keys)

## SQLite snapshots

Pass `--snapshot` with `--sqlite` to schedule one daily logical backup at
07:17 UTC. The signed `POST /_jobs/snapshot` writes a gzip-compressed SQL dump
to the private Storage Zone's `_snapshots/` prefix. The adapter reads the
object back and verifies its size and SHA-256 before recording completion.
Use the Storage Zone credentials to download the object and restore it into
an empty SQLite database. Keep the SQL dump private because it contains site
data. Set a retention policy for your zone. MySQL backup and restore use the
database provider's tools.

The SQLite path is bounded to 40 ordinary tables, 500 rows and 200,000 dump
bytes per table, and 6 MiB of total SQL. A site that exceeds those limits
gets a failed snapshot and an aging heartbeat instead of an incomplete
backup. Restore includes application data and SQLite sequence counters.
A cron claim for the exporting invocation never becomes live on restore.

## Measured checks

On a disposable WordPress 7.1.5 SQLite site, the unsigned request returned
401 and the direct cron URL returned 404. A real QStash tick published the
scheduled post while the workstation polled the database. The claim was
released. The deployed script SHA-256 was
`16adeaf4f56bd86fe4b17ae12c30a77e4439ad25dadda809633f1a3e5b513293`.

A disposable WooCommerce 11.2.1 checkout on SQLite created one on-hold
order. The workstation polled only the database after checkout. The fast
wake completed two actions and the outbox recorded one delivery to a
synthetic HTTPS receiver. The workstation saw the delivery 21.1 seconds
after the checkout command returned. The script SHA-256 was
`946bf4290f0e56fcefde36adeb2adb23c1fb27c48f661daee0d1744d6aa47eac`.

A repeat with the final adapter checked the home page before checkout and
observed one delivery 21.3 seconds after checkout. This used the same
synthetic receiver. The deployed script SHA-256 was
`026ead16acbf62926ce0701b5d507416add4f4dd3d82a00672848b2d93b05fa3`.

On Azure MySQL, a disposable checkout created one on-hold order and a
workstation-signed tick completed two actions and delivered one email to the
synthetic receiver. Real QStash ticks returned HTTP 502 before the runner
acquired its SQL claim. An exact firewall rule for the observed Bunny HTTPS
egress did not fix that route. QStash delivery and the site's own heartbeat
therefore need independent checks. See the
[Azure result](../../docs/results.md).
