#!/bin/bash
# Rotate a site's operator token (SPIKE_TOKEN) without a redeploy (#1521, threat T1 of #1519).
#
#   CLOUDFLARE_API_TOKEN=... ACCOUNT_ID=... NAME=my-site SITE_ORIGIN=https://my-site.<acct>.workers.dev ./deploy/rotate-token.sh
#
# For a site that deploy/deploy.sh made (variants b-do, b-dosql, a; Terraform state on this machine or DEPLOY_STATE=r2).
# deploy/wfp sites are NOT covered here (their token lives in that tool's state); see docs/operator.md.
#
# What it does, in order:
#   1. Terraform replaces ONLY random_password.spike_token in the site's workspace (-replace, -target), so the state holds
#      the new token and the next deploy.sh sends it, not the old one.
#   2. wrangler secret put SPIKE_TOKEN (the value on stdin, never in an argument or the output) makes a new Worker version
#      with the new secret and deploys it. The Worker compares the header with its secret on every request, so the old
#      token fails on its next request once that version serves.
#   3. It reads both back from outside: the old token on /_build must answer 403 and the new one 200 (retried up to
#      VERIFY_S seconds for the version to spread). Exit 1 if not.
# PUSH_ONLY=1 skips step 1 and pushes the token that the state already holds: the recovery when step 2 failed after
# step 1 (the state then holds a token the Worker does not). Neither token is ever printed.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
TF="$ROOT/deploy/terraform"
TERRAFORM=${TERRAFORM:-terraform}
WR=${WR:-"$ROOT/deploy/wr"}
CURL=${CURL:-curl}
VERIFY_S=${VERIFY_S:-60}
: "${CLOUDFLARE_API_TOKEN:?set CLOUDFLARE_API_TOKEN}" "${ACCOUNT_ID:?set ACCOUNT_ID}" "${NAME:?set NAME, the site name}" "${SITE_ORIGIN:?set SITE_ORIGIN, the site address}"
[[ "$NAME" =~ ^[a-z0-9][a-z0-9-]{0,62}$ ]] || { echo "NAME must be lower case letters, digits and hyphens" >&2; exit 2; }
[[ "$SITE_ORIGIN" =~ ^https://[a-z0-9.-]+$ ]] || { echo "SITE_ORIGIN must be https://host" >&2; exit 2; }
[ -f "$TF/sites/$NAME.tfvars" ] || { echo "no $TF/sites/$NAME.tfvars: this machine did not deploy $NAME (rotate from the machine and state that did)" >&2; exit 2; }
export TF_IN_AUTOMATION=1
tf() { (cd "$TF" && "$TERRAFORM" workspace select "$NAME" >/dev/null && "$TERRAFORM" "$@"); }
token() { tf output -raw spike_token; }
log() { printf '== %s\n' "$*"; }

old=$(token)
[ -n "$old" ] || { echo "the state holds no spike_token for $NAME" >&2; exit 2; }
if [ "${PUSH_ONLY:-0}" = 1 ]; then
  log "PUSH_ONLY: pushing the token the state already holds"
else
  log "terraform: new spike_token for $NAME"
  tf apply -input=false -auto-approve -replace=random_password.spike_token -target=random_password.spike_token -var-file="sites/$NAME.tfvars" > "$TF/sites/$NAME.rotate.log" 2>&1 \
    || { tail -15 "$TF/sites/$NAME.rotate.log" >&2; echo "terraform failed; the Worker was not touched" >&2; exit 1; }
fi
new=$(token)
if [ "${PUSH_ONLY:-0}" != 1 ] && [ "$new" = "$old" ]; then echo "the token did not change" >&2; exit 1; fi

log "wrangler: SPIKE_TOKEN secret on $NAME (new version)"
printf '%s' "$new" | "$WR" secret put SPIKE_TOKEN --name "$NAME" > "$TF/sites/$NAME.rotate-wrangler.log" 2>&1 \
  || { tail -10 "$TF/sites/$NAME.rotate-wrangler.log" >&2; echo "the secret push failed. The state holds the NEW token and the Worker the OLD one: run again with PUSH_ONLY=1" >&2; exit 1; }

probe() { printf 'header = "x-spike-token: %s"\n' "$1" | "$CURL" -s -o /dev/null -w '%{http_code}' -m 20 -K - "$SITE_ORIGIN/_build" || true; }
deadline=$((SECONDS + VERIFY_S))
while :; do
  got_new=$(probe "$new")
  # PUSH_ONLY has no old token to test (the state's token IS the new one), so it reads only the new one back.
  if [ "${PUSH_ONLY:-0}" = 1 ]; then got_old=403; else got_old=$(probe "$old"); fi
  [ "$got_new" = 200 ] && [ "$got_old" = 403 ] && break
  [ "$SECONDS" -lt "$deadline" ] || { echo "read back FAILED: new token answers $got_new (want 200), old token answers $got_old (want 403)" >&2; exit 1; }
  sleep 3
done
if [ "${PUSH_ONLY:-0}" = 1 ]; then log "pushed: the state's token answers 200 on $SITE_ORIGIN/_build (the old token was not tested)"; else
  log "rotated: the new token answers 200 and the old one 403 on $SITE_ORIGIN/_build"; fi
log "the new value: cd deploy/terraform && terraform workspace select $NAME && terraform output -raw spike_token"
