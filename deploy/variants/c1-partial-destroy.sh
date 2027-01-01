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
#   refused, with nothing changed, and the message lists what the state holds. A resource with no
#   instance (count = 0, or a create that failed) was never made and does not count.
# - the state must show a c1 deploy (the variant output is c1, or it holds <NAME>-db), and deploy/mysql
#   must hold no MySQL box for NAME: a variant a site is never removed here.
# - refuses when a Worker named NAME exists: a deploy that reached Wrangler is not this case.
# - terraform destroy, with teardown=true so a Litestream token in the state can go.
# - then reads each bucket back from the API: gone (404) or it is NAMED as left behind, exit 1.
# - no emptying: the buckets of a deploy that failed before Wrangler never ran a container. A bucket
#   that holds objects makes the destroy fail; it is then named, exit 1, and nothing else is hidden.

# destroy_state_read: sets ST_NAME and ST_ACCOUNT (the outputs, "" when absent), ST_MISSING (the outputs
# that destroy.sh needs and the state does not have), ST_VARIANT, ST_BUCKET_OUTPUT (1 when media_bucket is there)
# and ST_RESOURCES ("<type> <cloud name or -> <address> <account or ->" per resource instance).
# The state holds secrets: it goes to python on stdin, and no other value is printed.
# shellcheck disable=SC2034 # destroy.sh reads the ST_ variables
destroy_state_read() {
  local facts tag rest
  facts=$( (cd "$TF" && terraform workspace select "$NAME" >/dev/null && terraform state pull) | python3 -I -c '
import json, sys
text = sys.stdin.read()
if not text.strip():
    print("empty 1")
    sys.exit(0)
try:
    s = json.loads(text)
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
    for i in r.get("instances") or []:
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
# An empty media_bucket output beside a media bucket in the state would leave that bucket (#5260).
missing += [k for k in need if o.get(k) is None or (k == "media_bucket" and media and not o.get(k))]
print("name", word(o.get("name")))
print("account", word(o.get("account_id")))
print("variant", word(o.get("variant")))
print("missing", " ".join(missing))
print("bucket_output", 1 if o.get("media_bucket") is not None else "")
for row in res:
    print("res", *row)
' "$NAME") || { echo "destroy: the state of $NAME could not be read (terraform state pull failed): nothing was deleted" >&2; return 1; }
  ST_NAME="" ST_ACCOUNT="" ST_MISSING="" ST_VARIANT="" ST_BUCKET_OUTPUT="" ST_RESOURCES="" ST_EMPTY=""
  while read -r tag rest; do
    case "$tag" in
      name) ST_NAME=$rest ;;
      account) ST_ACCOUNT=$rest ;;
      missing) ST_MISSING=$rest ;;
      variant) ST_VARIANT=$rest ;;
      empty) ST_EMPTY=$rest ;;
      bucket_output) ST_BUCKET_OUTPUT=$rest ;;
      res) ST_RESOURCES+="$rest"$'\n' ;;
    esac
  done <<< "$facts"
  [ -z "$ST_EMPTY" ] || {
    echo "destroy: the Terraform state of $NAME is empty (the workspace holds no state): nothing was deleted." >&2
    destroy_state_list
    return 1
  }
}

destroy_workspace_hint() { # the command that removes the workspace after the resources are gone
  echo "(cd $TF && terraform workspace select default && terraform workspace delete -force $NAME)"
}

# c1_mysql_state: sets MYSQL_BOX_STATE to none, box or unreadable, once. A failed deploy can leave a MySQL box beside an
# empty or a short main state, so this is read before any text that says what is left.
MYSQL_BOX_STATE=""
c1_mysql_state() {
  local m="$ROOT/deploy/mysql" state rc=0
  [ -z "$MYSQL_BOX_STATE" ] || return 0
  MYSQL_BOX_STATE=none
  [ -d "$m" ] || return 0
  # Local state with no workspace folder for NAME holds no box, and needs no terraform init to say so.
  if [ "${DEPLOY_STATE:-local}" != r2 ] && [ ! -f "$m/backend_override.tf" ] && [ ! -d "$m/terraform.tfstate.d/$NAME" ]; then
    echo "destroy: no deploy/mysql state for $NAME in this clone. If this site has a MYSQL=vultr box, it is NOT removed by this run." >&2
    return 0
  fi
  if ! site_state "$m" 2> "$W/mysql-state.err"; then
    if grep -q '^no Terraform state for ' "$W/mysql-state.err"; then
      echo "destroy: no deploy/mysql state for $NAME selected ($(tr '\n' ' ' < "$W/mysql-state.err")). If this site has a MYSQL=vultr box, it is NOT removed by this run." >&2
    else
      cat "$W/mysql-state.err" >&2
      MYSQL_BOX_STATE=unreadable
    fi
    return 0
  fi
  state=$( cd "$m" && terraform workspace select "$NAME" >/dev/null && terraform state pull ) || { MYSQL_BOX_STATE=unreadable; return 0; }
  [ -n "$state" ] || return 0
  printf '%s' "$state" | python3 -I -c '
import json, sys
try:
    s = json.load(sys.stdin)
except ValueError:
    sys.exit(2)
sys.exit(3 if any(r.get("mode") == "managed" and r.get("instances") for r in s.get("resources", [])) else 0)
' || rc=$?
  case "$rc" in 0) ;; 3) MYSQL_BOX_STATE=box ;; *) MYSQL_BOX_STATE=unreadable ;; esac
}

c1_mysql_remove_command() { # the commands that remove the MySQL box of NAME
  local m="$ROOT/deploy/mysql" vars="-var-file=sites/$NAME.tfvars"
  [ -f "$m/sites/$NAME.tfvars" ] || vars="-var name=$NAME -var zone_id=<zone id> -var hostname=<database host name>"
  echo "(cd $m && terraform workspace select $NAME && terraform destroy $vars && terraform workspace select default && terraform workspace delete $NAME)"
}

destroy_state_list() { # what the state holds, for a message that stops the run
  local t n addr acct rows=""
  c1_mysql_state
  while read -r t n addr acct; do
    # A random_password is only in the state: there is nothing to delete by hand for it.
    [ -n "$t" ] && [ "$t" != random_password ] || continue
    if [ "$n" = - ]; then rows+="  $addr"$'\n'; else rows+="  $addr ($n)"$'\n'; fi
  done <<< "$ST_RESOURCES"
  case "$MYSQL_BOX_STATE" in
    box) echo "destroy: the MySQL box $NAME-mysql is still in the deploy/mysql state. Remove it, with VULTR_API_KEY and CLOUDFLARE_API_TOKEN set: $(c1_mysql_remove_command)" >&2 ;;
    unreadable) echo "destroy: the deploy/mysql state of $NAME cannot be read, so a MySQL box $NAME-mysql can be left. Check it before you remove any state." >&2 ;;
  esac
  if [ -z "$rows" ]; then
    if [ "$MYSQL_BOX_STATE" = none ]; then
      echo "destroy: the state lists nothing to delete by hand. If the account has no Worker $NAME and no bucket $NAME-db or $NAME-media, delete the workspace: $(destroy_workspace_hint)" >&2
    fi
    return 0
  fi
  printf 'destroy: the state still lists:\n%s' "$rows" >&2
  if [ "$MYSQL_BOX_STATE" = none ]; then
    echo "destroy: to finish the deploy, run deploy.sh again with the same NAME, then run destroy.sh. Or delete these by hand, then delete the workspace: $(destroy_workspace_hint)" >&2
  else
    echo "destroy: to finish the deploy, run deploy.sh again with the same NAME, then run destroy.sh. Or delete these by hand." >&2
  fi
}

c1_bucket_state() { # c1_bucket_state <bucket>: gone | the HTTP code (an unreadable answer is never gone)
  local code
  code=$(cf_curl -s -o /dev/null -w '%{http_code}' -m 30 "$CF_API/accounts/$ACCOUNT_ID/r2/buckets/$1" || echo 000)
  gone_http_state "$code"
}

c1_partial_destroy() {
  local t n addr acct b buckets=() other="" left=0 failed=""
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
  c1_mysql_state
  if [ "$MYSQL_BOX_STATE" != none ]; then
    if [ "$MYSQL_BOX_STATE" = box ]; then
      echo "destroy: deploy/mysql has a state for $NAME: the MySQL box $NAME-mysql belongs to this site, so it is not a failed c1 deploy. Nothing was deleted." >&2
    else
      echo "destroy: the deploy/mysql state of $NAME cannot be read: nothing was deleted." >&2
    fi
    destroy_state_list
    return 1
  fi
  local c1=""
  [ "$ST_VARIANT" != c1 ] || c1=1
  case " ${buckets[*]:-} " in *" $NAME-db "*) c1=1 ;; esac
  if [ -z "$c1" ] || [ -n "$other" ]; then
    echo "destroy: the Terraform state of $NAME is incomplete (no output: $ST_MISSING) and is not a failed c1 deploy of $NAME (${other:+not recognised:$other; }$([ -n "$c1" ] || echo "no c1 variant output and no bucket $NAME-db; ")${#buckets[@]} bucket(s) named for it): refusing, nothing was deleted" >&2
    destroy_state_list
    return 1
  fi
  if [ "$(worker_status)" != 404 ]; then
    echo "destroy: the Terraform state of $NAME is incomplete (no output: $ST_MISSING), but a Worker named $NAME exists (or could not be read): this is not a deploy that failed before Wrangler. Nothing was deleted; delete the Worker, then run this again." >&2
    destroy_state_list
    return 1
  fi
  echo "destroy: the Terraform state of $NAME is incomplete (no output: $ST_MISSING): its deploy failed part way. Removing what the state holds: ${buckets[*]:-no bucket}"
  mkdir -p "$W"
  printf 'account_id = "%s"\nname = "%s"\nvariant = "c1"\nmedia = true\n' "$ACCOUNT_ID" "$NAME" > "$W/partial.tfvars"
  if ! (cd "$TF" && terraform workspace select "$NAME" >/dev/null && terraform destroy -input=false -auto-approve -var-file="$W/partial.tfvars" -var teardown=true); then
    echo "destroy: terraform destroy did not finish for $NAME (a bucket with objects is refused by R2: empty it, or delete it, then run this again)" >&2
    left=1 failed=1
  fi
  for b in ${buckets[@]+"${buckets[@]}"}; do
    if wait_gone c1_bucket_state "$b"; then
      echo "destroy: bucket $b is gone (API: 404)"
    else
      if [ -n "$failed" ]; then
        # Terraform drops the outputs on a destroy that stops partway, so the next run can refuse: it then says what to do.
        echo "destroy: LEFT BEHIND: bucket $b is still there or could not be read (API: ${GONE_LAST:-unknown}). Delete it, then run this again." >&2
      else
        echo "destroy: LEFT BEHIND: bucket $b is still there or could not be read (API: ${GONE_LAST:-unknown}). Terraform no longer holds it: delete it in the account, then delete the workspace: $(destroy_workspace_hint)" >&2
      fi
      left=1
    fi
  done
  [ "$left" = 0 ] || return 1
  (cd "$TF" && terraform workspace select default >/dev/null && terraform workspace delete "$NAME")
  rm -f "$TF/sites/$NAME.tfvars" "$TF/sites/$NAME.apply.log"
  echo "destroy: $NAME is removed (a failed deploy: no Worker, no container)"
}
