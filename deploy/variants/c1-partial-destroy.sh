# shellcheck shell=bash
# #2180: remove a site whose deploy FAILED part way, before Terraform wrote its outputs.
# destroy.sh sources this file when the state selected for NAME has no "name" output. A first
# apply that fails (the fi1211 stranger run: a token without API Tokens Write stopped the apply
# after it had made both c1 buckets) leaves resources in the state and no outputs, so every check
# that reads an output refused, and the buckets stayed.
#
# It uses ROOT, TF, NAME, ACCOUNT_ID, W, CF_API, VARS-less: it writes its own variables.
# What it does:
# - reads the STATE (terraform state pull), not outputs: every resource must be a bucket, a random
#   password or the Litestream token, and every bucket must be named for NAME (<NAME>-db or
#   <NAME>-media). Anything else is refused, with nothing changed: this state is not a failed c1 deploy
#   of NAME. This is the identity check that the name output does elsewhere.
# - refuses when a Worker named NAME exists: a deploy that reached Wrangler is not this case.
# - terraform destroy, with teardown=true so a Litestream token in the state can go.
# - then reads each bucket back from the API: gone (404) or it is NAMED as left behind, exit 1.
# - no emptying: the buckets of a deploy that failed before Wrangler never ran a container. A bucket
#   that holds objects makes the destroy fail; it is then named, exit 1, and nothing else is hidden.

c1_partial_state() { # prints "<type> <bucket name or ->" per resource instance, from the state itself
  (cd "$TF" && terraform workspace select "$NAME" >/dev/null && terraform state pull) | python3 -I -c '
import json, sys
try:
    s = json.load(sys.stdin)
except ValueError:
    sys.exit(3)
for r in s.get("resources", []):
    if r.get("mode") != "managed":
        continue
    for i in r.get("instances", []) or [{}]:
        a = i.get("attributes") or {}
        print(r.get("type"), a.get("name") if r.get("type") == "cloudflare_r2_bucket" else "-")'
}

c1_bucket_state() { # c1_bucket_state <bucket>: gone | the HTTP code (an unreadable answer is never gone)
  local code
  code=$(cf_curl -s -o /dev/null -w '%{http_code}' -m 30 "$CF_API/accounts/$ACCOUNT_ID/r2/buckets/$1" || echo 000)
  gone_http_state "$code"
}

c1_partial_destroy() {
  local rows t b buckets=() other="" left=0
  rows=$(c1_partial_state) || { echo "destroy: the state of $NAME could not be read (terraform state pull failed): nothing was deleted" >&2; return 1; }
  while read -r t b; do
    [ -n "$t" ] || continue
    case "$t" in
      cloudflare_r2_bucket)
        case "$b" in "$NAME-db"|"$NAME-media") buckets+=("$b") ;; *) other="$other $t:${b:-none}" ;; esac ;;
      random_password|cloudflare_account_token) ;;
      *) other="$other $t" ;;
    esac
  done <<< "$rows"
  if [ "${#buckets[@]}" = 0 ] || [ -n "$other" ]; then
    echo "the Terraform state selected for $NAME has no name output and is not a failed deploy of $NAME (${other:+not recognised:$other; }${#buckets[@]} bucket(s) named for it): refusing, nothing was deleted" >&2
    return 1
  fi
  if [ "$(worker_status)" != 404 ]; then
    echo "destroy: the state of $NAME has no outputs, but a Worker named $NAME exists (or could not be read): this is not a deploy that failed before Wrangler. Nothing was deleted; delete the Worker, then run this again." >&2
    return 1
  fi
  echo "destroy: $NAME has no outputs: its deploy failed part way. Removing what the state holds: ${buckets[*]}"
  mkdir -p "$W"
  printf 'account_id = "%s"\nname = "%s"\nvariant = "c1"\nmedia = true\n' "$ACCOUNT_ID" "$NAME" > "$W/partial.tfvars"
  if ! (cd "$TF" && terraform workspace select "$NAME" >/dev/null && terraform destroy -input=false -auto-approve -var-file="$W/partial.tfvars" -var teardown=true); then
    echo "destroy: terraform destroy did not finish for $NAME (a bucket with objects is refused by R2: empty it, or delete it, then run this again)" >&2
    left=1
  fi
  for b in "${buckets[@]}"; do
    if wait_gone c1_bucket_state "$b"; then
      echo "destroy: bucket $b is gone (API: 404)"
    else
      echo "destroy: LEFT BEHIND: bucket $b is still there or could not be read (API: ${GONE_LAST:-unknown}). Delete it, then run this again." >&2
      left=1
    fi
  done
  [ "$left" = 0 ] || return 1
  (cd "$TF" && terraform workspace select default >/dev/null && terraform workspace delete "$NAME")
  rm -f "$TF/sites/$NAME.tfvars" "$TF/sites/$NAME.apply.log"
  echo "destroy: $NAME is removed (a failed deploy: no Worker, no container)"
}
