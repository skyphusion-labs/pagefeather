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
# A trap in the probe's own subshell runs the cleanup on every exit path of the probe, signals included: the Worker is
# treated as MADE from before the PUT is sent, and only Cloudflare's own code 100328 on a 4xx clears that (a signal
# during the upload may land after Cloudflare accepted it). The cleanup ignores HUP, INT and TERM while it runs (up to
# GONE_WAIT_S plus the delete's retries; deploy.sh itself still dies at once and this subshell finishes the cleanup). The
# read-back after the delete is bounded (deploy/lib/gone-wait.sh; GONE_WAIT_S, its own default of 90 s, and GONE_POLL_S,
# here 2 s by default), because Cloudflare can answer 200 for a moment after a script delete.
# One limit remains that no code can close: a PUT that a signal cuts can still be accepted by Cloudflare AFTER the cleanup
# DELETE read back 404. Then the probe stays and nothing says so (it has a random pf-plancheck- name and no data).
# Temp files: this subshell's TMPDIR is its own temp dir, removed by the cleanup, so cf_curl leaves nothing behind.
# PF_CF_API_BASE is a hook for deploy/tests/plan-check-test.sh ONLY (cf_curl holds it to loopback); never set it in a deploy.
# plan_state_b (pagefeather#3212): the SAME probe, asked by VARIANT=b-dosql to choose the PACK_STORE default (Free: on).
# It never refuses: it prints free, paid or unknown on stdout and returns 0. Free and unknown mean the same thing to its
# caller (the store is what makes WooCommerce work under the fetch cap of 50); only a probe Worker that could NOT be deleted
# and read back 404 stops the deploy (return 1), as it does for variant a.
# Test: deploy/tests/plan-check-test.sh.

# The cpu_ms deploy writes, read from render-conf.sh so there is one copy. Empty when it cannot be read.
plan_check_cpu_ms() {
  sed -n "s/^.*echo 'cpu_ms = \([0-9][0-9]*\)'.*\$/\1/p" "$ROOT/deploy/render-conf.sh" | head -1
}

plan_check_a() {
  # shellcheck source=gone-wait.sh
  . "$ROOT/deploy/lib/gone-wait.sh"
  local base=${PF_CF_API_BASE:-https://api.cloudflare.com/client/v4}
  local cpu compat
  cpu=$(plan_check_cpu_ms)
  case "$cpu" in ''|*[!0-9]*) echo "plan check (#2197): could not read the cpu_ms line of deploy/render-conf.sh; refusing to go on" >&2; return 1 ;; esac
  compat=$(sed -n 's/^compatibility_date = "\(.*\)"/\1/p' "$ROOT/runtime/wrangler.toml" | head -1)
  [ -n "$compat" ] || { echo "plan check (#2197): could not read compatibility_date of runtime/wrangler.toml; refusing to go on" >&2; return 1; }
  (
    set +e
    umask 077
    # No `local` here: the EXIT trap reads w, name, url and made, and under bash 3.2 started as `bash -c` it can run after
    # a function scope is gone. The subshell already scopes these names.
    made=0
    # PLAN_CHECK_FOR=b (plan_state_b): 3 tells a probe left behind from an unclear answer (1). Variant a keeps 1.
    cleanup_rc=1; [ "${PLAN_CHECK_FOR:-a}" != b ] || cleanup_rc=3
    w=$(mktemp -d "${TMPDIR:-/tmp}/pf-plancheck.XXXXXX") || exit 1
    # Every cf_curl temp dir of this probe lives under $w, so the cleanup's rm -rf takes any leftover (bash 3.2 runs no
    # EXIT trap for a cf_curl subshell started from inside the cleanup trap).
    export TMPDIR="$w"
    name=pf-plancheck-$(od -An -N6 -tx1 /dev/urandom | tr -d ' \n')
    # A name that is not 12 random hex characters (od or /dev/urandom failed) would PUT over a fixed path: refuse.
    [[ "$name" =~ ^pf-plancheck-[0-9a-f]{12}$ ]] || { echo "plan check (#2197): could not make a random probe name (got '$name'); refusing to go on" >&2; rm -rf "$w"; exit 1; }
    url="$base/accounts/$ACCOUNT_ID/workers/scripts/$name"
    plan_check_gone_probe() { gone_http_state "$(cf_curl -s -o /dev/null -w '%{http_code}' "$url")"; }
    cleanup() { # delete the probe and read it back 404; says so, and names the script, when it cannot
      local rc=$1 d g
      trap '' HUP INT QUIT TERM
      if [ "$made" = 1 ]; then
        d=$(cf_curl -s -o "$w/del" -w '%{http_code}' -X DELETE "$url")
        case "$d" in 2??|404) ;; *) echo "plan check (#2197): the probe Worker $name could NOT be deleted (HTTP ${d:-none}). Remove the Worker script $name from account $ACCOUNT_ID by hand before you go on." >&2; rm -rf "$w"; exit "$cleanup_rc" ;; esac
        GONE_POLL_S=${GONE_POLL_S:-2} wait_gone plan_check_gone_probe
        g=$?
        [ "$g" = 0 ] || { echo "plan check (#2197): the probe Worker $name did not read back 404 after the delete (last answer ${GONE_LAST:-none}). Remove the Worker script $name from account $ACCOUNT_ID by hand before you go on." >&2; rm -rf "$w"; exit "$cleanup_rc"; }
      fi
      rm -rf "$w"
      exit "$rc"
    }
    trap 'cleanup $?' EXIT
    trap "exit 130" HUP INT QUIT TERM
    printf 'export default { fetch () { return new Response("plan check"); } };\n' > "$w/worker.mjs"
    printf '{"main_module":"worker.mjs","compatibility_date":"%s","limits":{"cpu_ms":%s}}' "$compat" "$cpu" > "$w/meta.json"
    echo "plan check (#2197): is this account on Workers Paid? One probe upload, $name. Workers Free refuses it; on Workers Paid it is made and deleted at once."
    made=1 # BEFORE the PUT: a signal during it may land after Cloudflare accepted the upload
    code=$(cf_curl -s -o "$w/body" -w '%{http_code}' -X PUT \
      -F "metadata=<$w/meta.json;type=application/json" \
      -F "worker.mjs=@$w/worker.mjs;type=application/javascript+module" "$url")
    rc=$?
    cf_code=$(python3 -c 'import json,sys
try:
    d = json.load(open(sys.argv[1]))
    e = [x.get("code") for x in (d.get("errors") or []) if isinstance(x, dict)]
    if any(c == 100328 or c == "100328" for c in e): print("free")
    else: print(",".join(str(c) for c in e) or ("ok" if d.get("success") is True else "none"))
except Exception:
    print("unreadable")' "$w/body" 2>/dev/null)
    [ -n "$cf_code" ] || cf_code=unreadable
    case "$cf_code" in
      free)
        case "$code" in 4??)
          made=0 # the one answer that proves nothing was made
          if [ "${PLAN_CHECK_FOR:-a}" = b ]; then
            echo "plan check (#3212): this account is on Workers Free (Cloudflare refused the probe with code 100328). Nothing was made." >&2
            exit 2
          fi
          echo "plan check (#2197): this account is on Workers Free. Variant a needs Workers Paid: Cloudflare refuses the Worker upload with code 100328 (CPU limits are not supported for the Free plan)." >&2
          echo "  Nothing was made. On Workers Free use VARIANT=b-dosql (PHP and the database in one Durable Object, no MySQL)." >&2
          exit 2 ;; esac ;;
    esac
    if [ "$rc" = 0 ] && [ "$code" = 200 ] && [ "$cf_code" = ok ]; then
      echo "plan check (#2197): Workers Paid (the upload with limits.cpu_ms=$cpu was accepted); removing the probe"
      exit 0
    fi
    # Not a clean answer either way: the upload may have been accepted, so the cleanup deletes and reads back.
    [ "$cf_code" != free ] || cf_code=100328 # shown as the number; reached with free only when the HTTP status was not 4xx
    if [ "${PLAN_CHECK_FOR:-a}" = b ]; then
      echo "plan check (#3212): could not tell Free from Paid: HTTP ${code:-none}, Cloudflare error code(s) $cf_code (transfer exit $rc)." >&2
      exit 1
    fi
    echo "plan check (#2197): could not tell Free from Paid: HTTP ${code:-none}, Cloudflare error code(s) $cf_code (transfer exit $rc). Failing closed; nothing else was started." >&2
    exit 1
  )
}

# plan_state_b: prints free, paid or unknown; returns 0, or 1 when the probe Worker could not be removed (the deploy stops).
# The probe's own lines go to stderr, so the caller's $(...) holds only the state.
plan_state_b() {
  local out rc
  out=$(PLAN_CHECK_FOR=b plan_check_a 2>&1)
  rc=$?
  [ -z "$out" ] || printf '%s\n' "$out" >&2
  case "$rc" in
    0) echo paid ;;
    2) echo free ;;
    3) return 1 ;;
    *) echo unknown ;;
  esac
  return 0
}
