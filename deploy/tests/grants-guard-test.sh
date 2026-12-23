#!/usr/bin/env bash
# az1212 #2305 (ernst F9): deploy.sh VARIANT=a has a grants guard in the product path (deploy/lib/grants-guard.sh).
# Offline: a stub curl answers from $STUB_CODE / $STUB_BODY and counts its calls. Security surface: each refusal path goes red
# against a MUTANT of the lib (an edited copy, shown to differ), and the deploy.sh wiring goes red when the call is removed.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
LIB="$ROOT/deploy/lib/grants-guard.sh"
DEPLOY="$ROOT/deploy/deploy.sh"
fails=0
ok() { if [ "$2" = 1 ]; then echo "  ok   $1"; else echo "  FAIL $1"; fails=$((fails + 1)); fi; }
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
export GRANTS_RETRY_S=0 CALLS="$T/calls" ROOT
curl() { # the stub: writes STUB_BODY to the -o file, prints STUB_CODE, never prints the token from stdin
  local o="" a; while [ $# -gt 0 ]; do case "$1" in -o) o=$2; shift ;; esac; shift; done
  cat >/dev/null; echo x >> "$CALLS"
  if [ "$(wc -l < "$CALLS" | tr -d ' ')" -le "${STUB_PRE:-0}" ]; then # the first STUB_PRE calls: the edge has not routed the script yet
    printf '%s' "$EDGE404" > "$o"; printf 404; return
  fi
  printf '%s' "$STUB_BODY" > "$o"; printf '%s' "$STUB_CODE"
}
EDGE404='<html><body>404 Not Found</body></html>' # the edge's own 404: not the runtime's text
RT404='/_sqlimport is for variant a only (MySQL through Hyperdrive)'
FULL='SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, DROP, REFERENCES, TRIGGER, CREATE TEMPORARY TABLES, LOCK TABLES'
GOOD_GEN='{"grants":["GRANT USAGE ON *.* TO `u`@`%`","GRANT ALL PRIVILEGES ON `pfsite1`.* TO `u`@`%`"],"database":"pfsite1"}'
GOOD_AZ='{"grants":["GRANT USAGE ON *.* TO `u`@`%`","GRANT '"$FULL"' ON `pfsite1`.* TO `u`@`%`"],"database":"pfsite1"}'
WIDE='{"grants":["GRANT USAGE ON *.* TO `u`@`%`","GRANT ALL PRIVILEGES ON `pfsite1`.* TO `u`@`%`","GRANT SELECT ON `pfsite2`.* TO `u`@`%`"],"database":"pfsite1"}'
GOPT_AZ='{"grants":["GRANT USAGE ON *.* TO `u`@`%`","GRANT '"$FULL"' ON `pfsite1`.* TO `u`@`%` WITH GRANT OPTION"],"database":"pfsite1"}'
STAR_AZ='{"grants":["GRANT '"$FULL"' ON *.* TO `u`@`%`"],"database":"pfsite1"}'
# chk <lib file> <HYPERDRIVE_PROVIDER or -> <code> <body>: the exit status of pf_grants_guard, and the calls it made
chk() {
  ( . "$1"; : > "$CALLS"; [ "$2" = - ] && unset HYPERDRIVE_PROVIDER || export HYPERDRIVE_PROVIDER=$2
    STUB_PRE=${5:-0} STUB_CODE=$3 STUB_BODY=$4 pf_grants_guard https://x.example tok pfsite1 >/dev/null 2>&1; echo $? )
}
suite() { # suite <lib>: prints the pass/fail of each case as 1 or 0 on one line each
  local L=$1
  [ "$(chk "$L" - 200 "$GOOD_GEN")" = 0 ] && echo 1 || echo 0                                # 1 generic: a clean answer passes
  [ "$(chk "$L" - 200 "$WIDE")" = 1 ] && echo 1 || echo 0                                    # 2 generic: a second schema is refused
  [ "$(chk "$L" azure 200 "$GOOD_AZ")" = 0 ] && echo 1 || echo 0                             # 3 azure: the exact allowlist passes
  [ "$(chk "$L" azure 200 "$GOPT_AZ")" = 1 ] && echo 1 || echo 0                             # 4 azure: WITH GRANT OPTION is refused (F6)
  [ "$(chk "$L" azure 200 "$STAR_AZ")" = 1 ] && echo 1 || echo 0                             # 5 azure: a grant on *.* is refused
  [ "$(chk "$L" azure 200 "$GOOD_GEN")" = 1 ] && echo 1 || echo 0                            # 6 azure: ALL PRIVILEGES is refused
  [ "$(chk "$L" - 200 "$GOPT_AZ")" = 0 ] && echo 1 || echo 0                                           # 7 generic mode is unchanged: this line passes on a non-azure host
  [ "$(chk "$L" - 409 "bulk MySQL import")" = 1 ] && [ "$(wc -l < "$CALLS" | tr -d ' ')" = 1 ] && echo 1 || echo 0   # 8 409: refused, one try
  [ "$(chk "$L" - 404 "$RT404")" = 1 ] && [ "$(wc -l < "$CALLS" | tr -d ' ')" = 1 ] && echo 1 || echo 0              # 9 the runtime's own 404: refused, one try
  [ "$(chk "$L" - 200 "<html>")" = 1 ] && echo 1 || echo 0                                   # 10 200 and not JSON: refused
  [ "$(chk "$L" - 000 "")" = 1 ] && [ "$(wc -l < "$CALLS" | tr -d ' ')" = 3 ] && echo 1 || echo 0                    # 11 a timeout: 3 tries, refused
  [ "$(chk "$L" - 502 "")" = 1 ] && [ "$(wc -l < "$CALLS" | tr -d ' ')" = 3 ] && echo 1 || echo 0                    # 12 a 502: 3 tries, refused
  [ "$(chk "$L" - 403 "$GOOD_GEN")" = 1 ] && echo 1 || echo 0                                # 13 a 403 that carries a clean body is still refused
  [ "$(chk "$L" - 200 "$GOOD_GEN" 2)" = 0 ] && [ "$(wc -l < "$CALLS" | tr -d ' ')" = 3 ] && echo 1 || echo 0        # 14 edge 404 twice, then 200 with good grants: passes
  [ "$(chk "$L" - 200 "$WIDE" 2)" = 1 ] && [ "$(wc -l < "$CALLS" | tr -d ' ')" = 3 ] && echo 1 || echo 0            # 15 edge 404 twice, then 200 with wide grants: still refused
  [ "$(chk "$L" - 404 "$EDGE404")" = 1 ] && [ "$(wc -l < "$CALLS" | tr -d ' ')" = 10 ] && echo 1 || echo 0          # 16 edge 404 on every try: refused after 10 tries
  [ "$(chk "$L" - 404 "")" = 1 ] && [ "$(wc -l < "$CALLS" | tr -d ' ')" = 10 ] && echo 1 || echo 0                  # 17 an empty 404 is an edge 404: 10 tries, refused
  [ "$(chk "$L" - 200 "$GOOD_GEN" 9)" = 0 ] && [ "$(wc -l < "$CALLS" | tr -d ' ')" = 10 ] && echo 1 || echo 0       # 18 routed only at the tenth ask (90 s): passes
}
NAMES=("generic: a clean answer passes" "generic: a second schema is refused" "azure: the exact allowlist passes" "azure: WITH GRANT OPTION is refused (F6)"
  "azure: a grant on *.* is refused" "azure: ALL PRIVILEGES is refused" "generic mode is unchanged (no GRANT OPTION rule off Azure)" "409 is refused, one try" "the runtime own 404 is refused, one try"
  "200 with a body that is not JSON is refused" "a timeout is retried 3 times, then refused" "a 502 is retried 3 times, then refused" "a 403 with a clean body is still refused (the status decides first)"
  "an edge 404 twice, then a clean 200: passes (3 calls)" "an edge 404 twice, then wide grants: refused" "an edge 404 on every try: refused after 10 tries" "an empty 404 body is an edge 404: 10 tries, refused"
  "an edge 404 nine times, then a clean 200: passes (10 calls)")
i=0
while read -r r; do ok "${NAMES[$i]}" "$r"; i=$((i + 1)); done < <(suite "$LIB")

# #2748: the body echo under a UTF-8 locale. BSD tr stops on an invalid byte; GNU tr does not, so CI (Linux) needs a tr that
# behaves like BSD tr to see the red.
echo_body() { # echo_body <lib>: the guard's stderr for a 403 whose body carries an invalid byte
  ( . "$1"; : > "$CALLS"
    tr() { if [ "${LC_ALL:-}" != C ] && [ "$1" = -c ]; then echo 'tr: Illegal byte sequence' >&2; return 1; fi; command tr "$@"; }
    STUB_CODE=403 STUB_BODY=$(printf 'before\377after') pf_grants_guard https://x.example tok pfsite1 2>&1 >/dev/null )
}
ok "the body echo survives an invalid UTF-8 byte (LC_ALL=C)" "$(echo_body "$LIB" | LC_ALL=C grep -qF '(body: before?after)' && echo 1 || echo 0)"
sed 's/LC_ALL=C tr -c/tr -c/' "$LIB" > "$T/noc.sh"
ok "mutant 'tr without LC_ALL=C' loaded (differs from the lib)" "$(cmp -s "$LIB" "$T/noc.sh" && echo 0 || echo 1)"
ok "mutant 'tr without LC_ALL=C' cuts the echo short" "$(echo_body "$T/noc.sh" | LC_ALL=C grep -qF '(body: before?after)' && echo 0 || echo 1)"

# MUTANTS of the lib: each must LOAD (differ) and turn at least one case red.
mut() { # mut <label> <old> <new>
  local label=$1 old=$2 new=$3 m="$T/m.sh" r any=0 j=0
  python3 -I - "$LIB" "$m" "$old" "$new" <<'PY' || { ok "mutant '$label': its edit target is in the lib exactly once" 0; return; }
import sys
t = open(sys.argv[1]).read()
if t.count(sys.argv[3]) != 1: sys.exit(1)
open(sys.argv[2], "w").write(t.replace(sys.argv[3], sys.argv[4]))
PY
  ok "mutant '$label' loaded (differs from the lib)" "$(cmp -s "$LIB" "$m" && echo 0 || echo 1)"
  while read -r r; do [ "$r" = 0 ] && any=1; j=$((j + 1)); done < <(suite "$m")
  ok "mutant '$label' turns a case red" "$any"
}
mut "a non-200 passes" 'if [ "$code" != 200 ]; then' 'if false; then'
mut "azure mode never selected" '[ "${HYPERDRIVE_PROVIDER:-}" != azure ] || mode=(--azure)' ':'
mut "an edge 404 is not retried" '[ "$2" -lt 10 ]' '[ "$2" -lt 1 ]'
mut "an edge 404 gets only six tries (50 s)" '[ "$2" -lt 10 ]' '[ "$2" -lt 6 ]'
mut "an edge 404 gets more tries than the bound" '[ "$2" -lt 10 ]' '[ "$2" -lt 12 ]'
mut "the runtime own 404 is retried" "! grep -qF '/_sqlimport is for variant a only' \"\$3\" &&" 'true &&'
mut "no retry on a 5xx" '5*|000) [' 'XX) ['
mut "any status is retried" '*) return 1 ;;' '*) [ "$2" -lt 10 ] ;;'
mut "the guard result is ignored" '< "$f" && rc=0' '< "$f"; rc=0'

# Wiring: deploy.sh runs the guard for variant a, after the origin check and the token, and BEFORE the install.
oc=$(grep -n '^origin_check "\$URL" "\$SITE_ORIGIN" || exit 1' "$DEPLOY" | tail -1 | cut -d: -f1)
gg=$(grep -n 'pf_grants_guard "\$URL" "\$SPIKE_TOKEN" "\$MYSQL_DATABASE"' "$DEPLOY" | head -1 | cut -d: -f1)
ins=$(grep -n '^install_wordpress "\$URL" || exit 1' "$DEPLOY" | head -1 | cut -d: -f1)
ok "deploy.sh: the origin check, then the grants guard, then the install" "$([ -n "$oc" ] && [ -n "$gg" ] && [ -n "$ins" ] && [ "$oc" -lt "$gg" ] && [ "$gg" -lt "$ins" ] && echo 1 || echo 0)"
ok "deploy.sh: the guard is for VARIANT=a only" "$(sed -n "$((gg - 4)),$((gg))p" "$DEPLOY" | grep -q 'if \[ "\$VARIANT" = a \]; then' && echo 1 || echo 0)"
ok "deploy.sh: a refusal exits 1 (the install never runs)" "$(grep -F 'REFUSED (the grants guard, #2305); nothing was installed' "$DEPLOY" | grep -q 'exit 1' && echo 1 || echo 0)"
# the wiring check goes red on a deploy.sh without the call
grep -v 'pf_grants_guard "\$URL"' "$DEPLOY" > "$T/deploy-nogg.sh"
gg2=$(grep -n 'pf_grants_guard "\$URL" "\$SPIKE_TOKEN" "\$MYSQL_DATABASE"' "$T/deploy-nogg.sh" | head -1 | cut -d: -f1)
ok "mutant: a deploy.sh with the guard call removed is caught by the wiring check (no call found)" "$([ -z "$gg2" ] && echo 1 || echo 0)"
ok "kind-a.sh passes --azure to the guard when HYPERDRIVE_PROVIDER=azure" "$(grep -c 'grants_check.py" "\$MYSQL_DATABASE" --azure' "$ROOT/deploy/wfp/kind-a.sh" | grep -qx 1 && echo 1 || echo 0)"
[ "$fails" = 0 ] && echo "grants-guard-test: all ok" || { echo "grants-guard-test: $fails failed"; exit 1; }
