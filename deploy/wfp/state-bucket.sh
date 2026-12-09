#!/bin/bash
# The Terraform state bucket (wp-on-cf-tfstate): its rule, checked and applied (#1522, threat T18).
# The state holds each site's spike_token, snapshot_token, admin_password, wp_salt and invoice_token, and the R2 keys
# of the site buckets, in plain text. Reading the state is reading every site. So the bucket is held to this rule
# (deploy/wfp/README.md, "The state bucket"):
#   - not public: the r2.dev address is OFF and no custom domain names it, and no CORS rule exists;
#   - a lifecycle rule aborts unfinished multipart uploads after 7 days (the one rule it has; state is never expired
#     by age, because a state file that expires is a site that cannot be removed);
#   - an anonymous read of the S3 endpoint is refused.
#   state-bucket.sh check    read-only. Exit 0 every line holds, 1 any does not, 2 a line could not be read.
#   state-bucket.sh harden   idempotent: turns the r2.dev address off, removes a CORS rule, sets the lifecycle rule. Then check.
# Needs CLOUDFLARE_API_TOKEN (check: R2 read; harden: R2 write) and CLOUDFLARE_ACCOUNT_ID. CF_API overrides the API base (tests).
set -uo pipefail
B=${STATE_BUCKET:-${WFP_STATE_BUCKET:-wp-on-cf-tfstate}}
API=${CF_API:-https://api.cloudflare.com/client/v4}
: "${CLOUDFLARE_ACCOUNT_ID:?set CLOUDFLARE_ACCOUNT_ID}"
: "${CLOUDFLARE_API_TOKEN:?set CLOUDFLARE_API_TOKEN}"
S3=${S3_ENDPOINT:-https://$CLOUDFLARE_ACCOUNT_ID.r2.cloudflarestorage.com}
cmd=${1:-check}
# The call goes through cf_curl (#2078): the token in a mode-600 -K config, never on the command line (ernst B1), and the
# bounded retry rule. Every method here is GET, PUT or DELETE, so each is retried by the rule (none is a POST or PATCH).
# shellcheck source=../lib/cf-api.sh
. "$(dirname "${BASH_SOURCE[0]}")/../lib/cf-api.sh"
call() { # call <method> <path-after-bucket> [json body]: prints body, then the HTTP status on the last line
  local m=$1 p=$2 d=${3:-}
  if [ -n "$d" ]; then cf_curl -sS --max-time 60 -X "$m" -H 'content-type: application/json' -d "$d" -w '\n%{http_code}' "$API/accounts/$CLOUDFLARE_ACCOUNT_ID/r2/buckets/$B$p"
  else cf_curl -sS --max-time 60 -X "$m" -w '\n%{http_code}' "$API/accounts/$CLOUDFLARE_ACCOUNT_ID/r2/buckets/$B$p"; fi
}
red=0; cnm=0
line() { echo "$1"; }
judge() { # judge <label> <ok|bad|unread> <detail>
  case "$2" in
    ok) line "ok    $1: $3" ;;
    bad) line "RED   $1: $3"; red=1 ;;
    *) line "UNREAD $1: $3"; cnm=1 ;;
  esac
}
check() {
  local out code body
  out=$(call GET "") || { judge "bucket" unread "the API call failed"; return; }
  code=${out##*$'\n'}
  if [ "$code" = 200 ]; then judge "bucket exists" ok "$B"; else judge "bucket exists" unread "HTTP $code"; fi
  out=$(call GET /domains/managed) || true; code=${out##*$'\n'}; body=${out%$'\n'*}
  if [ "$code" = 200 ]; then
    if printf '%s' "$body" | python3 -I -c 'import json,sys; sys.exit(0 if json.load(sys.stdin).get("result",{}).get("enabled") is False else 1)'; then judge "r2.dev address" ok "off"; else judge "r2.dev address" bad "ON: the bucket is public"; fi
  else judge "r2.dev address" unread "HTTP $code"; fi
  out=$(call GET /domains/custom) || true; code=${out##*$'\n'}; body=${out%$'\n'*}
  if [ "$code" = 200 ]; then
    if printf '%s' "$body" | python3 -I -c 'import json,sys; sys.exit(0 if json.load(sys.stdin).get("result",{}).get("domains")==[] else 1)'; then judge "custom domains" ok "none"; else judge "custom domains" bad "a custom domain names the bucket"; fi
  else judge "custom domains" unread "HTTP $code"; fi
  out=$(call GET /cors) || true; code=${out##*$'\n'}
  if [ "$code" = 200 ]; then judge "CORS" bad "a CORS rule exists"; elif [ "$code" = 404 ] || printf '%s' "$out" | grep -q 'does not exist'; then judge "CORS" ok "none"; else judge "CORS" unread "HTTP $code"; fi
  out=$(call GET /lifecycle) || true; code=${out##*$'\n'}; body=${out%$'\n'*}
  if [ "$code" = 200 ]; then
    if printf '%s' "$body" | python3 -I -c 'import json,sys
r = json.load(sys.stdin).get("result", {}).get("rules") or []
abort = [x for x in r if x.get("enabled") and x.get("abortMultipartUploadsTransition")]
expire = [x for x in r if x.get("enabled") and x.get("deleteObjectsTransition")]
sys.exit(0 if abort and not expire else 1)'; then judge "lifecycle" ok "multipart abort rule, no expiry of state"; else judge "lifecycle" bad "no multipart abort rule, or a rule that expires state objects"; fi
  else judge "lifecycle" unread "HTTP $code"; fi
  code=$(curl -q -s -o /dev/null --max-time 30 -w '%{http_code}' "$S3/$B/") || code=000
  case "$code" in 400|401|403) judge "anonymous S3 read" ok "refused (HTTP $code)" ;; 000) judge "anonymous S3 read" unread "no answer" ;; *) judge "anonymous S3 read" bad "HTTP $code without credentials" ;; esac
}
harden() {
  local out code
  out=$(call PUT /domains/managed '{"enabled":false}'); code=${out##*$'\n'}; echo "harden: r2.dev address off -> HTTP $code"
  out=$(call DELETE /cors); code=${out##*$'\n'}; echo "harden: CORS removed -> HTTP $code (404 is fine)"
  out=$(call PUT /lifecycle '{"rules":[{"id":"Default Multipart Abort Rule","enabled":true,"conditions":{"prefix":""},"abortMultipartUploadsTransition":{"condition":{"type":"Age","maxAge":604800}}}]}'); code=${out##*$'\n'}; echo "harden: lifecycle -> HTTP $code"
}
case "$cmd" in
  check) check ;;
  harden) harden; check ;;
  *) echo "usage: state-bucket.sh check|harden" >&2; exit 2 ;;
esac
[ "$red" = 1 ] && exit 1
[ "$cnm" = 1 ] && exit 2
exit 0
