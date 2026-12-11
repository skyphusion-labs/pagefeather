# shellcheck shell=bash
# plan_check_a (#2197): variant a refuses a Workers Free account BEFORE Terraform and before any build.
# Sourced by deploy/deploy.sh; needs cf_curl (deploy/lib/cf-api.sh), ROOT, ACCOUNT_ID and CLOUDFLARE_API_TOKEN.
#
# Why a probe and not a plan read: no endpoint the docs' token can call tells Free from Paid. GET /accounts/{id} and
# /workers/account-settings answer the same shape on both, and /subscriptions needs a Billing scope the token must not
# hold (measured 2026-12-11 on a Free and a Paid account, and the 403 of docs/results.md, release-sha row). So the check
# asks Cloudflare the question that fails later: it uploads one minimal module Worker with the same [limits] cpu_ms the
# deploy writes (deploy/render-conf.sh, read from there, never copied). Workers Free refuses it with code 100328 ("CPU
# limits are not supported for the Free plan"), which is the refusal approach A would meet after Terraform and the build.
# It needs only Workers Scripts Edit, which the docs already ask for.
#
# What it does, and its one limit:
#   Free (HTTP 4xx and code 100328)  exit 2, names b-dosql as the Free path. Nothing was created; no delete is issued.
#   Paid (HTTP 200, success true)    the probe Worker pf-plancheck-<hex> EXISTS for a moment. It is deleted at once and
#                                    read back 404 before anything else runs. This transient probe is the limit of the
#                                    check: on Paid, one Worker is made and proven gone before Terraform starts.
#   anything else (other HTTP or Cloudflare code, an answer that is not JSON, no answer)
#                                    fail closed, exit 1, with the HTTP code and the Cloudflare error code. The upload may
#                                    have been accepted, so the cleanup (delete, read back 404) runs on this path too.
#   delete or the 404 read-back fails  exit 1, names the probe script so the operator can remove it by hand.
# A trap in the probe's own subshell runs the cleanup on every exit path of the probe.
# Test: deploy/tests/plan-check-test.sh.

# The cpu_ms deploy writes, read from render-conf.sh so there is one copy. Empty when it cannot be read.
plan_check_cpu_ms() {
  sed -n "s/^.*echo 'cpu_ms = \([0-9][0-9]*\)'.*\$/\1/p" "$ROOT/deploy/render-conf.sh" | head -1
}

plan_check_a() {
  local base=${PF_CF_API_BASE:-https://api.cloudflare.com/client/v4}
  local cpu compat
  cpu=$(plan_check_cpu_ms)
  case "$cpu" in ''|*[!0-9]*) echo "plan check (#2197): could not read the cpu_ms line of deploy/render-conf.sh; refusing to go on" >&2; return 1 ;; esac
  compat=$(sed -n 's/^compatibility_date = "\(.*\)"/\1/p' "$ROOT/runtime/wrangler.toml" | head -1)
  [ -n "$compat" ] || { echo "plan check (#2197): could not read compatibility_date of runtime/wrangler.toml; refusing to go on" >&2; return 1; }
  (
    set +e
    umask 077
    local w name url code body rc cf_code made=0
    w=$(mktemp -d "${TMPDIR:-/tmp}/pf-plancheck.XXXXXX") || exit 1
    name=pf-plancheck-$(od -An -N6 -tx1 /dev/urandom | tr -d ' \n')
    url="$base/accounts/$ACCOUNT_ID/workers/scripts/$name"
    cleanup() { # delete the probe and read it back 404; says so, and names the script, when it cannot
      local rc=$1 d g
      if [ "$made" = 1 ]; then
        d=$(cf_curl -s -o "$w/del" -w '%{http_code}' -X DELETE "$url"); 
        case "$d" in 2??|404) ;; *) echo "plan check (#2197): the probe Worker $name could NOT be deleted (HTTP ${d:-none}). Remove the Worker script $name from account $ACCOUNT_ID by hand before you go on." >&2; rm -rf "$w"; exit 1 ;; esac
        g=$(cf_curl -s -o "$w/get" -w '%{http_code}' "$url")
        [ "$g" = 404 ] || { echo "plan check (#2197): the probe Worker $name did not read back 404 after the delete (HTTP ${g:-none}). Remove the Worker script $name from account $ACCOUNT_ID by hand before you go on." >&2; rm -rf "$w"; exit 1; }
      fi
      rm -rf "$w"
      exit "$rc"
    }
    trap 'cleanup $?' EXIT
    trap "exit 130" INT TERM
    printf 'export default { fetch() { return new Response("plan check"); } };\n' > "$w/worker.mjs"
    printf '{"main_module":"worker.mjs","compatibility_date":"%s","limits":{"cpu_ms":%s}}' "$compat" "$cpu" > "$w/meta.json"
    echo "plan check (#2197): is this account on Workers Paid? One probe upload, $name, deleted at once."
    code=$(cf_curl -s -o "$w/body" -w '%{http_code}' -X PUT \
      -F "metadata=<$w/meta.json;type=application/json" \
      -F "worker.mjs=@$w/worker.mjs;type=application/javascript+module" "$url")
    rc=$?
    cf_code=$(python3 -c 'import json,sys
try:
    d = json.load(open(sys.argv[1]))
    e = d.get("errors") or []
    print(",".join(str(x.get("code")) for x in e if isinstance(x, dict)) or ("ok" if d.get("success") is True else "none"))
except Exception:
    print("unreadable")' "$w/body" 2>/dev/null)
    [ -n "$cf_code" ] || cf_code=unreadable
    case "$cf_code" in
      *100328*)
        case "$code" in 4??)
          echo "plan check (#2197): this account is on Workers Free. Variant a needs Workers Paid: Cloudflare refuses the Worker upload with code 100328 (CPU limits are not supported for the Free plan)." >&2
          echo "  Nothing was made. On Workers Free use VARIANT=b-dosql (PHP and the database in one Durable Object, no MySQL)." >&2
          exit 2 ;; esac ;;
    esac
    if [ "$rc" = 0 ] && [ "$code" = 200 ] && [ "$cf_code" = ok ]; then
      made=1
      echo "plan check (#2197): Workers Paid (the upload with limits.cpu_ms=$cpu was accepted); removing the probe"
      exit 0
    fi
    # Not a clean answer either way: the upload may have been accepted, so the cleanup deletes and reads back.
    made=1
    echo "plan check (#2197): could not tell Free from Paid: HTTP ${code:-none}, Cloudflare error code(s) $cf_code (transfer exit $rc). Failing closed; nothing else was started." >&2
    exit 1
  )
}
