# shellcheck shell=bash
# #1749: `deploy/wfp/site remove` and the PlanetScale database deploy/onboard MADE for the site. Sourced by
# deploy/wfp/site ONLY: site.sh down, down.sh, isolation.sh and the exit 42 path of site add never delete a database.
#
# The delete is the remove door's, between "the user Worker is gone" and "the Hyperdrive config and the workspace
# are removed", so a remove that stops part way finds the record and asks again. Every check fails closed:
#   - no record, or a record whose made_by is not onboard (a site made before #1749, a database the owner brought): the
#     database is KEPT, the billing warning and the exact hand command are printed, the remove goes on;
#   - the live Hyperdrive config must be MySQL, on a host ending .connect.psdb.cloud, on the recorded database;
#   - the config's login must be in the password list of that database in the recorded organization;
#   - no OTHER Hyperdrive config of the account may use the same host and database (several sites can share one
#     database, onboarding.md step 3); an unreadable config or list stops the remove;
#   - the operator types the database name on the terminal (/dev/tty, never stdin), or sets DELETE_DATABASE to the exact
#     name; with neither the database is kept;
#   - the read-back needs a positive control: HTTP 200 on the database BEFORE the delete, 404 after. Anything else is
#     "could not check", non-zero exit, with the billing warning.
# The service token (PLANETSCALE_SERVICE_TOKEN, _ID) lives in the shell variables _PS_SVC_TOKEN and _PS_SVC_ID (deploy/wfp/site
# takes it out of the environment at its first line) and goes only into the environment of one pscale call (ps_run).
# pscale output is never printed whole: only fixed words and exit codes.
#
# The `pscale api` contract below was measured on pscale 0.360.0 (2026-12-08, read only): see ps_api. The delete itself
# (`pscale database delete <db> --org <org> --force`) is not measured; the exit proof of sprint fr1208 measures it.

PS_HOST_SUFFIX=.connect.psdb.cloud
ps_name_ok() { [[ "${1:-}" =~ ^[a-z0-9][a-z0-9_-]{0,62}$ ]]; }

# ps_run <pscale args...>: one pscale call, the service token in its environment only.
ps_run() {
  (
    [ -z "${_PS_SVC_TOKEN:-}" ] || export PLANETSCALE_SERVICE_TOKEN=$_PS_SVC_TOKEN
    [ -z "${_PS_SVC_ID:-}" ] || export PLANETSCALE_SERVICE_TOKEN_ID=$_PS_SVC_ID
    exec pscale "$@"
  )
}
# ps_api <path> [-Q key=value]: sets PS_CODE (200, 404 or 000) and PS_BODY (never printed). No command substitution: the globals
# must survive. A query goes in -Q, never in the path: pscale api answers a "?" in the path with {"status":404,...}, exit 2 (#1964).
# Measured (pscale 0.360.0, 2026-12-08, lead login): an existing database is exit 0 and a JSON object; a missing one is exit 2,
# stderr "Error: HTTP 404 Not Found", stdout {"code":"not_found",...}. 404 needs exit 2 AND the stdout code not_found (stderr is not read); any other failure is 000.
ps_api() {
  local out rc=0
  PS_BODY=""; PS_CODE=000
  out=$(ps_run api "$@" 2>/dev/null) || rc=$?
  case "$rc" in
    0) printf '%s' "$out" | python3 -I -c 'import json, sys
try: d = json.load(sys.stdin)
except ValueError: sys.exit(1)
sys.exit(0 if isinstance(d, dict) else 1)' && { PS_BODY=$out; PS_CODE=200; } ;;
    2) printf '%s' "$out" | python3 -I -c 'import json, sys
try: d = json.load(sys.stdin)
except ValueError: sys.exit(1)
sys.exit(0 if isinstance(d, dict) and d.get("code") == "not_found" else 1)' && PS_CODE=404 ;;
  esac
  return 0
}
# ps_login_listed <org> <db> <user>: 0 when the user is a LIVE password of the database (deleted_at null, not expired), 1 when it
# is not, 2 when the list cannot be read. The list is paged (total_pages); every page is read. Items hold plain_text: they are
# parsed, never printed, and PS_BODY is cleared.
ps_login_listed() {
  local org=$1 db=$2 user=$3 page=1 pages=1 r
  while [ "$page" -le "$pages" ] && [ "$page" -le 50 ]; do
    ps_api "organizations/$org/databases/$db/branches/main/passwords" -Q "page=$page"
    [ "$PS_CODE" = 200 ] || { PS_BODY=""; return 2; }
    r=$(printf '%s' "$PS_BODY" | python3 -I -c 'import json, sys
d = json.load(sys.stdin); rows = d.get("data")
if not isinstance(rows, list): sys.exit(1)
tp = d.get("total_pages")
tp = tp if isinstance(tp, int) and not isinstance(tp, bool) and tp >= 1 else 1
hit = any(isinstance(x, dict) and x.get("username") == sys.argv[1] and x.get("deleted_at") is None and x.get("expired") is not True for x in rows)
print("pages", tp, "hit" if hit else "miss")' "$user") || { PS_BODY=""; return 2; }
    PS_BODY=""
    pages=$(printf '%s' "$r" | awk '{print $2}')
    case "$r" in *" hit") return 0 ;; esac
    page=$((page + 1))
  done
  [ "$pages" -le 50 ] || return 2
  return 1
}
ps_billing_warning() { # ps_billing_warning <site> <database> <org or ->
  local org=${3:-}; [ -n "$org" ] && [ "$org" != - ] || org="<your organization>"
  echo "site $1: the PlanetScale database ${2:-<database>} was NOT deleted and KEEPS BILLING until it is. To delete it by hand: pscale database delete ${2:-<database>} --org $org" >&2
}
# ps_confirm <org> <database>: 0 to delete. A database name typed on the terminal, or DELETE_DATABASE set to the exact name.
# WFP_CONFIRM_TTY is a test seam for the terminal path (default /dev/tty). stdin is never read.
ps_confirm() {
  local org=$1 db=$2 tty=${WFP_CONFIRM_TTY:-/dev/tty} ans=""
  if [ -n "${DELETE_DATABASE:-}" ]; then
    [ "$DELETE_DATABASE" = "$db" ] && return 0
    echo "  DELETE_DATABASE does not equal the database name; the database is kept" >&2
    return 1
  fi
  if ! { : < "$tty"; } 2>/dev/null; then
    echo "  no terminal to confirm on, and DELETE_DATABASE is not set; the database is kept" >&2
    return 1
  fi
  {
    echo "This will DELETE the PlanetScale database $db in organization $org, with all its data. It cannot be undone."
    printf 'Type the database name to delete it, anything else keeps it: '
  } >&2
  IFS= read -r ans < "$tty" || ans=""
  [ "$ans" = "$db" ] && return 0
  echo "  the name did not match; the database is kept" >&2
  return 1
}
# ps_cfg_read <config id>: prints "<host> <database> <user>" of a MySQL config, nothing when it is not one. Exit 1 when unreadable.
ps_cfg_read() {
  local out code
  out=$(api GET "/hyperdrive/configs/$1") || return 1
  code=${out##*$'\n'}
  [ "$code" = 200 ] || { echo "Hyperdrive config $1 cannot be read (HTTP $code)" >&2; return 1; }
  printf '%s' "${out%$'\n'*}" | python3 -I -c 'import json, sys
try: o = (json.load(sys.stdin).get("result") or {}).get("origin") or {}
except ValueError: sys.exit(1)
vals = [o.get(k) for k in ("host", "database", "user")]
if o.get("scheme") == "mysql" and all(isinstance(v, str) and v and " " not in v and "\n" not in v for v in vals): print(*vals)'
}
# ps_remove_database <site> [keep]: 0 to go on with the remove (database deleted and read back gone, or KEPT on purpose),
# 1 to stop it (could not prove, could not check). "keep" never deletes (the add that refused the MySQL user).
ps_remove_database() {
  local s=$1 mode=${2:-delete} b rf rc=0 org db made del info host cdb user ids id other h2 d2 u2 code tries
  [ "${REC_KIND:-}" = a ] || return 0
  b=$(media_bucket "$s"); rf=$(mktemp) || return 1
  python3 -I "$WFP/ps_record.py" get "$b" "$rf" >/dev/null 2>&1 || rc=$?
  case "$rc" in
    0) ;;
    3)
      rm -f "$rf"
      db=""; host=""
      if info=$(ps_cfg_read "${REC_HD_ID:-}" 2>/dev/null) && [ -n "$info" ]; then
        host=$(printf '%s' "$info" | awk '{print $1}'); db=$(printf '%s' "$info" | awk '{print $2}'); ps_name_ok "$db" || db=""
      fi
      echo "site $s: no PlanetScale record (the site was made before #1749, or on a database you brought)" >&2
      case "$host" in
        *"$PS_HOST_SUFFIX") [ -n "$db" ] && ps_billing_warning "$s" "$db" - || echo "site $s: its PlanetScale database was NOT deleted and keeps billing until you delete it (pscale database delete <database> --org <your organization>)" >&2 ;;
        "") echo "site $s: its Hyperdrive config could not be read, so nothing is known about its database; it was NOT deleted. If it is on PlanetScale it keeps billing until you delete it." >&2 ;;
        *.mysql.database.azure.com) echo "site $s: its database ($db) is on an Azure MySQL server and has no record here; it was NOT dropped. Drop the database and its user by hand with deploy/azure-mysql/site_db.py drop (nothing bills on PlanetScale)." >&2 ;;
        *) echo "site $s: its database is not on PlanetScale (host not *$PS_HOST_SUFFIX); nothing was deleted, and nothing here bills on PlanetScale." >&2 ;;
      esac
      return 0 ;;
    *) rm -f "$rf"; echo "site $s: the PlanetScale record cannot be read; stopping before anything else is removed" >&2; return 1 ;;
  esac
  info=$(python3 -I -c 'import json, re, sys
try: d = json.load(open(sys.argv[1]))
except (ValueError, OSError): sys.exit(1)
n = re.compile(r"[a-z0-9][a-z0-9_-]{0,62}")
if not (isinstance(d.get("org"), str) and n.fullmatch(d["org"]) and isinstance(d.get("database"), str) and n.fullmatch(d["database"])): sys.exit(1)
print(d["org"], d["database"], d.get("made_by") if isinstance(d.get("made_by"), str) else "?", "1" if d.get("deleted") is True else "0")' "$rf") || { rm -f "$rf"; echo "site $s: the PlanetScale record is not valid; the database is kept" >&2; ps_billing_warning "$s" "" -; return 0; }
  rm -f "$rf"
  read -r org db made del <<< "$info"
  if [ "$del" = 1 ]; then echo "site $s: the PlanetScale database $db was deleted by an earlier remove (recorded)"; return 0; fi
  [ "$made" = onboard ] || { echo "site $s: the PlanetScale record does not say onboard made the database" >&2; ps_billing_warning "$s" "$db" "$org"; return 0; }
  if [ "$mode" = keep ]; then echo "site $s: the add was refused; no database is deleted on this path" >&2; ps_billing_warning "$s" "$db" "$org"; return 0; fi
  # 1. the live Hyperdrive config, BEFORE the config is deleted.
  [[ "${REC_HD_ID:-}" =~ ^[0-9a-f]{32}$ ]] || { echo "site $s: no recorded Hyperdrive config id; stopping" >&2; return 1; }
  info=$(ps_cfg_read "$REC_HD_ID") || { echo "site $s: the Hyperdrive config could not be read, so the database cannot be proven to be this site's; stopping before anything else is removed" >&2; return 1; }
  if [ -z "$info" ]; then echo "site $s: the Hyperdrive config is not a MySQL config with a host, database and user" >&2; ps_billing_warning "$s" "$db" "$org"; return 0; fi
  read -r host cdb user <<< "$info"
  case "$host" in *"$PS_HOST_SUFFIX") ;; *) echo "site $s: the Hyperdrive config host is not a PlanetScale host ($PS_HOST_SUFFIX)" >&2; ps_billing_warning "$s" "$db" "$org"; return 0 ;; esac
  [ "$cdb" = "$db" ] || { echo "site $s: the Hyperdrive config uses a different database than the record" >&2; ps_billing_warning "$s" "$db" "$org"; return 0; }
  # 2. no other Hyperdrive config of the account uses this host and database.
  ids=$(hd_configs | awk '{print $1}') || { echo "site $s: the Hyperdrive config list cannot be read, so shared use of the database cannot be ruled out; stopping" >&2; return 1; }
  while read -r id; do
    [ -n "$id" ] && [ "$id" != "$REC_HD_ID" ] || continue
    other=$(ps_cfg_read "$id") || { echo "site $s: Hyperdrive config $id cannot be read, so shared use of the database cannot be ruled out; stopping" >&2; return 1; }
    read -r h2 d2 u2 <<< "$other"
    # the same database answers on aws.connect.psdb.cloud and on every regional host: any psdb host with this database name counts
    if [ "${d2:-}" = "$db" ] && case "${h2:-}" in *"$PS_HOST_SUFFIX") true ;; *) false ;; esac; then
      echo "site $s: REFUSED, the database $db is also used by Hyperdrive config $id; it is kept" >&2
      ps_billing_warning "$s" "$db" "$org"; return 0
    fi
  done <<< "$ids"
  # 3. the positive control, and the config's login in that database's password list of the recorded organization.
  ps_api "organizations/$org/databases/$db"; code=$PS_CODE
  [ "$code" = 200 ] || { echo "site $s: could not check the PlanetScale database before the delete (HTTP $code, no positive control); nothing was deleted, stopping" >&2; ps_billing_warning "$s" "$db" "$org"; return 1; }
  rc=0; ps_login_listed "$org" "$db" "$user" || rc=$?
  case "$rc" in
    0) ;;
    1) echo "site $s: the Hyperdrive config login is not a live password of $db in $org; the database is kept" >&2; ps_billing_warning "$s" "$db" "$org"; return 0 ;;
    *) echo "site $s: could not read the password list of $db; nothing was deleted, stopping" >&2; ps_billing_warning "$s" "$db" "$org"; return 1 ;;
  esac
  # 4. confirm by name, then delete.
  echo "site $s: the PlanetScale database $db (organization $org) was made by deploy/onboard for this site and nothing else uses it"
  ps_confirm "$org" "$db" || { ps_billing_warning "$s" "$db" "$org"; return 0; }
  ps_name_ok "$org" && ps_name_ok "$db" || { echo "site $s: bad name; kept" >&2; return 0; }
  rc=0; ps_run database delete --org "$org" --force -- "$db" >/dev/null 2>&1 || rc=$?
  [ "$rc" = 0 ] || echo "site $s: pscale database delete exited $rc" >&2
  # 5. read back: 404, polled (the delete is asynchronous).
  tries=0
  while :; do
    ps_api "organizations/$org/databases/$db"; code=$PS_CODE
    [ "$code" = 404 ] && break
    tries=$((tries + 1))
    [ "$tries" -lt "${PS_GONE_TRIES:-12}" ] || { echo "site $s: LEFT BEHIND? the PlanetScale database $db could not be read back gone (last HTTP $code); stopping" >&2; ps_billing_warning "$s" "$db" "$org"; return 1; }
    sleep "${PS_GONE_POLL_S:-5}"
  done
  echo "  PlanetScale database $db is gone (read back HTTP 404 after HTTP 200 before)"
  python3 -I "$WFP/ps_record.py" mark-deleted "$b" >/dev/null 2>&1 || echo "  (the record could not be marked deleted; a rerun will say could not check)" >&2
  return 0
}
# ps_nows_warning <site>: a remove of a site with NO workspace (a failed first add). It NEVER deletes (no workspace, no proof).
# It says, from what can be read, whether a PlanetScale database made by onboarding may exist and bill, and the hand command:
# the site bucket's record (_build/planetscale.json) when the bucket is still readable, else the onboard file ONBOARD_ENV names
# when its Hyperdrive config is on a *.connect.psdb.cloud host. With neither, a plain sentence and the list command.
ps_nows_warning() {
  local s=$1 rf rc=0 org="" db="" info lines k v hid="" host="" cdb=""
  rf=$(mktemp) || return 0
  python3 -I "$WFP/ps_record.py" get "$(media_bucket "$s")" "$rf" >/dev/null 2>&1 || rc=$?
  if [ "$rc" = 0 ]; then
    info=$(python3 -I -c 'import json, re, sys
try: d = json.load(open(sys.argv[1]))
except (ValueError, OSError): sys.exit(1)
n = re.compile(r"[a-z0-9][a-z0-9_-]{0,62}")
if isinstance(d.get("org"), str) and isinstance(d.get("database"), str) and n.fullmatch(d["org"]) and n.fullmatch(d["database"]): print(d["org"], d["database"])' "$rf" 2>/dev/null) || info=""
    [ -z "$info" ] || read -r org db <<< "$info"
  fi
  rm -f "$rf"
  if [ -z "$db" ] && [ -n "${ONBOARD_ENV:-}" ]; then
    lines=$(python3 -I "$WFP/adopt_env.py" "$ONBOARD_ENV" 2>/dev/null) || lines=""
    while read -r k v; do
      case "$k" in HYPERDRIVE_ID) hid=$v ;; PS_ORG) org=$v ;; PS_DATABASE) cdb=$v ;; esac
    done <<< "$lines"
    if [ -n "$hid" ] && [ -n "$org" ] && [ -n "$cdb" ] && info=$(ps_cfg_read "$hid" 2>/dev/null) && [ -n "$info" ]; then
      host=$(printf '%s' "$info" | awk '{print $1}')
      case "$host" in *"$PS_HOST_SUFFIX") db=$cdb ;; esac
    fi
    [ -n "$db" ] || org=""
  fi
  if [ -n "$db" ] && ps_name_ok "$org" && ps_name_ok "$db"; then
    echo "site $s: no workspace, so no PlanetScale database is deleted here (nothing can be proven without one)." >&2
    ps_billing_warning "$s" "$db" "$org"
  else
    echo "site $s: no workspace here, and no onboarding record could be read: a PlanetScale database made by onboarding for this name may still exist and bill. List yours with: pscale database list --org <your organization>" >&2
  fi
  return 0
}
