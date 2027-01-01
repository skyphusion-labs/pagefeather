#!/bin/bash
# #2165 (TM-FI1211-39): in site.sh down, a failed `terraform workspace select` has THREE answers, like has_ws in deploy/wfp/site:
# yes (selected), no (the select failed and the list was READ and lacks the site), unreadable (stop: before the next delete,
# non-zero, and the line names what is still up). It was read as "no workspace" at the start of a down (the site's recorded
# hostname and Custom Domain were then not used, so the wrong site map entry went) and before the bucket and the workspace
# (the run kept both and said it was done).
# Offline: fake-account.py (the API, which logs every write), a stand-in terraform whose select and list answers are planned per
# call, and a COPY of the deploy tree with a stub `wr`. The real deploy/wfp/site.sh runs.
#   deploy/wfp/tests/down-select-test.sh
# MUTANT lines put the old reading back in a copy and expect the matching check to go red.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
T=$(mktemp -d "${TMPDIR:-/tmp}/down-select.XXXXXX")
fails=0
ok() { if [ "$2" = 1 ]; then echo "PASS $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi; }
mkdir -p "$T/bin" "$T/home" "$T/root"
cp -R "$HERE/../.." "$T/root/deploy"
cat > "$T/root/deploy/wr" <<'SH'
#!/bin/bash
echo "wr $*" >> "$STUB_WR"
python3 -I - "$STATE" <<'PY'
import json, sys
s = json.load(open(sys.argv[1]))
s["sites"]["one"]["dispatcher"] = None
json.dump(s, open(sys.argv[1], "w"))
PY
exit 0
SH
chmod +x "$T/root/deploy/wr"
reset_state() {
  cat > "$T/state.json" <<'JSON'
{"sites": {
 "one": {"dispatcher": {"etag": "d1", "modified_on": "t1"}, "script": null, "entry": "{}", "bucket": [], "hyperdrive": null},
 "two": {}},
 "ns_list_shape": "top"}
JSON
}
reset_state
python3 -I "$HERE/fake-account.py" "$T/port" "$T/state.json" & pid=$!
trap 'kill $pid 2>/dev/null; wait $pid 2>/dev/null; rm -rf "$T"' EXIT
for _ in $(seq 1 50); do [ -s "$T/port" ] && break; sleep 0.1; done

# The stand-in terraform. Every call is logged. $SEL_PLAN: one word per `workspace select one` call (the last repeats), ok or fail.
# $LIST_PLAN: one word per `workspace list` call: has (holds one), lacks (does not), fail (exit 1). Init always works, except the
# calls named in INIT_FAIL_FROM (the number of the first init that fails).
cat > "$T/bin/terraform" <<'SH'
#!/bin/sh
echo "$*" >> "$TF_LOG"
word() { # word <file> <count>
  awk -v n="$2" '{ print (n <= NF) ? $n : $NF }' "$1"
}
case "$1" in
  init)
    n=$(grep -c '^init' "$TF_LOG")
    if [ -n "${INIT_FAIL_FROM:-}" ] && [ "$n" -ge "$INIT_FAIL_FROM" ]; then echo "Error: init failed" >&2; exit 1; fi
    exit 0 ;;
  output)
    case "$*" in
      "output -raw kv_namespace_id") printf kv1 ;;
      "output -json") echo '{"kv_namespace_id":{"value":"kv1"}}' ;;
      "output -raw hostname") printf 'wp-one.sub.workers.dev' ;;
      *) printf 'x' ;;
    esac ;;
  state) case "$2" in list) ;; *) ;; esac ;;
  workspace)
    case "$2" in
      select)
        if [ "$3" = one ]; then
          n=$(grep -c '^workspace select one$' "$TF_LOG")
          [ "$(word "$SEL_PLAN" "$n")" = ok ] || { echo "Error: Failed to select workspace: (planned)" >&2; exit 1; }
        fi ;;
      list)
        n=$(grep -c '^workspace list' "$TF_LOG")
        case "$(word "$LIST_PLAN" "$n")" in
          has) printf '* default\n  one\n' ;;
          lacks) printf '* default\n' ;;
          *) echo "Error: workspace list failed" >&2; exit 1 ;;
        esac ;;
      delete) echo "WORKSPACE-DELETE" >> "$TF_LOG" ;;
    esac ;;
  destroy) echo "DESTROY" >> "$TF_LOG" ;;
  show) ;;
  *) ;;
esac
exit 0
SH
chmod +x "$T/bin/terraform"

# run <select plan> <list plan> [VAR=value ...]: the real site.sh down one. OUT is stdout+stderr, RC the exit status.
run() {
  local sel=$1 lst=$2; shift 2
  reset_state
  rm -f "$T/state.json.writes"; : > "$T/tf.log"; : > "$T/wr.log"; printf '%s\n' "$sel" > "$T/sel"; printf '%s\n' "$lst" > "$T/lst"
  OUT=$(env -i PATH="$T/bin:$PATH" HOME="$T/home" TMPDIR="${TMPDIR:-/tmp}" WFP_API="http://127.0.0.1:$(cat "$T/port")" \
    CLOUDFLARE_API_TOKEN=tok NAMESPACE=wp-wfp ACCOUNT_ID=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa CF_RETRY_BASE_S=0 GONE_WAIT_S=1 GONE_POLL_S=1 \
    TF_LOG="$T/tf.log" SEL_PLAN="$T/sel" LIST_PLAN="$T/lst" STUB_WR="$T/wr.log" STATE="$T/state.json" PF_TF_INIT_DELAY_S=0 PF_TF_INIT_TRIES=1 "$@" \
    bash "$T/root/deploy/wfp/site.sh" down one 2>&1)
  RC=$?
  [ -z "${DBG-}" ] || { echo "--- down one [$sel] [$lst] rc $RC"; printf '%s\n' "$OUT" | sed 's/^/    /' | tail -25; }
}
writes() { cat "$T/state.json.writes" 2>/dev/null | wc -l | tr -d ' '; }
zero() { # 1 when nothing was changed at all: no API write (no KV write or delete), no wr, no destroy, no workspace delete
  [ "$(writes)" = 0 ] && [ ! -s "$T/wr.log" ] && ! grep -qE 'DESTROY|WORKSPACE-DELETE' "$T/tf.log" && echo 1 || echo 0
}
stopped() { printf '%s' "$OUT" | grep -q "neither 'no workspace' nor 'workspace gone'" && printf '%s' "$OUT" | grep -q 'still up' && printf '%s' "$OUT" | grep -q 'NOT fully removed: run deploy/wfp/site remove one again' && echo 1 || echo 0; }

# 1. the select at the start of the down fails once; the list is read and HOLDS the site: the select failed for another reason.
run "fail ok" has
ok "start, select fails, list holds the site: exit non-zero (rc $RC)" "$([ "$RC" != 0 ] && echo 1 || echo 0)"
ok "start: ...zero deletes, zero KV writes (no API write, no wr, no destroy, no workspace delete)" "$([ "$(zero)" = 1 ] && echo 1 || echo 0)"
ok "start: ...the stop line names what is still up (and it is not done)" "$([ "$(stopped)" = 1 ] && ! printf '%s' "$OUT" | grep -q '^site one: down$' && echo 1 || echo 0)"
ok "start: ...the dispatcher still reads yes (the parts are read by name)" "$(printf '%s' "$OUT" | grep -q '  dispatcher: yes' && echo 1 || echo 0)"
# 2. the same, and the list cannot be read (its init fails: init call 1 ok, call 2 fails).
run "fail ok" fail INIT_FAIL_FROM=2
ok "start, select fails, list unreadable: exit non-zero, zero changes, the stop line (rc $RC)" "$([ "$RC" != 0 ] && [ "$(zero)" = 1 ] && [ "$(stopped)" = 1 ] && echo 1 || echo 0)"
run "fail ok" fail
ok "start, select fails, list command fails: exit non-zero, zero changes, the stop line (rc $RC)" "$([ "$RC" != 0 ] && [ "$(zero)" = 1 ] && [ "$(stopped)" = 1 ] && echo 1 || echo 0)"
# 3. the select before the bucket and the workspace fails (the 2nd select), after the dispatcher went.
run "ok fail" has
ok "before the bucket: select fails, list holds the site: exit non-zero (rc $RC)" "$([ "$RC" != 0 ] && echo 1 || echo 0)"
ok "before the bucket: ...no destroy and no workspace delete: the bucket and the workspace are kept" "$(grep -qE 'DESTROY|WORKSPACE-DELETE' "$T/tf.log" && echo 0 || echo 1)"
ok "before the bucket: ...it says still up and NOT fully removed, never done, never 'no data plane'" "$([ "$(stopped)" = 1 ] && ! printf '%s' "$OUT" | grep -qE '^site one: down$|no data plane to remove' && echo 1 || echo 0)"
ok "before the bucket: ...it names what this run removed (the dispatcher)" "$(printf '%s' "$OUT" | grep -q 'removed by this remove so far: dispatcher wp-one' && echo 1 || echo 0)"
# 4. controls: a select that works goes on (the stop is not a wall that is always red); a select that fails with the list READ and
# lacking the site is "no workspace", as before.
run "ok ok" has
ok "control: every select ok: no stop, the down reaches the bucket step (the fake account has no temporary credential, so it ends there)" "$(printf '%s' "$OUT" | grep -q 'no temporary credential for wp-wfp-one-media' && ! printf '%s' "$OUT" | grep -q 'NOT fully removed' && echo 1 || echo 0)"
run "fail fail" lacks
ok "control: select fails and the list lacks the site: it is NO workspace, the down goes on without a stop" "$(printf '%s' "$OUT" | grep -q 'no workspace one: no data plane to remove' && ! printf '%s' "$OUT" | grep -q 'NOT fully removed' && ! grep -q DESTROY "$T/tf.log" && echo 1 || echo 0)"

# Mutants: the old reading (a failed select is "no workspace") back in a copy of ws_state; the matching checks must go red.
python3 -I - "$T/root/deploy/wfp/site.sh" <<'PY' || { echo "FAIL MUTANT: the text to mutate is not in site.sh"; fails=$((fails + 1)); }
import sys
f = sys.argv[1]
s = open(f).read()
old = '''  l=$(list_sites) || return 2
  if grep -qx "$1" <<<"$l"; then return 2; fi
  return 1'''
if s.count(old) != 1:
    sys.exit(1)
open(f, "w").write(s.replace(old, "  return 1"))
PY
run "fail ok" has
ok "MUTANT a failed select is read as no workspace: the start check goes red (rc $RC, it went on: $(printf '%s' "$OUT" | grep -c 'no workspace one'))" "$([ "$(stopped)" = 0 ] && echo 1 || echo 0)"
run "ok fail" has
ok "MUTANT ...and the before-the-bucket check goes red (rc $RC, it said done or no data plane)" "$(printf '%s' "$OUT" | grep -qE 'no data plane to remove|^site one: down$' && echo 1 || echo 0)"
echo "$fails failing check(s)"
exit "$fails"
