#!/bin/bash
# #1749: `deploy/wfp/site remove` and the PlanetScale database onboard made (deploy/wfp/ps-db.sh).
# Offline: fake-account.py, a stand-in terraform, a fake pscale on PATH, and a COPY of the deploy tree with stand-ins for
# site.sh (records its calls and clears the site on the full run) and ps_record.py (the record). The real deploy/wfp/site
# and ps-db.sh run. The fake pscale follows the contract measured on pscale 0.360.0 (see ps-db.sh ps_api).
#   psa  record, config on the database, login in the password list, DELETE_DATABASE=name: deleted, read back 404
#   psb  no record: kept, billing warning and the hand command, the remove goes on
#   psc  another Hyperdrive config uses the same host and database: REFUSED, kept
#   psd  no terminal and no DELETE_DATABASE: kept
#   pse  DELETE_DATABASE=wrong: kept
#   psf  the name typed on the terminal (WFP_CONFIRM_TTY): deleted; a wrong name: kept; stdin never counts
#   psg  the database reads 404 before the delete (no positive control): could not check, exit 1, nothing else removed
#   psh  the config login is not in the password list: kept
#   psi  the exit 42 path (WFP_NO_DB_DELETE=1): never deletes
#   psj  another config cannot be read: stops, exit 1, nothing deleted
#   psk  the delete does not take: exit 1, billing warning
#   psl  the config host is not a PlanetScale host: kept
#   psm  the record says an earlier remove deleted it: nothing to do
#   the service token reaches pscale only; terraform and site.sh never see it
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
T=$(mktemp -d)
export HOME="$T/home"; mkdir -p "$HOME" # the site lock is written under HOME (#5089): two test runs must not share it
mkdir -p "$T/root" "$T/ws" "$T/psd/db" "$T/psd/users" "$T/bin"
cp -R "$HERE/../.." "$T/root/deploy"
W=$T/root/deploy/wfp
SITE=$W/site
export T
cat > "$W/site.sh" <<'SH'
#!/bin/bash
# stand-in: down <name>; DOWN_STOP_BEFORE_HD=1 is the first run, the full run clears the site and its workspace
echo "$* stop=${DOWN_STOP_BEFORE_HD:-0} tokenenv=$(env | grep -c '^PLANETSCALE_SERVICE_TOKEN')" >> "$STUB_LOG"
if [ "${DOWN_STOP_BEFORE_HD:-0}" != 1 ]; then
  rm -f "$T/ws/$2"
  python3 -I - "$STATE" "$2" <<'PY'
import json, sys
s = json.load(open(sys.argv[1])); s["sites"][sys.argv[2]] = {}
json.dump(s, open(sys.argv[1], "w"))
PY
fi
exit 0
SH
chmod +x "$W/site.sh"
# the record: PSREC_<site> in files $T/rec/<site>.json (absent = none), mark-deleted logged
mkdir -p "$T/rec"
cat > "$W/ps_record.py" <<'PY'
import os, shutil, sys
b = sys.argv[2]; site = b[len("wp-wfp-"):-len("-media")]; f = os.path.join(os.environ["T"], "rec", site + ".json")
if sys.argv[1] == "get":
    if os.path.exists(f + ".unreadable"): sys.exit(1)
    if not os.path.exists(f): sys.exit(3)
    shutil.copy(f, sys.argv[3]); sys.exit(0)
if sys.argv[1] == "mark-deleted":
    open(os.path.join(os.environ["T"], "marked.log"), "a").write(site + "\n"); sys.exit(0)
sys.exit(2)
PY
# az1212 #2305: site remove asks for an Azure record first; a PlanetScale site has none (exit 3 = no record, so the PlanetScale path runs)
cat > "$W/az_record.py" <<'AZPY'
import sys
sys.exit(3 if sys.argv[1] == "get" else 2)
AZPY
cat > "$T/bin/terraform" <<'SH'
#!/bin/sh
echo "tf tokenenv=$(env | grep -c '^PLANETSCALE_SERVICE_TOKEN')" >> "$T/tf.log"
case "$*" in
  init*) exit 0 ;;
  "output -raw kv_namespace_id") printf kv1 ;;
  "output -json") echo '{"kv_namespace_id":{"value":"kv1"}}' ;;
  "workspace list") printf '* default\n'; for f in "$T"/ws/*; do [ -e "$f" ] && printf '  %s\n' "$(basename "$f")"; done; exit 0 ;;
  "workspace select default") rm -f "$T/sel"; exit 0 ;;
  "workspace select "*) n=${3}; [ -e "$T/ws/$n" ] || exit 1; echo "$n" > "$T/sel"; exit 0 ;;
  "output -raw hostname") echo 'Error: Output "hostname" not found' >&2; exit 1 ;;
  "output -raw hyperdrive_id") cat "$T/ws/$(cat "$T/sel")" ;;
  "output -raw data_hold") echo 'Error: Output "data_hold" not found' >&2; exit 1 ;;
  "state list") echo 'cloudflare_workers_kv_namespace.oc[0]' ;;
  *) echo "stand-in terraform: $* is not expected" >&2; exit 9 ;;
esac
SH
chmod +x "$T/bin/terraform"
# the fake pscale: state in $T/psd (db/<org>__<db>, users/<org>__<db>); logs every call
cat > "$T/bin/pscale" <<'SH'
#!/bin/bash
P=$T/psd
echo "$* | tok=${PLANETSCALE_SERVICE_TOKEN:+SET}" >> "$P/calls.log"
case "$1" in
  api)
    path=$2
    # measured contract (pscale 0.360.0): exists = exit 0 + JSON object; missing = exit 2, stderr "Error: HTTP 404 Not Found",
    # stdout {"code":"not_found","message":"Not Found"}; the password list is paged and each item carries plain_text.
    missing() { if [ -n "${PS_API_ODD:-}" ]; then echo "404 not found (odd)" >&2; exit 1; fi; if [ -n "${PS_API_STDERR_ONLY:-}" ]; then echo "Error: HTTP 404 Not Found" >&2; exit 2; fi; echo '{"code":"not_found","message":"Not Found"}'; echo "Error: HTTP 404 Not Found" >&2; exit 2; }
    # #1964 (measured 2026-12-08 on a live database): a query string IN the path is not a query to pscale api; it answers
    # {"status":404,"error":"Not Found"}, exit 2. Paging is the -Q page=<n> flag (absent: page 1).
    case "$path" in *'?'*) echo '{"status":404,"error":"Not Found"}'; echo "Error: HTTP 404 Not Found" >&2; exit 2 ;; esac
    pg=1; if [ "${3:-}" = -Q ]; then [[ "${4:-}" =~ ^page=([0-9]+)$ ]] || { echo "unexpected query: ${4:-}" >&2; exit 2; }; pg=${BASH_REMATCH[1]}; elif [ -n "${3:-}" ]; then echo "unexpected api args: $*" >&2; exit 2; fi
    if [[ "$path" =~ ^organizations/([a-z0-9_-]+)/databases/([a-z0-9_-]+)/branches/main/passwords$ ]]; then
      k="${BASH_REMATCH[1]}__${BASH_REMATCH[2]}"; per=${PS_PW_PER_PAGE:-100}
      [ -e "$P/db/$k" ] || missing
      n=$(grep -c . "$P/users/$k"); tp=$(( (n + per - 1) / per )); [ "$tp" -ge 1 ] || tp=1
      printf '{"current_page":%s,"total_pages":%s,"total_count":%s,"data":[' "$pg" "$tp" "$n"
      i=0; first=1
      while read -r u flag; do
        [ -n "$u" ] || continue; i=$((i + 1))
        [ "$i" -gt $(( (pg - 1) * per )) ] && [ "$i" -le $(( pg * per )) ] || continue
        [ $first = 1 ] || printf ','; first=0
        del=null; exp=false; [ "$flag" = deleted ] && del='"2026-01-01T00:00:00Z"'; [ "$flag" = expired ] && exp=true
        printf '{"username":"%s","name":"hd","role":"admin","deleted_at":%s,"expired":%s,"plain_text":"SECRETPLAIN"}' "$u" "$del" "$exp"
      done < "$P/users/$k"
      printf ']}\n'; exit 0
    fi
    if [[ "$path" =~ ^organizations/([a-z0-9_-]+)/databases/([a-z0-9_-]+)$ ]]; then
      k="${BASH_REMATCH[1]}__${BASH_REMATCH[2]}"
      [ -e "$P/db/$k" ] && { printf '{"name":"%s","cloudflare_billed":true}\n' "${BASH_REMATCH[2]}"; exit 0; }
      missing
    fi
    echo "unexpected api path" >&2; exit 2 ;;
  database)
    # database delete --org O --force -- DB
    [ "$2" = delete ] && [ "$3" = --org ] && [ "$5" = --force ] && [ "$6" = -- ] || { echo "unexpected delete shape: $*" >&2; exit 2; }
    echo "DELETE $4 $7" >> "$P/delete.log"
    [ -z "${PS_DELETE_STICKS:-}" ] && rm -f "$P/db/$4__$7"
    exit 0 ;;
esac
echo "unexpected pscale call: $*" >&2; exit 2
SH
chmod +x "$T/bin/pscale"
export STATE=$T/state.json STUB_LOG=$T/stub.log
HD=psdb-host.us-east-1.connect.psdb.cloud
mkhd() { printf '%032x' "$1"; }
cat > "$STATE" <<JSON
{"sites": {}, "ns_list_shape": "top"}
JSON
# addsite <name> <hd number> <host> <database> <user> [extra json members]
addsite() {
  local n=$1 id; id=$(mkhd "$2"); echo "$id" > "$T/ws/$n"
  python3 -I - "$STATE" "$n" "$id" "$3" "$4" "$5" "${6:-}" <<'PY'
import json, sys
st, n, i, host, db, user, extra = sys.argv[1:8]
s = json.load(open(st))
site = {"hyperdrive": i, "ockv": "oc" + i[-4:], "entry": json.dumps({"script": "site-" + n}), "bucket": [], "hd_origin": {"host": host, "database": db, "user": user}}
if extra: site.update(json.loads(extra))
s["sites"][n] = site
json.dump(s, open(st, "w"))
PY
}
addrec() { printf '{"v":1,"org":"%s","database":"%s","made_by":"%s"%s}\n' "$2" "$3" "${4:-onboard}" "${5:-}" > "$T/rec/$1.json"; }
adddb() { touch "$T/psd/db/$1__$2"; printf '%s\n' "${@:3}" > "$T/psd/users/$1__$2"; }  # args after the db: "user" or "user deleted|expired"

python3 -I "$HERE/fake-account.py" "$T/port" "$STATE" & pid=$!
trap 'kill $pid 2>/dev/null; wait $pid 2>/dev/null; rm -rf "$T"' EXIT
for _ in $(seq 1 50); do [ -s "$T/port" ] && break; sleep 0.1; done
export PATH="$T/bin:$PATH" WFP_API="http://127.0.0.1:$(cat "$T/port")" CLOUDFLARE_API_TOKEN=test NAMESPACE=wp-wfp ACCOUNT_ID=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
export GONE_WAIT_S=1 GONE_POLL_S=1 PS_GONE_TRIES=2 PS_GONE_POLL_S=1
export PLANETSCALE_SERVICE_TOKEN=svc-token-value PLANETSCALE_SERVICE_TOKEN_ID=svc-id
unset CLOUDFLARE_ACCOUNT_ID WFP_STATE DELETE_DATABASE WFP_NO_DB_DELETE WFP_CONFIRM_TTY
fails=0
check() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1: got [$2], want [$3]"; fails=$((fails + 1)); fi; }
# runcase <label> <site> <want rc> <deleted yes|no> <must match> <must NOT match> <env assignments...>
runcase() {
  local label=$1 s=$2 wantrc=$3 wantdel=$4 yes=$5 no=$6 rc out del full; shift 6
  rm -f "$T/psd/delete.log" "$T/psd/calls.log" "$STUB_LOG" "$T/marked.log"
  out=$(env "$@" "$SITE" remove "$s" </dev/null 2>&1); rc=$?
  del=no; [ -s "$T/psd/delete.log" ] && del=yes
  full=no; grep -q "^down $s stop=0" "$STUB_LOG" 2>/dev/null && full=yes
  local ok=1
  [ "$rc" = "$wantrc" ] && [ "$del" = "$wantdel" ] || ok=0
  [ -z "$yes" ] || printf '%s' "$out" | grep -q -- "$yes" || ok=0
  [ -z "$no" ] || ! printf '%s' "$out" | grep -q -- "$no" || ok=0
  if [ $ok = 1 ]; then echo "PASS $label: exit $rc, database deleted $del, full down $full"; else echo "FAIL $label: exit $rc (want $wantrc), deleted $del (want $wantdel); match [$yes] not [$no]"; fails=$((fails + 1)); fi
  printf '%s\n' "$out" | sed 's/^/   /'
}
GOOD='{"x":1}'
# psa: the happy path, and the order and the token
addsite psa 1 "$HD" dba u1; addrec psa org1 dba; adddb org1 dba u1 u2
runcase "psa deleted by DELETE_DATABASE=name" psa 0 yes "is gone (read back HTTP 404 after HTTP 200 before)" "" DELETE_DATABASE=dba
check "  the delete call is exactly: database delete --org org1 --force -- dba" "$(cat "$T/psd/delete.log")" "DELETE org1 dba"
check "  order: down (stop before the Hyperdrive config), then the delete, then the full down" "$(grep -c '^down psa stop=1' "$STUB_LOG")$(grep -c '^down psa stop=0' "$STUB_LOG")" "11"
check "  the service token reached pscale" "$(grep -c 'tok=SET' "$T/psd/calls.log")" "$(wc -l < "$T/psd/calls.log" | tr -d ' ')"
check "  site.sh and terraform never saw the service token" "$(grep -c 'tokenenv=0' "$STUB_LOG")/$(grep -c 'tokenenv=0' "$T/tf.log")/$(grep -vc 'tokenenv=0' "$STUB_LOG")/$(grep -vc 'tokenenv=0' "$T/tf.log")" "2/$(wc -l < "$T/tf.log" | tr -d ' ')/0/0"
check "  the record was marked deleted" "$(cat "$T/marked.log")" "psa"
# psb: no record
addsite psb 2 "$HD" dbb u1; adddb org1 dbb u1
runcase "psb no record: kept, warning and hand command, remove goes on" psb 0 no "KEEPS BILLING until it is. To delete it by hand: pscale database delete dbb --org" "" DELETE_DATABASE=dbb
check "  the full down still ran" "$(grep -c '^down psb stop=0' "$STUB_LOG")" 1
# psc: shared
addsite psc 3 "$HD" dbc u1; addrec psc org1 dbc; adddb org1 dbc u1
addsite pscx 4 "$HD" dbc u9
runcase "psc another config uses the same host and database: REFUSED, kept" psc 0 no "REFUSED, the database dbc is also used by Hyperdrive config" "" DELETE_DATABASE=dbc
# psd: no terminal, no variable
addsite psd 5 "$HD" dbd u1; addrec psd org1 dbd; adddb org1 dbd u1
runcase "psd no terminal and no DELETE_DATABASE: kept" psd 0 no "no terminal to confirm on" "" WFP_CONFIRM_TTY=/nonexistent/tty
# pse: wrong value
addsite pse 6 "$HD" dbe u1; addrec pse org1 dbe; adddb org1 dbe u1
runcase "pse DELETE_DATABASE=wrong: kept" pse 0 no "DELETE_DATABASE does not equal the database name" "" DELETE_DATABASE=wrong
# psf: the terminal
addsite psf 7 "$HD" dbf u1; addrec psf org1 dbf; adddb org1 dbf u1
echo dbf > "$T/tty-ok"; echo nope > "$T/tty-bad"
runcase "psf the name typed on the terminal: deleted" psf 0 yes "is gone" "" WFP_CONFIRM_TTY="$T/tty-ok"
addsite psf2 8 "$HD" dbf2 u1; addrec psf2 org1 dbf2; adddb org1 dbf2 u1
runcase "psf2 a wrong name on the terminal: kept" psf2 0 no "the name did not match" "" WFP_CONFIRM_TTY="$T/tty-bad"
addsite psf3 9 "$HD" dbf3 u1; addrec psf3 org1 dbf3; adddb org1 dbf3 u1
rm -f "$T/psd/delete.log" "$STUB_LOG"
out=$(printf 'dbf3\nyes\n' | WFP_CONFIRM_TTY=/nonexistent/tty "$SITE" remove psf3 2>&1); rc=$?
check "psf3 the name on stdin (yes | / a pipe) never confirms: kept" "$rc:$([ -s "$T/psd/delete.log" ] && echo deleted || echo kept)" "0:kept"
# psg: 404 before the delete
addsite psg 10 "$HD" dbg u1; addrec psg org1 dbg
runcase "psg the database reads 404 before the delete: could not check, exit 1, remove stopped" psg 1 no "no positive control" "" DELETE_DATABASE=dbg
check "  the full down did NOT run (a rerun asks again)" "$(grep -c '^down psg stop=0' "$STUB_LOG")" 0
# psh: login not in the list
addsite psh 11 "$HD" dbh u1; addrec psh org1 dbh; adddb org1 dbh other
runcase "psh the config login is not in the password list: kept" psh 0 no "not a live password of" "" DELETE_DATABASE=dbh
# psh2: the login is on page 2 of a paged list: found, deleted
addsite psh2 21 "$HD" dbh2 u1; addrec psh2 org1 dbh2; adddb org1 dbh2 other1 other2 u1
runcase "psh2 the login is on page 3 of the paged list: found, deleted" psh2 0 yes "is gone" "SECRETPLAIN" DELETE_DATABASE=dbh2 PS_PW_PER_PAGE=1
# psh3, psh4: a deleted or expired password does not count
addsite psh3 22 "$HD" dbh3 u1; addrec psh3 org1 dbh3; adddb org1 dbh3 "u1 deleted"
runcase "psh3 the login password is deleted: kept" psh3 0 no "not a live password of" "SECRETPLAIN" DELETE_DATABASE=dbh3
addsite psh4 23 "$HD" dbh4 u1; addrec psh4 org1 dbh4; adddb org1 dbh4 "u1 expired"
runcase "psh4 the login password is expired: kept" psh4 0 no "not a live password of" "SECRETPLAIN" DELETE_DATABASE=dbh4
# psg2: a failure that only looks like a 404 (exit 1) is not a 404: could not check, no delete
addsite psg2 24 "$HD" dbg2 u1; addrec psg2 org1 dbg2
runcase "psg2 pscale fails with exit 1 and 404 words: not read as 404, could not check" psg2 1 no "could not check the PlanetScale database before the delete (HTTP 000" "" DELETE_DATABASE=dbg2 PS_API_ODD=1
# psc2: the same database answers on another psdb host (aws.connect.psdb.cloud): still shared, REFUSED
addsite psc2 25 "$HD" dbc2 u1; addrec psc2 org1 dbc2; adddb org1 dbc2 u1
addsite psc2x 26 "aws.connect.psdb.cloud" dbc2 u9
runcase "psc2 a second config on aws.connect.psdb.cloud with the same database: REFUSED, kept" psc2 0 no "is also used by Hyperdrive config" "" DELETE_DATABASE=dbc2
# psg3: a 404 read only from stderr (stdout has no not_found code) is not a 404
addsite psg3 27 "$HD" dbg3 u1; addrec psg3 org1 dbg3
runcase "psg3 exit 2 with the 404 words on stderr only: not read as 404, could not check" psg3 1 no "(HTTP 000" "" DELETE_DATABASE=dbg3 PS_API_STDERR_ONLY=1
# pso: no record and a Hyperdrive host that is not PlanetScale: no pscale delete command
addsite pso 28 "db.example.com" dbo u1
runcase "pso no record, config host not PlanetScale: the warning prints no pscale delete command" pso 0 no "not on PlanetScale" "pscale database delete" DELETE_DATABASE=dbo
# psq: the node call of site (account derivation) never sees the service token
mkdir -p "$T/nodebin"
cat > "$T/nodebin/node" <<'SH'
#!/bin/sh
echo "node tokenenv=$(env | grep -c '^PLANETSCALE_SERVICE_TOKEN')" >> "$T/node.log"
echo aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
SH
chmod +x "$T/nodebin/node"
addsite psq 29 "$HD" dbq u1; addrec psq org1 dbq; adddb org1 dbq u1
rm -f "$T/node.log"
out=$(env -u ACCOUNT_ID PATH="$T/nodebin:$PATH" DELETE_DATABASE=dbq "$SITE" remove psq </dev/null 2>&1); rc=$?
check "psq the account-derivation node call ran and saw no PlanetScale service token" "$(cat "$T/node.log" 2>/dev/null | tr '\n' ' ')" "node tokenenv=0 "
# no workspace (a failed first add): never deletes, but warns when a PlanetScale database may exist
addsite nwcfg 40 "$HD" dbnw4 u1   # a Hyperdrive config the onboard file below names
python3 - <<'PY2'
import json, os
p = os.environ["STATE"]; s = json.load(open(p))
s["sites"]["nw1"] = {"bucket": []}; s["sites"]["nw2"] = {"bucket": []}
json.dump(s, open(p, "w"))
PY2
addrec nw1 org1 dbnw1; addrec nw3 org1 dbnw3
printf 'HYPERDRIVE_ID=%s\nPS_ORG=org1\nPS_DATABASE=dbnw4\nMADE_BY=onboard\n' "$(mkhd 40)" > "$T/nw4.env"; chmod 600 "$T/nw4.env"
runcase "nw1 no workspace, a record in the bucket: warning and the hand command, nothing deleted" nw1 0 no "pscale database delete dbnw1 --org org1" "" DELETE_DATABASE=dbnw1
runcase "nw2 no workspace, no record: the plain sentence and the list command" nw2 0 no "may still exist and bill.*pscale database list" "pscale database delete"
runcase "nw3 no workspace, no part at all, a record: exit 2 'no site', and the warning with the command" nw3 2 no "pscale database delete dbnw3 --org org1" ""
runcase "nw4 no workspace, no part, ONBOARD_ENV names a psdb config: the warning with the command" nw4 2 no "pscale database delete dbnw4 --org org1" "" ONBOARD_ENV="$T/nw4.env"
# psi: the exit 42 path
addsite psi 12 "$HD" dbi u1; addrec psi org1 dbi; adddb org1 dbi u1
runcase "psi WFP_NO_DB_DELETE=1 (the add refused the user): never deletes" psi 0 no "no database is deleted on this path" "" WFP_NO_DB_DELETE=1 DELETE_DATABASE=dbi
# psj: another config unreadable
addsite psj 13 "$HD" dbj u1; addrec psj org1 dbj; adddb org1 dbj u1
addsite psjx 14 "$HD" other u1 '{"hd_status": 500}'
runcase "psj another config cannot be read: stops, exit 1" psj 1 no "shared use of the database cannot be ruled out" "" DELETE_DATABASE=dbj
python3 - <<'PY'
import json, os
p = os.environ["STATE"]; s = json.load(open(p)); s["sites"]["psjx"]["hd_status"] = 0; json.dump(s, open(p, "w"))
PY
# psk: the delete does not take
addsite psk 15 "$HD" dbk u1; addrec psk org1 dbk; adddb org1 dbk u1
runcase "psk the delete does not take: exit 1, billing warning" psk 1 yes "could not be read back gone" "" DELETE_DATABASE=dbk PS_DELETE_STICKS=1
# psl: not a PlanetScale host
addsite psl 16 "db.example.com" dbl u1; addrec psl org1 dbl; adddb org1 dbl u1
runcase "psl the config host is not a PlanetScale host: kept" psl 0 no "not a PlanetScale host" "" DELETE_DATABASE=dbl
# psm: already deleted by an earlier remove
addsite psm 17 "$HD" dbm u1; addrec psm org1 dbm onboard ',"deleted":true'
runcase "psm the record says it was deleted: nothing to do" psm 0 no "deleted by an earlier remove" "" DELETE_DATABASE=dbm
# psn: a record that does not say onboard
addsite psn 18 "$HD" dbn u1; addrec psn org1 dbn me; adddb org1 dbn u1
runcase "psn made_by is not onboard: kept" psn 0 no "does not say onboard made" "" DELETE_DATABASE=dbn
# wiring: no other caller deletes a database
check "site.sh, down.sh and isolation.sh never name pscale or the delete" "$(grep -lE 'pscale|ps_remove_database|ps_run|DELETE_DATABASE' "$HERE/../site.sh" "$HERE/../down.sh" "$HERE/../isolation.sh" 2>/dev/null | wc -l | tr -d ' ')" 0
check "the real site.sh stops before the Hyperdrive config only when asked (DOWN_STOP_BEFORE_HD=1)" "$(grep -c '\[ "\${DOWN_STOP_BEFORE_HD:-0}" != 1 \]' "$HERE/../site.sh")" 1
check "site add runs the exit 42 remove with WFP_NO_DB_DELETE=1" "$(grep -c 'WFP_NO_DB_DELETE=1 "\$WFP/site" remove' "$HERE/../site")" 1
check "the service token is taken out of the environment at the top of site" "$(grep -c '^unset PLANETSCALE_SERVICE_TOKEN PLANETSCALE_SERVICE_TOKEN_ID' "$HERE/../site")" 1
echo "$fails failing case(s)"
exit $fails
