# shellcheck shell=bash
# #2180, #5260: the state of a deploy that stopped partway, and the removal of what such a c1 deploy left.
# destroy.sh sources this file. destroy_state_read reads the STATE (terraform state pull), not
# "terraform output": on a state with no outputs, "output -raw x" exits 0 and prints nothing, and a
# failed apply can write some outputs and not others. A state that lacks an output that destroy.sh
# needs goes to c1_partial_destroy.
#
# c1_partial_destroy uses ROOT, TF, NAME, ACCOUNT_ID, W, CF_API and writes its own variables.
# What it does:
# - every resource in the state must be a bucket, a random password or the Litestream token, and every
#   bucket must be named for NAME (<NAME>-db or <NAME>-media) and be in ACCOUNT_ID. Anything else is
#   refused, with nothing changed, and the message lists what the state holds.
# - refuses when a Worker named NAME exists: a deploy that reached Wrangler is not this case.
# - terraform destroy, with teardown=true so a Litestream token in the state can go.
# - then reads each bucket back from the API: gone (404) or it is NAMED as left behind, exit 1.
# - no emptying: the buckets of a deploy that failed before Wrangler never ran a container. A bucket
#   that holds objects makes the destroy fail; it is then named, exit 1, and nothing else is hidden.

# destroy_state_read: sets ST_NAME and ST_ACCOUNT (the outputs, "" when absent), ST_MISSING (the outputs
# that destroy.sh needs and the state does not have), ST_BUCKET_OUTPUT (1 when media_bucket is there)
# and ST_RESOURCES ("<type> <cloud name or -> <address> <account or ->" per resource instance).
# The state holds secrets: it goes to python on stdin, and no other value is printed.
# shellcheck disable=SC2034 # destroy.sh reads the ST_ variables
destroy_state_read() {
  local facts tag rest
  facts=$( (cd "$TF" && terraform workspace select "$NAME" >/dev/null && terraform state pull) | python3 -I -c '
import json, sys
try:
    s = json.load(sys.stdin)
except ValueError:
    sys.exit(3)
name = sys.argv[1]
o = {k: v.get("value") for k, v in (s.get("outputs") or {}).items()}
def word(v):
    return "".join(c if c.isprintable() and not c.isspace() else "?" for c in str(v or ""))
res = []
for r in s.get("resources", []):
    if r.get("mode") != "managed":
        continue
    for i in r.get("instances", []) or [{}]:
        a = i.get("attributes") or {}
        res.append((r.get("type"), word(a.get("name") or a.get("title")) or "-",
                    "%s.%s" % (r.get("type"), r.get("name")), word(a.get("account_id")) or "-"))
missing = [k for k in ("name", "variant", "account_id", "location") if not o.get(k)]
c1 = o.get("variant") == "c1"
media = any(t == "cloudflare_r2_bucket" and n == name + "-media" for t, n, _, _ in res)
need = []
if c1 or media:
    need.append("media_bucket")
if c1 or o.get("media_bucket"):
    need.append("r2_endpoint")
if c1:
    need += ["replica_bucket", "litestream_access_key_id", "litestream_secret_access_key"]
missing += [k for k in need if o.get(k) is None]
print("name", word(o.get("name")))
print("account", word(o.get("account_id")))
print("missing", " ".join(missing))
print("bucket_output", 1 if o.get("media_bucket") is not None else "")
for row in res:
    print("res", *row)
' "$NAME") || { echo "destroy: the state of $NAME could not be read (terraform state pull failed): nothing was deleted" >&2; return 1; }
  ST_NAME="" ST_ACCOUNT="" ST_MISSING="" ST_BUCKET_OUTPUT="" ST_RESOURCES=""
  while read -r tag rest; do
    case "$tag" in
      name) ST_NAME=$rest ;;
      account) ST_ACCOUNT=$rest ;;
      missing) ST_MISSING=$rest ;;
      bucket_output) ST_BUCKET_OUTPUT=$rest ;;
      res) ST_RESOURCES+="$rest"$'\n' ;;
    esac
  done <<< "$facts"
}

destroy_state_list() { # what the state holds, for a message that stops the run
  local t n addr acct
  if [ -z "$ST_RESOURCES" ]; then echo "destroy: the state lists no resource." >&2; return 0; fi
  echo "destroy: the state still lists:" >&2
  while read -r t n addr acct; do
    [ -n "$t" ] || continue
    if [ "$n" = - ]; then echo "  $addr" >&2; else echo "  $addr ($n)" >&2; fi
  done <<< "$ST_RESOURCES"
  echo "destroy: to finish the deploy, run deploy.sh again with the same NAME, then run destroy.sh. Or delete these by hand." >&2
}

c1_bucket_state() { # c1_bucket_state <bucket>: gone | the HTTP code (an unreadable answer is never gone)
  local code
  code=$(cf_curl -s -o /dev/null -w '%{http_code}' -m 30 "$CF_API/accounts/$ACCOUNT_ID/r2/buckets/$1" || echo 000)
  gone_http_state "$code"
}

c1_partial_destroy() {
  local t n addr acct b buckets=() other="" left=0
  while read -r t n addr acct; do
    [ -n "$t" ] || continue
    case "$t" in
      cloudflare_r2_bucket)
        if [ "$acct" != - ] && [ "$acct" != "$ACCOUNT_ID" ]; then other="$other $t:$n(another account)"
        else case "$n" in "$NAME-db"|"$NAME-media") buckets+=("$n") ;; *) other="$other $t:$n" ;; esac
        fi ;;
      random_password|cloudflare_account_token) ;;
      *) other="$other $t" ;;
    esac
  done <<< "$ST_RESOURCES"
  if [ "${#buckets[@]}" = 0 ] || [ -n "$other" ]; then
    echo "destroy: the Terraform state of $NAME is incomplete (no output: $ST_MISSING) and is not a failed c1 deploy of $NAME (${other:+not recognised:$other; }${#buckets[@]} bucket(s) named for it): refusing, nothing was deleted" >&2
    destroy_state_list
    return 1
  fi
  if [ "$(worker_status)" != 404 ]; then
    echo "destroy: the Terraform state of $NAME is incomplete (no output: $ST_MISSING), but a Worker named $NAME exists (or could not be read): this is not a deploy that failed before Wrangler. Nothing was deleted; delete the Worker, then run this again." >&2
    destroy_state_list
    return 1
  fi
  echo "destroy: the Terraform state of $NAME is incomplete (no output: $ST_MISSING): its deploy failed part way. Removing what the state holds: ${buckets[*]}"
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
