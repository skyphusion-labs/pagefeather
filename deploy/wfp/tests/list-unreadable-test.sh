#!/bin/bash
# #2164 (TM-FI1211-38): an unreadable workspace list is a THIRD answer in every caller of list_sites: it stops non-zero and
# changes nothing. It is never read as "no sites" (site update --all said "updated: none" and exited 0; down.sh went on to the
# shared pieces).
# Offline: fake-account.py (the API, which logs every write), a stand-in terraform whose init outcome is planned per call, and a
# COPY of the deploy tree whose site.sh is a stub that logs. Callers: site update --all, down.sh, cross.sh, isolation.sh and
# measure-activation.sh (the last three read the list through a pipe or a substitution).
#   deploy/wfp/tests/list-unreadable-test.sh
# MUTANT lines put the old behaviour back in a copy and expect the matching check to go red.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
T=$(mktemp -d "${TMPDIR:-/tmp}/list-unreadable.XXXXXX")
fails=0
ok() { if [ "$2" = 1 ]; then echo "PASS $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi; }
mkdir -p "$T/bin" "$T/home" "$T/root"
cp -R "$HERE/../.." "$T/root/deploy"
printf '#!/bin/bash\necho "$*" >> "$STUB_LOG"\nexit 0\n' > "$T/root/deploy/wfp/site.sh"
printf '#!/bin/bash\necho "wr $*" >> "$STUB_LOG"\nexit 0\n' > "$T/root/deploy/wr"
chmod +x "$T/root/deploy/wfp/site.sh" "$T/root/deploy/wr"
mkdir -p "$T/root/tests"; ln -s "$HERE/../../../tests/prod-guard.sh" "$T/root/tests/prod-guard.sh"   # #2067: cross, isolation and measure-activation run the harness guard first
cat > "$T/state.json" <<'JSON'
{"sites": {"one": {}, "two": {}}, "ns_list_shape": "top"}
JSON
python3 -I "$HERE/fake-account.py" "$T/port" "$T/state.json" & pid=$!
trap 'kill $pid 2>/dev/null; wait $pid 2>/dev/null; rm -rf "$T"' EXIT
for _ in $(seq 1 50); do [ -s "$T/port" ] && break; sleep 0.1; done

# The stand-in terraform. $TF_PLAN holds one word per init call (the last repeats): ok or reg (a registry failure).
cat > "$T/bin/terraform" <<'SH'
#!/bin/sh
echo "$*" >> "$TF_LOG"
case "$1" in
  init)
    n=$(grep -c '^init' "$TF_LOG"); w=$(awk -v n="$n" '{ print (n <= NF) ? $n : $NF }' "$TF_PLAN")
    case "$w" in
      ok) exit 0 ;;
      *) echo "Error: Failed to query available provider packages: could not query provider registry" >&2; exit 1 ;;
    esac ;;
  output) case "$*" in "output -raw kv_namespace_id") printf 9d3c41aa0123456789abcdef01234567 ;; "output -json") echo '{"kv_namespace_id":{"value":"9d3c41aa0123456789abcdef01234567"}}' ;; *) printf 'x' ;; esac ;;
  workspace) case "$2" in list) printf '* default\n  one\n  two\n' ;; select) ;; delete) echo "WORKSPACE-DELETE" >> "$TF_LOG" ;; esac ;;
  destroy) echo "DESTROY" >> "$TF_LOG" ;;
  state) case "$2" in list) echo "cloudflare_workers_kv_namespace.sites" ;; esac ;;
  *) ;;
esac
exit 0
SH
chmod +x "$T/bin/terraform"

# run <plan> <script> <args...>: OUT is stdout+stderr, RC the exit status. Extra environment words in ENVX.
run() {
  local plan=$1 script=$2; shift 2
  rm -f "$T/state.json.writes"; : > "$T/tf.log"; : > "$T/stub.log"; printf '%s\n' "$plan" > "$T/plan"
  OUT=$(env -i PATH="$T/bin:$PATH" HOME="$T/home" TMPDIR="${TMPDIR:-/tmp}" WFP_API="http://127.0.0.1:$(cat "$T/port")" \
    CLOUDFLARE_API_TOKEN=tok NAMESPACE=wp-wfp ACCOUNT_ID=32ce15b8c0ffee001122334455667788 CF_RETRY_BASE_S=0 GONE_WAIT_S=1 GONE_POLL_S=1 \
    TF_LOG="$T/tf.log" TF_PLAN="$T/plan" STUB_LOG="$T/stub.log" PF_TF_INIT_DELAY_S=0 PF_TF_INIT_TRIES=1 ${ENVX-} \
    bash "$T/root/deploy/wfp/$script" "$@" 2>&1)
  RC=$?; [ -z "${DBG-}" ] || { echo "--- $script $* rc $RC"; printf "%s\n" "$OUT" | sed "s/^/    /" | head -12; }
}
writes() { cat "$T/state.json.writes" 2>/dev/null | wc -l | tr -d ' '; }
nodel() { # 1 when nothing was deleted or destroyed: no API write, no stub call, no destroy, no workspace delete
  [ "$(writes)" = 0 ] && [ ! -s "$T/stub.log" ] && ! grep -qE 'DESTROY|WORKSPACE-DELETE|^destroy' "$T/tf.log" && echo 1 || echo 0
}
unread() { printf '%s' "$OUT" | grep -q 'the workspace list could not be read' && echo 1 || echo 0; }

# site update --all: the shared init is call 1 (ok), the list is call 2 (fails).
run "ok reg" site update --all
ok "update --all: the list cannot be read: exit non-zero (rc $RC)" "$([ "$RC" != 0 ] && echo 1 || echo 0)"
ok "update --all: ...it does not say updated: none, and no site was updated" "$(printf '%s' "$OUT" | grep -q 'updated:' && echo 0 || echo 1)"
ok "update --all: ...it says the list could not be read, and nothing was changed" "$([ "$(unread)" = 1 ] && [ "$(nodel)" = 1 ] && echo 1 || echo 0)"
# down.sh with SITES unset: the first init (the list) fails.
run reg down.sh
ok "down.sh: the list cannot be read: exit non-zero (rc $RC)" "$([ "$RC" != 0 ] && echo 1 || echo 0)"
ok "down.sh: ...zero deletes: no API write, no site.sh down, no destroy, no workspace delete" "$([ "$(nodel)" = 1 ] && echo 1 || echo 0)"
ok "down.sh: ...it says the list could not be read and nothing was removed, and never says no sites" "$([ "$(unread)" = 1 ] && printf '%s' "$OUT" | grep -q 'nothing was removed' && ! printf '%s' "$OUT" | grep -qE '^sites: none|every name above is gone' && echo 1 || echo 0)"
# The three scripts that run after a shared init: init 1 is the harness guard's (#2067), init 2 the shared init, init 3 (the list) fails.
for sc in cross.sh isolation.sh measure-activation.sh; do
  run "ok ok reg" "$sc"
  ok "$sc: the list cannot be read: exit non-zero (rc $RC)" "$([ "$RC" != 0 ] && echo 1 || echo 0)"
  ok "$sc: ...it says the list could not be read, not that a site is missing, and nothing was changed" "$([ "$(unread)" = 1 ] && ! printf '%s' "$OUT" | grep -qE 'needs (exactly )?the sites|run up.sh first' && [ "$(nodel)" = 1 ] && echo 1 || echo 0)"
done
# controls: with every init ok the list is read, so the checks above can see a pass.
run ok down.sh
ok "control: down.sh with a readable list names the sites and goes past the list (rc $RC)" "$(printf '%s' "$OUT" | grep -q '^sites: one two' && [ "$(unread)" = 0 ] && echo 1 || echo 0)"
run ok site update --all
ok "control: update --all with a readable list reaches its summary line (it began with every site)" "$(printf '%s' "$OUT" | grep -q 'update --all: updated:' && echo 1 || echo 0)"
run ok isolation.sh
ok "control: isolation.sh with a readable list is past the list check (no unreadable line)" "$([ "$(unread)" = 0 ] && echo 1 || echo 0)"

# Mutants: the old behaviour back in a copy of the tree; the matching check must go red (and the edit must have loaded).
mutate() { # mutate <label> <file> <old> <new>
  python3 -I - "$T/root/deploy/wfp/$2" "$3" "$4" <<'PY' || { echo "FAIL MUTANT $1: the text to mutate is not in the file"; fails=$((fails + 1)); return 1; }
import sys
s = open(sys.argv[1]).read()
if s.count(sys.argv[2]) != 1:
    sys.exit(1)
open(sys.argv[1], "w").write(s.replace(sys.argv[2], sys.argv[3]))
PY
}
for f in site down.sh; do cp "$T/root/deploy/wfp/$f" "$T/$f.orig"; done
# M1: the old update --all line: the list inside an argument list
mutate "update-all" site 'ws_all=$(list_sites) || { echo "site update --all: the workspace list could not be read (terraform init or workspace list failed); nothing was changed" >&2; exit 1; }
    # shellcheck disable=SC2086
    update_all update_one $ws_all; exit $?' 'update_all update_one $(list_sites); exit $?' && {
  run "ok reg" site update --all
  ok "MUTANT update --all reads the list in an argument list: it exits 0 with updated: none (rc $RC), so the check goes red" "$([ "$RC" = 0 ] && printf '%s' "$OUT" | grep -q 'updated: none' && echo 1 || echo 0)"
  cp "$T/site.orig" "$T/root/deploy/wfp/site"
}
# M2: the old down.sh line: the list through a pipe, no explicit stop
mutate "down" down.sh 'if [ -z "${SITES+x}" ]; then
  LISTED=$(list_sites) || { echo "down.sh: the workspace list could not be read (terraform init or workspace list failed); nothing was removed" >&2; exit 1; }
  SITES=$(printf '"'"'%s\n'"'"' "$LISTED" | tr '"'"'\n'"'"' '"'"' '"'"')
fi' 'SITES=${SITES-$(list_sites | tr '"'"'\n'"'"' '"'"' '"'"')}' && {
  run reg down.sh
  ok "MUTANT down.sh without the explicit stop: the stop line is gone, so the check goes red" "$([ "$(unread)" = 0 ] && echo 1 || echo 0)"
  cp "$T/down.sh.orig" "$T/root/deploy/wfp/down.sh"
}
echo "$fails failing check(s)"
exit "$fails"
