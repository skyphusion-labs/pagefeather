# b-dosql async email: durable retry via Queues

This document describes the v2 hardening of b-dosql async email (issue #190), which
adds a durable retry path with a Cloudflare Queue. It extends the v1 async email
(#185 / #187) and advances the Queues item of the bindings umbrella (#201).

Simplified Technical English. No em dashes or en dashes.

## The problem v2 solves

In v1, WordPress wp_mail hands each message to the Worker (`emailOp`). The Worker
drains the queued messages (`sendPending`) on the request path and on the Durable
Object cron alarm, and sends each one with the Cloudflare Email Sending binding
(`env.EMAIL.send`). The send is best effort: a transient Email Sending failure drops
the message. There is no retry and no dead-letter. Order mail is low volume per site,
so this is acceptable for v1, but it is not durable.

## The v2 design

v2 keeps the enqueue trigger unchanged and hardens only the delivery leg.

1. Producer. When the durable path is on, `sendPending` hands the drained messages to
   a Cloudflare Queue (`env.EMAIL_QUEUE`) instead of sending them directly. The Durable
   Object cron alarm and the request path still call `sendPending`, so the enqueue
   trigger does not change.
2. Consumer. The Worker exports a `queue()` handler. It calls `env.EMAIL.send` for each
   queued message. On success it acknowledges the message. On failure it asks the
   runtime to retry the message after a backoff delay.
3. Retry and backoff. The delay grows exponentially: 10, 20, 40, 80, 160 seconds, and
   so on, capped at 900 seconds (15 minutes). The consumer `max_retries` caps the
   number of attempts.
4. Dead-letter. After `max_retries`, the runtime routes the message to the dead-letter
   queue (`b2-email-dlq`). A second consumer logs and meters the dead message, so a
   permanently failed send is visible to the operator, then acknowledges it.

## A cron tick hands each email off from inside the op (#362)

In a cron tick, `wp_mail` no longer only collects the message for a send after the tick. The email
op hands it off (to the queue when it is on, else `env.EMAIL.send`, bounded by `SEND_TIMEOUT_MS`)
and waits for that before PHP goes on (`email-handoff.mjs`). Before this, an isolate memory reset
that killed the alarm after an email action completed lost the mail: the status write was saved,
the message in memory was not, and nothing retried it.

A reset can also fail every later statement while PHP keeps running. Then the tick must not send a
mail whose work will run again, or the rerun sends it twice. Each message carries where it came
from (`php/wp-mail-queue.php`, runCron):

- `as_action` is the Action Scheduler action that sent it, and part of its dedupe key (#370, below). Action
  Scheduler runs an action only after `log_execution` set it in-progress, and `log_execution`
  throws when that write fails (WooCommerce 11.2.1). So the in-progress write was saved, the action
  is never picked again, and this is its one send. It is always handed off.
- `wp_cron` is 1 when the WP-Cron event's unschedule (and reschedule) was saved, and -1 when it was
  not. A 1 is handed off. A -1 is held, because the event runs again and that run sends it.
  On b-dosql a saved unschedule can still be undone with the cron run's frame; the event then runs
  again and can send the same mail again (#4264).
- Other mail is held after a reset in the tick, and handed off before one.

The dedupe key is enforced at the handoff (#370). A message from an action is keyed by the action id
and a hash of its recipients and subject (one action can send two mails: the admin new-order mail and
the customer one). Before a handoff the key is looked up in the PHP object's durable storage, and a key
already there is not sent again (`email-deduped` in Workers Logs). After the handoff it is written there.
A storage error never stops a send. The markers expire after `DEDUPE_TTL_MS` (14 days by default),
at most 128 are pruned a tick. Not covered: a queue redelivery after the handoff (the queue path is
opt-in), and a soft reset that fails the marker write after the mail left (a later retry would send it
again: a duplicate, never a loss).

Each decision is one `email-handoff` or `email-held` line in Workers Logs, and the tick record in
`/_purgestate` has `handedOff`, `held`, `failed`, `bounded`, `deduped` and `lostWrites`.

What is not covered: a reset inside an email action BEFORE its `wp_mail` fails the action (it ends
`failed`, visibly) and the mail is never sent (#367). A request whose writes were lost sends NO mail (#368, the lead's
ruling: HOLD): each held mail is an `email-held` event with `where: request`, the subject and the
recipient count. A change that was saved in such a request loses its mail; the client is told to
check before it tries again.

## Status: opt-in, not a default

Provisioning has an `async-email-queue` descriptor (`deploy/provision/wp-site-config.mjs`). It is **opt-in** (`default: false`). It creates a per-site queue and dead-letter queue and adds the `EMAIL_QUEUE` binding. It does not yet subscribe the queue consumer to the site Worker; that is a step after deploy. Until that step is wired, turning the queue on by default would send order mail to a queue with no consumer, which is worse than the working direct path. See [guide/limits.md](../guide/limits.md).

## The feature gate

The durable path is opt-in. It is on only when both conditions hold:

- The `EMAIL_QUEUE` producer binding is present.
- The `ASYNC_EMAIL_QUEUE` variable is not `off`.

A deploy without the binding, or with `ASYNC_EMAIL_QUEUE=off`, keeps the v1 best-effort
drain with no change. This matches the other `SKYPHUSION_*` feature gates.

## Failure handling

- Queue outage on enqueue. If `env.EMAIL_QUEUE.sendBatch` throws (a Queues outage), the
  producer falls back to a best-effort direct send, which is the v1 path. A transient
  Queues failure does not lose the mail.
- Undeliverable recipients. The consumer uses the same `sendEmail` path as v1, which
  drops undeliverable recipients (example.com, workers.dev, and so on) before the send
  (issue #198). An all-undeliverable message is acknowledged, not retried.
- Nowhere to send. If the consumer has no `MAIL_FROM` or no `EMAIL` binding, it
  acknowledges the message, which matches the v1 drop.

## Operator visibility

The Worker meters:

- `emailQueued`: messages handed to the queue.
- `emailQueueSent`: messages the consumer delivered.
- `emailQueueFailed`: delivery attempts that failed and were retried.
- `emailDead`: messages that reached the dead-letter queue.

Each retry logs a structured `email-queue-retry` line with the attempt count and the
backoff delay. Each dead letter logs a structured `email-dead-letter` line with the
recipient and subject.

## How to enable on a real deploy

1. Create the queues:

       wrangler queues create b2-email
       wrangler queues create b2-email-dlq

2. Add the producer and consumer bindings to the deploy environment, the same shape as
   the `env.dosql-local` block in `wrangler.toml`.
3. Set `ASYNC_EMAIL_QUEUE=on` (or leave it unset, since the binding alone turns the path
   on).

Provisioning the queues and wiring the deploy environment is an infrastructure step. The
code in this repository works with or without the binding. The provisioning descriptor
makes the queues and the producer binding; the consumer subscription is still a manual
step (see [guide/limits.md](../guide/limits.md)).

## Local development

The `env.dosql-local` environment wires the binding for local queue development, but
sets `ASYNC_EMAIL_QUEUE=off` so the default local drain is unchanged. Set
`--var ASYNC_EMAIL_QUEUE:on` to exercise the durable path against the local queue that
`wrangler dev` simulates.

## Files

- `email-queue.mjs`: the pure helpers (feature gate, backoff, batch chunking,
  dead-letter name test), with `tests/email-queue.test.mjs`.
- `index.js`: the producer (`enqueueEmails`), the consumer (`deliverQueuedEmail`,
  `deadLetterEmail`, `consumeEmailQueue`), and the `queue()` export.
- `wrangler.toml`: the `env.dosql-local` queue producer and consumers.
