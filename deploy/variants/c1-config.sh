#!/bin/bash
# Print the Wrangler config for a c1 site (research/c1-woo-container) to stdout.
# deploy/variants/c1.sh writes it to research/c1-woo-container/wrangler.deploy.<name>.toml.
# All input comes from the environment; the values come from the Terraform outputs.
#
#   NAME           site name (the Worker; the container application is <NAME>-store)
#   PUBLIC_HOST    <NAME>.<subdomain>.workers.dev
#   REPLICA        replica bucket (Terraform output replica_bucket)
#   MEDIA_BUCKET   media bucket (Terraform output media_bucket)
#   R2_ENDPOINT    https://<account>.r2.cloudflarestorage.com (Terraform output r2_endpoint)
#   COMPAT         compatibility date
#   INSTANCE_TYPE  container instance type
#   PHP_WORKERS    PHP processes in the container
#   IDLE_SECONDS   the container stops after this many seconds with no request
#   OBJECT_CACHE   apcu (default) or none: the APCu object cache drop-in
#   QUEUE_RUNNER   local (default): WP-Cron and Action Scheduler run from the
#                  container every CRON_SECONDS (default 10); loopback: the
#                  Action Scheduler async loopback, as before (issue #45)
#   PAGE_CACHE_TTL seconds a storefront page stays fresh at the edge (default 120)
#   PAGE_CACHE_SWR seconds it may then be served stale while a new copy renders
#                  (default 600)
#   QUEUE_LIMIT    requests the container may have in hand before a page, cart or
#                  add to cart gets 503 (default 16; 0 = no limit; checkout,
#                  payment callbacks and admin are always let in; issue #39)
#   RETRY_AFTER    the Retry-After seconds of that 503 (default 5)
#   FLOW_LIMIT     the higher cap for a shopper already in a cart flow (a Cart-Token
#                  or a WooCommerce session; default 2 x QUEUE_LIMIT)
#   CONTAINER_TIMEOUT_S  seconds a shopper or operator request waits for the
#                  container's response headers before a 504 (default 60;
#                  0 = no limit; #93)
#   CONTAINER_EXEMPT_TIMEOUT_S  the same for admin, login, logged-in and
#                  authorized REST requests, which can be long (default 900;
#                  0 = no limit; #105)
#   MAIL_FROM      optional (issue #104): the address the site sends mail from,
#                  on a domain onboarded for Cloudflare Email Sending. With it,
#                  a send_email binding restricted to that one sender. Without
#                  it, no binding, and every wp_mail() fails loudly.
#   MAIL_FROM_NAME optional: the sender name (default: the From name WordPress
#                  asks for)
#   ADMIN_EMAIL    optional: the admin user's and the site's address, set at the
#                  install of a new site (default MAIL_FROM, else admin@example.com).
#                  New-order mails go here, so use a mailbox someone reads.
#   MAIL_ALLOWED_TO optional, for a test deploy: comma-separated addresses; the
#                  binding then sends to these only (allowed_destination_addresses)
#   REPLICA_PATH   path of the Litestream replica in the replica bucket (default
#                  store). Another path restores and writes another database;
#                  going back to store finds the old one unchanged.
#   SEED_SHA256    optional (deploy/import.sh, issue #31): with no replica at
#                  REPLICA_PATH, the container loads <REPLICA_PATH>.seed.sqlite
#                  from the replica bucket, which must have this SHA-256
#   WARM_START     off (default) or product: start the container on a product
#                  view, so the first cart after a sleep is warm (issue #73,
#                  research/c1-woo-container/warm.js)
#   WARM_GAP_S     no new warm start within this many seconds (default 60)
#   WARM_PATHS     optional: a regular expression for product-view paths
#   WARM_WP        on (default) or off: after a container start, one request
#                  from inside the container boots WordPress in PHP-FPM
#                  (container/warm.php, issue #92)
#
# No account id: Wrangler reads CLOUDFLARE_ACCOUNT_ID.
set -euo pipefail
OBJECT_CACHE=${OBJECT_CACHE:-apcu}
REPLICA_PATH=${REPLICA_PATH:-store}
PAGE_CACHE_TTL=${PAGE_CACHE_TTL:-120}
PAGE_CACHE_SWR=${PAGE_CACHE_SWR:-600}
QUEUE_LIMIT=${QUEUE_LIMIT:-16}
RETRY_AFTER=${RETRY_AFTER:-5}
FLOW_LIMIT=${FLOW_LIMIT:-}
CONTAINER_TIMEOUT_S=${CONTAINER_TIMEOUT_S:-60}
CONTAINER_EXEMPT_TIMEOUT_S=${CONTAINER_EXEMPT_TIMEOUT_S:-900}
QUEUE_RUNNER=${QUEUE_RUNNER:-local}
CRON_SECONDS=${CRON_SECONDS:-10}
AS_TIME_LIMIT=${AS_TIME_LIMIT:-5}
WARM_WP=${WARM_WP:-on}
for v in NAME PUBLIC_HOST REPLICA MEDIA_BUCKET R2_ENDPOINT COMPAT INSTANCE_TYPE PHP_WORKERS IDLE_SECONDS; do
  [ -n "${!v:-}" ] || { echo "c1-config.sh: $v is empty" >&2; exit 1; }
done
# Every value goes into a TOML string. Refuse anything that is not a plain
# name, so no value can break out of its string.
chk() { [[ "$2" =~ $3 ]] || { echo "c1-config.sh: $1 is not valid: $2" >&2; exit 1; }; }
chk NAME "$NAME" '^[a-z0-9][a-z0-9-]{0,62}$'
chk PUBLIC_HOST "$PUBLIC_HOST" '^[a-z0-9.-]+$'
chk REPLICA "$REPLICA" '^[a-z0-9][a-z0-9-]{1,62}$'
chk MEDIA_BUCKET "$MEDIA_BUCKET" '^[a-z0-9][a-z0-9-]{1,62}$'
chk R2_ENDPOINT "$R2_ENDPOINT" '^https://[a-f0-9]{32}\.r2\.cloudflarestorage\.com$'
chk COMPAT "$COMPAT" '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
chk INSTANCE_TYPE "$INSTANCE_TYPE" '^[a-z0-9-]+$'
chk PHP_WORKERS "$PHP_WORKERS" '^[1-9][0-9]?$'
chk IDLE_SECONDS "$IDLE_SECONDS" '^[1-9][0-9]*$'
chk OBJECT_CACHE "$OBJECT_CACHE" '^(none|apcu)$'
chk REPLICA_PATH "$REPLICA_PATH" '^[a-z0-9][a-z0-9-]{0,62}$'
chk QUEUE_RUNNER "$QUEUE_RUNNER" '^(local|loopback)$'
chk WARM_WP "$WARM_WP" '^(on|off)$'
chk CRON_SECONDS "$CRON_SECONDS" '^[1-9][0-9]{0,3}$'
chk AS_TIME_LIMIT "$AS_TIME_LIMIT" '^[1-9][0-9]?$'
chk PAGE_CACHE_TTL "$PAGE_CACHE_TTL" '^[1-9][0-9]{0,4}$'
chk PAGE_CACHE_SWR "$PAGE_CACHE_SWR" '^[0-9]{1,5}$'
chk QUEUE_LIMIT "$QUEUE_LIMIT" '^[0-9]{1,4}$'
chk RETRY_AFTER "$RETRY_AFTER" '^[1-9][0-9]{0,3}$'
# The default needs a checked QUEUE_LIMIT.
[ -n "$FLOW_LIMIT" ] || FLOW_LIMIT=$((2 * QUEUE_LIMIT))
chk FLOW_LIMIT "$FLOW_LIMIT" '^[0-9]{1,4}$'
chk CONTAINER_TIMEOUT_S "$CONTAINER_TIMEOUT_S" '^[0-9]{1,4}$'
chk CONTAINER_EXEMPT_TIMEOUT_S "$CONTAINER_EXEMPT_TIMEOUT_S" '^[0-9]{1,5}$'
[ "$FLOW_LIMIT" -ge "$QUEUE_LIMIT" ] || { echo "c1-config.sh: FLOW_LIMIT ($FLOW_LIMIT) is below QUEUE_LIMIT ($QUEUE_LIMIT)" >&2; exit 1; }
SEED_SHA256=${SEED_SHA256:-}
[ -z "$SEED_SHA256" ] || chk SEED_SHA256 "$SEED_SHA256" '^[a-f0-9]{64}$'
WARM_START=${WARM_START:-off}
WARM_GAP_S=${WARM_GAP_S:-60}
WARM_PATHS=${WARM_PATHS:-}
MAIL_FROM=${MAIL_FROM:-}
MAIL_FROM_NAME=${MAIL_FROM_NAME:-}
MAIL_ALLOWED_TO=${MAIL_ALLOWED_TO:-}
ADMIN_EMAIL=${ADMIN_EMAIL:-}
chk WARM_START "$WARM_START" '^(off|product)$'
chk WARM_GAP_S "$WARM_GAP_S" '^[0-9]{1,5}$'
# A regular expression in a TOML string: no quote, no backslash, no space.
[ -z "$WARM_PATHS" ] || chk WARM_PATHS "$WARM_PATHS" '^[][A-Za-z0-9_/()|^$.*+?{},-]{1,200}$'
# Mail (issue #104). Values go into TOML strings: no quote, no backslash.
EMAIL_RE='[A-Za-z0-9._%+-]+@[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+'
[ -z "$MAIL_FROM" ] || chk MAIL_FROM "$MAIL_FROM" "^${EMAIL_RE}\$"
[ -z "$ADMIN_EMAIL" ] || chk ADMIN_EMAIL "$ADMIN_EMAIL" "^${EMAIL_RE}\$"
[ -z "$MAIL_FROM_NAME" ] || chk MAIL_FROM_NAME "$MAIL_FROM_NAME" '^[A-Za-z0-9 .,()&-]{1,60}$'
[ -z "$MAIL_ALLOWED_TO" ] || chk MAIL_ALLOWED_TO "$MAIL_ALLOWED_TO" "^${EMAIL_RE}(,${EMAIL_RE}){0,9}\$"
[ -z "$MAIL_ALLOWED_TO" ] || [ -n "$MAIL_FROM" ] || { echo "c1-config.sh: MAIL_ALLOWED_TO needs MAIL_FROM" >&2; exit 1; }
SEND_EMAIL=""
if [ -n "$MAIL_FROM" ]; then
  SEND_EMAIL=$(printf '%s\n' "" "# Mail (issue #104): Cloudflare Email Service, restricted to the one sender." "[[send_email]]" 'name = "EMAIL"' "allowed_sender_addresses = [\"$MAIL_FROM\"]")
  if [ -n "$MAIL_ALLOWED_TO" ]; then
    SEND_EMAIL="$SEND_EMAIL"$'\n'"allowed_destination_addresses = [\"${MAIL_ALLOWED_TO//,/\", \"}\"]"
  fi
fi
cat <<TOML
# Generated by deploy/deploy.sh for $NAME (variant c1). Do not edit: run deploy.sh again.
name = "$NAME"
main = "worker.js"
compatibility_date = "$COMPAT"
workers_dev = true

# Workers Logs (issue #99): the Worker's logs and the container's stdout and
# stderr (entrypoint.sh and c1-serve.sh print each start step).
[observability]
enabled = true

  [observability.logs]
  enabled = true

[assets]
directory = "build/public"

# Workers Caching for the Storefront entrypoint only (worker.js, issue #58).
# The default entrypoint is the gateway: it decides by cookie name and path,
# and is not cached. Needs Wrangler 4.107.0 or later.
[exports.default]
type = "worker"

  [exports.default.cache]
  enabled = false

[exports.Storefront]
type = "worker"

  [exports.Storefront.cache]
  enabled = true

[vars]
PUBLIC_HOST = "$PUBLIC_HOST"
REPLICA_BUCKET = "$REPLICA"
REPLICA_PATH = "$REPLICA_PATH"
PHP_WORKERS = "$PHP_WORKERS"
IDLE_SECONDS = "$IDLE_SECONDS"
OBJECT_CACHE = "$OBJECT_CACHE"
QUEUE_RUNNER = "$QUEUE_RUNNER"
CRON_SECONDS = "$CRON_SECONDS"
AS_TIME_LIMIT = "$AS_TIME_LIMIT"
PAGE_CACHE_TTL = "$PAGE_CACHE_TTL"
PAGE_CACHE_SWR = "$PAGE_CACHE_SWR"
QUEUE_LIMIT = "$QUEUE_LIMIT"
RETRY_AFTER = "$RETRY_AFTER"
FLOW_LIMIT = "$FLOW_LIMIT"
CONTAINER_TIMEOUT_S = "$CONTAINER_TIMEOUT_S"
CONTAINER_EXEMPT_TIMEOUT_S = "$CONTAINER_EXEMPT_TIMEOUT_S"
R2_ENDPOINT = "$R2_ENDPOINT"
SEED_SHA256 = "$SEED_SHA256"
WARM_START = "$WARM_START"
WARM_GAP_S = "$WARM_GAP_S"
WARM_PATHS = "$WARM_PATHS"
WARM_WP = "$WARM_WP"
MAIL_FROM = "$MAIL_FROM"
MAIL_FROM_NAME = "$MAIL_FROM_NAME"
ADMIN_EMAIL = "$ADMIN_EMAIL"
# Secrets (deploy --secrets-file): WP_SALT, ADMIN_PASSWORD, SPIKE_TOKEN,
# LITESTREAM_ACCESS_KEY_ID, LITESTREAM_SECRET_ACCESS_KEY

[[r2_buckets]]
binding = "MEDIA"
bucket_name = "$MEDIA_BUCKET"

[images]
binding = "IMAGES"
$SEND_EMAIL

# The Worker version id: /_store-info compares the Store object's version with it.
[version_metadata]
binding = "CF_VERSION_METADATA"

[[containers]]
name = "$NAME-store"
class_name = "Store"
image = "./container/Dockerfile"
image_build_context = "."
instance_type = "$INSTANCE_TYPE"
max_instances = 1
rollout_step_percentage = 100

[[durable_objects.bindings]]
name = "STORE"
class_name = "Store"

[[migrations]]
tag = "v1"
new_sqlite_classes = ["Store"]
TOML
