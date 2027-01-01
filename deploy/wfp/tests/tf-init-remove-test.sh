#!/bin/bash
# #2085: a failed `terraform init` stops every deploy/wfp command in its own line, and `site remove` stays fail-closed.
# Offline: fake-account.py (the API), a stand-in terraform whose init outcome is planned per call, and COPIES of the deploy tree
# (the real deploy/wfp/site; site.sh is a stub that logs `down`, or the real one with a stub `wr`). The stand-in prints canaries
# for every Terraform output, and the fake account holds a canary Hyperdrive host, so a leak shows.
#   deploy/wfp/tests/tf-init-remove-test.sh
# Requirements of TM-IG1210-ERNST (#2122) pinned here:
#   R5  update: a failed init is the last Terraform call of the command
#   R6  a workspace list that could not be read is a third answer: remove stops, add refuses; never "no workspace", never "gone"
#   R7  init fails on every call: remove exits non-zero, zero API writes, no destroy, no workspace delete, no wr, no pscale
#   R8  init fails after the first delete: what went, what is still up, how to run again
#   R9, R10  the listing is read by name from the API: yes, no or unknown; no Terraform output, no API body, no canary
# The MUTANT lines put the old behaviour back in a copy and expect the matching check to go red.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
T=$(mktemp -d "${TMPDIR:-/tmp}/tfinit-remove.XXXXXX")
fails=0
ok() { if [ "$2" = 1 ]; then echo "PASS $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi; }
mkdir -p "$T/bin"
CT=CANARYTOKEN-3c71e0

# Two copies of the deploy tree. A: site.sh is a stub (logs "down <name>", and clears the site from the fake account when STUB_CLEAR=1).
# B: the real site.sh. Both: wr is a stub that logs and removes the dispatcher from the fake account.
for r in A B; do
  mkdir -p "$T/root$r"; cp -R "$HERE/../.." "$T/root$r/deploy"
  cat > "$T/root$r/deploy/wr" <<'SH'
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
  chmod +x "$T/root$r/deploy/wr"
done
cat > "$T/rootA/deploy/wfp/site.sh" <<'SH'
#!/bin/bash
echo "$*" >> "$STUB_LOG"
if [ "${STUB_CLEAR:-0}" = 1 ]; then
python3 -I - "$STATE" <<'PY'
import json, sys
s = json.load(open(sys.argv[1]))
s["sites"]["one"] = {}
json.dump(s, open(sys.argv[1], "w"))
PY
: > "$STATE.wsgone"
fi
exit 0
SH
chmod +x "$T/rootA/deploy/wfp/site.sh"

reset_state() {
  rm -f "$T/state.json.wsgone"
  cat > "$T/state.json" <<'JSON'
{"sites": {
 "one": {"dispatcher": {"etag": "d1", "modified_on": "t1"}, "script": {"etag": "u1", "modified_on": "m1"}, "entry": "{}", "bucket": [],
         "hyperdrive": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "hd_origin": {"host": "CANARY-HD-HOST.psdb.cloud", "user": "CANARY-HD-USER"}},
 "two": {}},
 "ns_list_shape": "top"}
JSON
}
reset_state
python3 -I "$HERE/fake-account.py" "$T/port" "$T/state.json" & pid=$!
trap 'kill $pid 2>/dev/null; wait $pid 2>/dev/null; rm -rf "$T"' EXIT
for _ in $(seq 1 50); do [ -s "$T/port" ] && break; sleep 0.1; done

# The stand-in terraform. $T/plan holds one word per init call (the last repeats): ok, reg (a registry failure), cfg (a config error).
cat > "$T/bin/terraform" <<'SH'
#!/bin/sh
echo "$*" >> "$TF_LOG"
case "$1" in
  init)
    n=$(grep -c '^init' "$TF_LOG"); w=$(awk -v n="$n" '{ print (n <= NF) ? $n : $NF }' "$TF_PLAN")
    case "$w" in
      ok) exit 0 ;;
      reg) echo "Error: Failed to query available provider packages: could not query provider registry for registry.terraform.io/cloudflare/cloudflare: the request failed after 2 attempts, please try again later: context deadline exceeded" >&2; exit 1 ;;
      cfg) echo "Error: Unsupported argument: an argument named bogus is not expected here" >&2; exit 1 ;;
    esac ;;
  output)
    case "$*" in
      "output -raw kv_namespace_id") printf kv1 ;;
      "output -raw hostname") printf 'wp-one.sub.workers.dev' ;;
      "output -json") printf '{"kv_namespace_id":{"value":"kv1"},"spike_token":{"value":"CANARY-STATE-OUTPUT-token"},"admin_password":{"value":"CANARY-STATE-OUTPUT-pw"}}' ;;
      *) printf 'CANARY-STATE-OUTPUT-value' ;;
    esac ;;
  state) case "$2" in list) ;; *) echo "CANARY-STATE-OUTPUT-show" ;; esac ;;
  show) echo "CANARY-STATE-OUTPUT-show" ;;
  workspace) case "$2" in list) if [ -f "$STATE.wsgone" ]; then printf '* default\n'; else printf '* default\n  one\n'; fi ;; select) ;; delete) echo "WORKSPACE-DELETE" >> "$TF_LOG" ;; esac ;;
  destroy) echo "DESTROY" >> "$TF_LOG" ;;
  *) echo "stand-in terraform: $* is not expected" >&2; exit 9 ;;
esac
SH
chmod +x "$T/bin/terraform"
printf '#!/bin/bash\necho "pscale $*" >> "$STUB_PS"\nexit 1\n' > "$T/bin/pscale"; chmod +x "$T/bin/pscale"

# run_site <tree A|B> <plan> <tries> <args...>: the real deploy/wfp/site. OUT is stdout+stderr, RC the exit status.
run_site() {
  local tree=$1 plan=$2 tries=$3; shift 3
  rm -f "$T/state.json.writes" "$T/tf.log" "$T/stub.log" "$T/wr.log" "$T/ps.log"; : > "$T/tf.log"; : > "$T/stub.log"; : > "$T/wr.log"; : > "$T/ps.log"
  printf '%s\n' "$plan" > "$T/plan"
  OUT=$(env -i PATH="$T/bin:$PATH" HOME="$T/home" TMPDIR="${TMPDIR:-/tmp}" WFP_API="http://127.0.0.1:$(cat "$T/port")" \
    CLOUDFLARE_API_TOKEN="$CT" NAMESPACE=wp-wfp ACCOUNT_ID=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa CF_RETRY_BASE_S=0 GONE_WAIT_S=1 GONE_POLL_S=1 \
    TF_LOG="$T/tf.log" TF_PLAN="$T/plan" STUB_LOG="$T/stub.log" STUB_WR="$T/wr.log" STUB_PS="$T/ps.log" STATE="$T/state.json" STUB_CLEAR="${STUB_CLEAR:-0}" \
    ${SITE_REMOVE_DONE_BEFORE+SITE_REMOVE_DONE_BEFORE="$SITE_REMOVE_DONE_BEFORE"} \
    PF_TF_INIT_DELAY_S=0 PF_TF_INIT_TRIES="$tries" bash "$T/root$tree/deploy/wfp/site" "$@" 2>&1)
  RC=$?
}
inits() { grep -c '^init' "$T/tf.log"; }
writes() { cat "$T/state.json.writes" 2>/dev/null | wc -l | tr -d ' '; }
nolines() { # nolines <text>: 1 when the text is in neither the output nor the Terraform log
  printf '%s' "$OUT" | grep -q -- "$1" && { echo 0; return; }; echo 1
}
canaries() { printf '%s' "$OUT" | grep -c 'CANARY'; }
mkdir -p "$T/home"

# R7: init fails with the registry error on EVERY call, 2 tries each.
reset_state
run_site A reg 2 remove one
ok "R7: init fails on every call: remove exits non-zero (rc $RC)" "$([ "$RC" != 0 ] && echo 1 || echo 0)"
ok "R7: ...one retry cycle only (2 attempts), then it stopped: $(inits) init calls" "$([ "$(inits)" = 2 ] && echo 1 || echo 0)"
ok "R7: ...zero writes to the account (no DELETE, no PUT)" "$([ "$(writes)" = 0 ] && echo 1 || echo 0)"
ok "R7: ...no site.sh down, no wr, no pscale" "$([ ! -s "$T/stub.log" ] && [ ! -s "$T/wr.log" ] && [ ! -s "$T/ps.log" ] && echo 1 || echo 0)"
ok "R7: ...no destroy, no workspace delete, no state or output call" "$(grep -qE 'destroy|WORKSPACE-DELETE|^workspace delete|^state|^output|^show' "$T/tf.log" && echo 0 || echo 1)"
ok "R7: ...it says nothing was removed and how to run it again" "$(printf '%s' "$OUT" | grep -q 'nothing was removed by this run' && printf '%s' "$OUT" | grep -q 'run deploy/wfp/site remove one again' && echo 1 || echo 0)"
ok "R7: ...it does not say done, and does not say there is no site" "$(printf '%s' "$OUT" | grep -qE 'done, every part|nothing to remove|no site one' && echo 0 || echo 1)"
ok "R9: the listing reads the parts by name: dispatcher yes, user Worker present, bucket yes" "$(printf '%s' "$OUT" | grep -q '  dispatcher: yes' && printf '%s' "$OUT" | grep -q '  script: present' && printf '%s' "$OUT" | grep -q '  bucket: yes' && echo 1 || echo 0)"
ok "R9: ...the site map entry is UNKNOWN (the shared state was not read), the line is not skipped" "$(printf '%s' "$OUT" | grep -q '  entry: unknown no-site-map-id' && echo 1 || echo 0)"
ok "R10: no canary (state output, Hyperdrive host, user, token) in the output of the failed remove" "$([ "$(canaries)" = 0 ] && ! printf '%s' "$OUT" | grep -q "$CT" && echo 1 || echo 0)"
printf '%s\n' "$OUT" | sed 's/^/   /' | head -30

# R9: the API is down too: every line unknown, still non-zero.
reset_state
OUT=$(env -i PATH="$T/bin:$PATH" HOME="$T/home" TMPDIR="${TMPDIR:-/tmp}" WFP_API="http://127.0.0.1:1" CLOUDFLARE_API_TOKEN="$CT" NAMESPACE=wp-wfp ACCOUNT_ID=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa \
  CF_RETRY_BASE_S=0 TF_LOG="$T/tf.log" TF_PLAN="$T/plan" PF_TF_INIT_DELAY_S=0 PF_TF_INIT_TRIES=1 bash "$T/rootA/deploy/wfp/site" remove one 2>&1); RC=$?
ok "R9: the API is down too: exit non-zero (rc $RC)" "$([ "$RC" != 0 ] && echo 1 || echo 0)"
ok "R9: ...every part reads unknown, none reads yes or no or present or gone" "$(printf '%s' "$OUT" | grep -cE '^  [a-z]+: (yes|no|present|gone)$' | grep -qx 0 && printf '%s' "$OUT" | grep -qE '^  (dispatcher|script|bucket|entry): unknown' && echo 1 || echo 0)"
printf '%s\n' "$OUT" | sed 's/^/   /' | head -14

# R6: the list fails only on the has_ws call (init call 2).
reset_state
run_site A "ok reg" 1 remove one
ok "R6: init fails only for the workspace list: remove exits non-zero (rc $RC)" "$([ "$RC" != 0 ] && echo 1 || echo 0)"
ok "R6: ...it says the list could not be read, which is neither no workspace nor gone" "$(printf '%s' "$OUT" | grep -q "neither 'no workspace' nor 'workspace gone'" && echo 1 || echo 0)"
ok "R6: ...no write, no site.sh down, no nothing-to-remove, no done" "$([ "$(writes)" = 0 ] && [ ! -s "$T/stub.log" ] && ! printf '%s' "$OUT" | grep -qE 'nothing to remove|done, every part|no site one' && echo 1 || echo 0)"
ok "R10: ...the entry is read now (the shared state was read): yes or unknown, never a canary" "$([ "$(canaries)" = 0 ] && printf '%s' "$OUT" | grep -qE '^  entry: (yes|unknown)' && echo 1 || echo 0)"
# R6 read-back: everything is gone, then the list cannot be read (init call 4).
reset_state
STUB_CLEAR=1 run_site A "ok ok ok reg" 1 remove one
ok "R6: the read-back list fails after the parts are gone: exit non-zero (rc $RC)" "$([ "$RC" != 0 ] && echo 1 || echo 0)"
ok "R6: ...it does not say done, and says the list could not be read to confirm" "$(printf '%s' "$OUT" | grep -q 'could not be read to confirm the workspace is gone' && ! printf '%s' "$OUT" | grep -q 'done, every part' && echo 1 || echo 0)"
ok "R6: ...the stub down ran once (the remove got that far)" "$([ "$(grep -c '^down one' "$T/stub.log")" = 1 ] && echo 1 || echo 0)"
# control: the same run with every init ok reaches done (so the checks above can see a pass)
reset_state
STUB_CLEAR=1 run_site A "ok" 1 remove one
ok "control: with every init ok the same remove says done (rc $RC)" "$([ "$RC" = 0 ] && printf '%s' "$OUT" | grep -q 'done, every part is gone' && echo 1 || echo 0)"

# R6 on add: an unreadable list is a stop, never "no workspace" (which let the add go on).
reset_state
run_site A "ok reg" 1 add three
ok "R6: add: the workspace list cannot be read: exit 1, no site.sh up (rc $RC)" "$([ "$RC" = 1 ] && [ ! -s "$T/stub.log" ] && printf '%s' "$OUT" | grep -q 'the workspace list could not be read' && echo 1 || echo 0)"

# R5: update: init fails with a config error on the site root (call 3): it is the last Terraform call.
reset_state
run_site A "ok ok cfg" 1 update one
ok "R5: update: a failed site init stops the command (rc $RC)" "$([ "$RC" != 0 ] && echo 1 || echo 0)"
last=$(tail -1 "$T/tf.log")
ok "R5: ...the failed init is the LAST Terraform call (no workspace select, no output, no apply after it): [$last]" "$([ "$last" = "init -input=false -lockfile=readonly" ] && [ "$(inits)" = 3 ] && echo 1 || echo 0)"
ok "R5: ...a config error is not retried: 3 init calls in all (shared, list, site)" "$([ "$(inits)" = 3 ] && echo 1 || echo 0)"

# R8: the real site.sh down: init ok at the start, fails after the dispatcher was deleted (init call 2), a config error (one attempt).
reset_state
python3 -I - "$T/state.json" <<'PY'
import json, sys
s = json.load(open(sys.argv[1])); s["sites"]["one"]["script"] = None; s["sites"]["one"]["hyperdrive"] = None
json.dump(s, open(sys.argv[1], "w"))
PY
run_site B "ok cfg" 1 down one
rm -f "$T/rc.tmp"
OUT=$(env -i PATH="$T/bin:$PATH" HOME="$T/home" TMPDIR="${TMPDIR:-/tmp}" WFP_API="http://127.0.0.1:$(cat "$T/port")" CLOUDFLARE_API_TOKEN="$CT" NAMESPACE=wp-wfp ACCOUNT_ID=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa CF_RETRY_BASE_S=0 GONE_WAIT_S=1 GONE_POLL_S=1 \
  TF_LOG="$T/tf.log" TF_PLAN="$T/plan" STUB_WR="$T/wr.log" STATE="$T/state.json" PF_TF_INIT_DELAY_S=0 PF_TF_INIT_TRIES=1 bash "$T/rootB/deploy/wfp/site.sh" down one 2>&1); RC=$?
ok "R8: site.sh down: init fails after the dispatcher was deleted: exit 1 (rc $RC)" "$([ "$RC" = 1 ] && echo 1 || echo 0)"
ok "R8: ...it says what this run removed: the dispatcher, the user Worker, the search index, the Hyperdrive config" "$(printf '%s' "$OUT" | grep -q 'removed by this remove so far: dispatcher wp-one, user Worker site-one, search index, Hyperdrive config' && echo 1 || echo 0)"
ok "R8: ...what is still there (the site map entry and the bucket, by name) and that the dispatcher is gone" "$(printf '%s' "$OUT" | grep -q '  dispatcher: no' && printf '%s' "$OUT" | grep -q '  entry: yes' && printf '%s' "$OUT" | grep -q '  bucket: yes' && echo 1 || echo 0)"
ok "R8: ...and how to run it again" "$(printf '%s' "$OUT" | grep -q 'NOT fully removed: run deploy/wfp/site remove one again' && echo 1 || echo 0)"
ok "R8: ...no destroy, no workspace delete, one wr delete (the dispatcher) and nothing else" "$(! grep -qE 'destroy|WORKSPACE-DELETE' "$T/tf.log" && [ "$(grep -c '^wr delete' "$T/wr.log")" = 1 ] && echo 1 || echo 0)"
ok "R10: ...no canary in that output" "$([ "$(printf '%s' "$OUT" | grep -c CANARY)" = 0 ] && echo 1 || echo 0)"
printf '%s\n' "$OUT" | sed 's/^/   /' | tail -14
# R8, the second pass of a kind a remove: the first pass is named by site (SITE_REMOVE_DONE_BEFORE)
reset_state
python3 -I - "$T/state.json" <<'PY'
import json, sys
s = json.load(open(sys.argv[1])); s["sites"]["one"]["script"] = None; s["sites"]["one"]["hyperdrive"] = None
json.dump(s, open(sys.argv[1], "w"))
PY
printf 'cfg\n' > "$T/plan"; : > "$T/tf.log"
OUT=$(env -i PATH="$T/bin:$PATH" HOME="$T/home" TMPDIR="${TMPDIR:-/tmp}" WFP_API="http://127.0.0.1:$(cat "$T/port")" CLOUDFLARE_API_TOKEN="$CT" NAMESPACE=wp-wfp ACCOUNT_ID=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa CF_RETRY_BASE_S=0 \
  TF_LOG="$T/tf.log" TF_PLAN="$T/plan" STUB_WR="$T/wr.log" STATE="$T/state.json" PF_TF_INIT_DELAY_S=0 PF_TF_INIT_TRIES=1 SITE_REMOVE_DONE_BEFORE="the dispatcher, the user Worker (first pass)" bash "$T/rootB/deploy/wfp/site.sh" down one 2>&1); RC=$?
printf '%s\n' "$OUT" | sed 's/^/   /' | tail -12
ok "R8: the second pass fails at its first init: exit 1, and the first pass is named" "$([ "$RC" = 1 ] && printf '%s' "$OUT" | grep -q 'removed by this remove so far: the dispatcher, the user Worker (first pass); then nothing in this pass' && echo 1 || echo 0)"

# Mutants: the old behaviour back in a copy of the tree; the matching check must go red.
mutate() { # mutate <label> <file in tree A> <python old> <python new>
  python3 -I - "$T/rootA/deploy/wfp/$2" "$3" "$4" <<'PY' || { echo "FAIL MUTANT $1: the text to mutate is not in the file"; fails=$((fails + 1)); return 1; }
import sys
s = open(sys.argv[1]).read()
if s.count(sys.argv[2]) != 1:
    sys.exit(1)
open(sys.argv[1], "w").write(s.replace(sys.argv[2], sys.argv[3]))
PY
}
cp "$T/rootA/deploy/wfp/site" "$T/site.orig"
# M1: has_ws reads a failed list as "no workspace" again
mutate "has_ws" site 'local l; l=$(list_sites) || return 2;' 'local l; l=$(list_sites) || return 1;' || true
reset_state; run_site A "ok reg" 1 remove one
ok "MUTANT has_ws reads an unreadable list as no workspace: the R6 check goes red (it said: $(printf '%s' "$OUT" | grep -c "neither 'no workspace'") for the third answer)" "$(printf '%s' "$OUT" | grep -q "neither 'no workspace' nor 'workspace gone'" && echo 0 || echo 1)"
cp "$T/site.orig" "$T/rootA/deploy/wfp/site"
# M2: the read-back after the remove passes when the list cannot be read
mutate "read-back" site '    2) echo "site remove $s: the parts above were removed' '    9) echo "site remove $s: the parts above were removed' || true
reset_state; STUB_CLEAR=1 run_site A "ok ok ok reg" 1 remove one
ok "MUTANT the read-back accepts an unreadable list: the remove says done, so the R6 read-back check goes red" "$(printf '%s' "$OUT" | grep -q 'done, every part is gone' && echo 1 || echo 0)"
cp "$T/site.orig" "$T/rootA/deploy/wfp/site"
# M3: the add reads an unreadable list as "no workspace"
mutate "add" site '[ "$hw" != 2 ] || { echo "site $s: the workspace list could not be read (terraform init or workspace list failed); nothing was changed" >&2; exit 1; }
  if [ "$hw" = 0 ]' 'if [ "$hw" = 0 ]' || true
reset_state; run_site A "ok reg" 1 add three
ok "MUTANT the add goes on after an unreadable list: the refusal is gone (the add reached its next check), so the R6 add check goes red" "$(printf '%s' "$OUT" | grep -q 'the workspace list could not be read' && echo 0 || echo 1)"
cp "$T/site.orig" "$T/rootA/deploy/wfp/site"
# M4: a bare init (no status check) in ws_enter: update goes on after a failed init
mutate "ws_enter" site 'tfr_init site -input=false >/dev/null || { echo "site $1: terraform init of the site root failed (read the error above); stopping before any change" >&2; return 1; }' 'tfr_init site -input=false >/dev/null || true' || true
reset_state; run_site A "ok ok cfg" 1 update one
last=$(tail -1 "$T/tf.log")
ok "MUTANT init status ignored in ws_enter: terraform is called after the failed init, so the R5 check goes red (last call [$last])" "$([ "$last" != "init -input=false -lockfile=readonly" ] && echo 1 || echo 0)"
cp "$T/site.orig" "$T/rootA/deploy/wfp/site"

echo "$fails failing check(s)"
exit "$fails"
