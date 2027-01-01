#!/bin/bash
# #2182: a shared stack with no kv_namespace_id output (what a failed up.sh leaves) is an answer in the script's own words, and it
# stops non-zero before anything is removed. down.sh and site.sh used to end on a raw Terraform error (`Output "kv_namespace_id" not found`)
# and said nothing of their own; down.sh never said whether anything was left to remove.
# Offline: fake-account.py, a stand-in terraform whose `output -raw kv_namespace_id` and `show -json` answers are planned, a COPY of the deploy
# tree (down.sh runs against a stub site.sh; site.sh runs as shipped).
#   deploy/wfp/tests/kv-output-test.sh
# MUTANT lines put the old unchecked read back in a copy and expect the matching check to go red.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
T=$(mktemp -d "${TMPDIR:-/tmp}/kv-output.XXXXXX")
fails=0
ok() { if [ "$2" = 1 ]; then echo "PASS $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi; }
mkdir -p "$T/bin" "$T/home" "$T/root" "$T/real"
cp -R "$HERE/../.." "$T/root/deploy"; cp -R "$HERE/../.." "$T/real/deploy"
printf '#!/bin/bash\necho "$*" >> "$STUB_LOG"\nexit 0\n' > "$T/root/deploy/wfp/site.sh"; chmod +x "$T/root/deploy/wfp/site.sh"
cat > "$T/state.json" <<'JSON'
{"sites": {"one": {}}, "ns_list_shape": "top"}
JSON
python3 -I "$HERE/fake-account.py" "$T/port" "$T/state.json" & pid=$!
trap 'kill $pid 2>/dev/null; wait $pid 2>/dev/null; rm -rf "$T"' EXIT
for _ in $(seq 1 50); do [ -s "$T/port" ] && break; sleep 0.1; done
# $KV_MODE: ok (the output is there), absent (no such output, as after a failed up.sh), fail (the read itself fails, #5244). $STATE_MODE: empty or held.
cat > "$T/bin/terraform" <<'SH'
#!/bin/sh
echo "$*" >> "$TF_LOG"
case "$1" in
  init) exit 0 ;;
  output) case "$*" in
    "output -raw kv_namespace_id") if [ "$(cat "$TF_CFG/kv")" = ok ]; then printf 9d3c41aa0123456789abcdef01234567; else echo 'Error: Output "kv_namespace_id" not found' >&2; exit 1; fi ;;
    "output -json") case "$(cat "$TF_CFG/kv")" in
      ok) echo '{"kv_namespace_id":{"value":"9d3c41aa0123456789abcdef01234567"}}' ;;
      fail) echo 'Error: Failed to load state' >&2; exit 1 ;;
      *) echo '{}' ;; esac ;;
    *) printf 'x' ;; esac ;;
  show) if [ "$(cat "$TF_CFG/state")" = held ]; then echo '{"format_version":"1.0","values":{"root_module":{"resources":[{"address":"cloudflare_workers_for_platforms_dispatch_namespace.wfp","mode":"managed"}]}}}'; else echo '{"format_version":"1.0","values":{"root_module":{}}}'; fi ;;
  workspace) case "$2" in list) printf '* default\n  one\n' ;; delete) echo "WORKSPACE-DELETE" >> "$TF_LOG" ;; esac ;;
  destroy) echo "DESTROY" >> "$TF_LOG" ;;
  *) ;;
esac
exit 0
SH
chmod +x "$T/bin/terraform"; mkdir -p "$T/cfg"
# run <root> <kv mode> <state mode> <script> <args...>
run() {
  local root=$1 kv=$2 st=$3 script=$4; shift 4
  rm -f "$T/state.json.writes"; : > "$T/tf.log"; : > "$T/stub.log"; printf '%s' "$kv" > "$T/cfg/kv"; printf '%s' "$st" > "$T/cfg/state"
  OUT=$(env -i PATH="$T/bin:$PATH" HOME="$T/home" TMPDIR="${TMPDIR:-/tmp}" WFP_API="http://127.0.0.1:$(cat "$T/port")" \
    CLOUDFLARE_API_TOKEN=tok NAMESPACE=wp-wfp ACCOUNT_ID=32ce15b8c0ffee001122334455667788 CF_RETRY_BASE_S=0 GONE_WAIT_S=1 GONE_POLL_S=1 \
    TF_LOG="$T/tf.log" TF_CFG="$T/cfg" STUB_LOG="$T/stub.log" PF_TF_INIT_DELAY_S=0 PF_TF_INIT_TRIES=1 SITES=one \
    timeout 120 bash "$T/$root/deploy/wfp/$script" "$@" 2>&1)
  RC=$?; [ -z "${DBG-}" ] || { echo "--- $script $* rc $RC"; printf "%s\n" "$OUT" | sed "s/^/    /" | head -12; }
}
nochange() { [ ! -s "$T/state.json.writes" ] && [ ! -s "$T/stub.log" ] && ! grep -qE 'DESTROY|WORKSPACE-DELETE|^destroy' "$T/tf.log" && echo 1 || echo 0; }
own() { printf '%s' "$OUT" | grep -q "$1" && ! printf '%s' "$OUT" | grep -q 'Output "kv_namespace_id" not found' && echo 1 || echo 0; }

run root absent empty down.sh
ok "down.sh, no kv_namespace_id output, an empty shared state: exit non-zero (rc $RC)" "$([ "$RC" != 0 ] && echo 1 || echo 0)"
ok "down.sh, empty state: says in its own words the output is missing (no raw Terraform error)" "$(own 'the shared stack has no kv_namespace_id output')"
ok "down.sh, empty state: says there is nothing left to remove" "$(own 'there is nothing left in it to remove')"
ok "down.sh, empty state: removed nothing (no API write, no site.sh, no destroy)" "$(nochange)"
run root absent held down.sh
ok "down.sh, no output, a state that still holds a resource: exit non-zero (rc $RC), says what is left and that none was removed" "$([ "$RC" != 0 ] && printf '%s' "$OUT" | grep -q 'still holds 1 resource' && [ "$(own 'none of them was removed')" = 1 ] && [ "$(nochange)" = 1 ] && echo 1 || echo 0)"
run root ok empty down.sh
ok "control: down.sh with the output present goes past the read (no missing-output line)" "$(printf '%s' "$OUT" | grep -q 'no kv_namespace_id output' && echo 0 || echo 1)"
run real absent empty site.sh down one
ok "site.sh down, no kv_namespace_id output: exit non-zero (rc $RC), own words, nothing changed" "$([ "$RC" != 0 ] && [ "$(own 'the shared stack has no kv_namespace_id output')" = 1 ] && [ "$(nochange)" = 1 ] && echo 1 || echo 0)"
run real fail empty site.sh down one
ok "site.sh down, a failed read of the shared outputs: exit non-zero (rc $RC), says the read failed, nothing changed (#5244)" "$([ "$RC" = 1 ] && [ "$(own 'the shared Terraform outputs did not read')" = 1 ] && [ "$(own 'no kv_namespace_id output')" = 0 ] && [ "$(nochange)" = 1 ] && echo 1 || echo 0)"
run real fail empty site.sh up one
ok "site.sh up, a failed read of the shared outputs: exit 2 (rc $RC), says the read failed, nothing changed (#5244)" "$([ "$RC" = 2 ] && [ "$(own 'the shared Terraform outputs did not read')" = 1 ] && [ "$(nochange)" = 1 ] && ! grep -qE '^(apply|workspace)' "$T/tf.log" && echo 1 || echo 0)"

mutate() { # mutate <label> <root> <file> <old> <new>
  python3 -I - "$T/$2/deploy/wfp/$3" "$4" "$5" <<'PY' || { echo "FAIL MUTANT $1: the text to mutate is not in the file"; fails=$((fails + 1)); return 1; }
import sys
s = open(sys.argv[1]).read()
if s.count(sys.argv[2]) != 1:
    sys.exit(1)
open(sys.argv[1], "w").write(s.replace(sys.argv[2], sys.argv[3]))
PY
}
mutate "down" root down.sh 'if ! KV_ID=$(tfr shared output -raw kv_namespace_id 2>/dev/null) || [ -z "$KV_ID" ]; then' 'KV_ID=$(tfr shared output -raw kv_namespace_id)
if false; then' && {
  run root absent empty down.sh
  ok "MUTANT down.sh with the old unchecked read: the own-words line is gone, so the check goes red" "$([ "$(own 'the shared stack has no kv_namespace_id output')" = 0 ] && echo 1 || echo 0)"
}
mutate "site" real site.sh 'if ! KV_ID=$(shared_output kv_namespace_id); then' 'KV_ID=$(tfr shared output -raw kv_namespace_id)
if false; then' && {
  run real absent empty site.sh down one
  ok "MUTANT site.sh with the old unchecked read: the own-words line is gone, so the check goes red" "$([ "$(own 'the shared stack has no kv_namespace_id output')" = 0 ] && echo 1 || echo 0)"
}
echo "$fails failing check(s)"
exit "$fails"
