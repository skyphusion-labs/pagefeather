# shellcheck shell=bash
# az1212 #2305: `deploy/wfp/site remove` and the Azure database + user deploy/azure-mysql/site_db.py MADE for the site. Sourced by
# deploy/wfp/site ONLY, after ps-db.sh (it reuses ps_cfg_read). The Azure twin of ps-db.sh (#1749). Same place in the remove
# order: after the user Worker is gone and before the Hyperdrive config and the workspace are removed.
#
# Every check fails closed; the drop target is NEVER chosen from the site-writable record alone (ernst F10):
#   - no record, or a record whose made_by is not onboard: KEPT, the hand command is printed, the remove goes on;
#   - the live Hyperdrive config (control plane, the site cannot write it) must be MySQL, on the RECORDED host, which must end
#     with the exact suffix .mysql.database.azure.com, on the RECORDED database, with the RECORDED user;
#   - no OTHER Hyperdrive config of the account uses the same host with the same database or the same user; an unreadable
#     config or list stops the remove;
#   - the admin login (AZ_MYSQL_ADMIN_USER, AZ_MYSQL_ADMIN_PASSWORD) is set; with none, the database is KEPT;
#   - the SERVER agrees (site_db.py verify): exactly 1 schema and 1 user of those names, and SHOW GRANTS FOR the user shows
#     the exact per-site grants on that database and nothing else (grants_check.py --azure). A user with rights on a second
#     database is a stop;
#   - the operator types the database name on the terminal (/dev/tty, never stdin), or DELETE_DATABASE equals it;
#   - site_db.py drop: DROP USER, then DROP DATABASE (never IF EXISTS, so a missing object is an error), read back 0 and 0.
#     Anything else is "could not check", non-zero exit.
# The admin login lives in _AZ_ADMIN_USER and _AZ_ADMIN_PW (deploy/wfp/site takes it out of the environment at its first lines) and
# goes only into the environment of one site_db.py call (az_run). site_db.py prints no secret; its output is shown.

AZ_HOST_SUFFIX=.mysql.database.azure.com
az_name_ok() { [[ "${1:-}" =~ ^[a-z][a-z0-9]{2,31}$ ]]; }
az_host_ok() { [[ "${1:-}" =~ ^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]\.mysql\.database\.azure\.com$ ]]; }

# az_run <host> <site_db.py args...>: one site_db.py call, the admin login in its environment only.
az_run() {
  local host=$1; shift
  (
    export AZ_MYSQL_HOST=$host AZ_MYSQL_ADMIN_USER=$_AZ_ADMIN_USER AZ_MYSQL_ADMIN_PASSWORD=$_AZ_ADMIN_PW
    exec python3 -I "$WFP/../azure-mysql/site_db.py" "$@"
  )
}
az_keep_warning() { # az_keep_warning <site> <host or -> <database> <user>
  local host=${2:-}; { [ -n "$host" ] && [ "$host" != - ]; } || host="<server>$AZ_HOST_SUFFIX"
  echo "site $1: the Azure database ${3:-<database>} and user ${4:-<user>} were NOT dropped; they stay on the server. To drop them by hand: AZ_MYSQL_HOST=$host AZ_MYSQL_ADMIN_USER=<admin> AZ_MYSQL_ADMIN_PASSWORD=<admin password> python3 -I deploy/azure-mysql/site_db.py drop --database ${3:-<database>} --user ${4:-<user>}" >&2
  # #2367: the record lives in the media bucket, which the remove deletes. Once the remove is done, a second `site remove` finds no site
  # and says "nothing to remove", so this printed command is the only record. Say so.
  echo "site $1: save the command above. When this remove has finished, a second site remove finds no site and cannot drop the database; the database bills until it is dropped." >&2
}
# az_confirm <host> <database>: 0 to drop. A database name typed on the terminal, or DELETE_DATABASE set to the exact name.
# WFP_CONFIRM_TTY is a test seam for the terminal path (default /dev/tty). stdin is never read.
az_confirm() {
  local host=$1 db=$2 tty=${WFP_CONFIRM_TTY:-/dev/tty} ans=""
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
    echo "This will DROP the database $db on $host, with all its data, and its user. It cannot be undone."
    printf 'Type the database name to drop it, anything else keeps it: '
  } >&2
  IFS= read -r ans < "$tty" || ans=""
  [ "$ans" = "$db" ] && return 0
  echo "  the name did not match; the database is kept" >&2
  return 1
}
# az_remove_database <site> [keep]: 0 to go on with the remove (dropped and read back gone, or KEPT on purpose), 1 to stop it
# (could not prove, could not check), 7 when this site has NO Azure record (the caller then runs ps_remove_database, which
# says what it can about a site with no record). "keep" never drops (the add that refused the MySQL user).
az_remove_database() {
  local s=$1 mode=${2:-delete} b rf rc=0 info host db user made del info2 chost cdb cuser ids id other h2 d2 u2 vrc drc
  [ "${REC_KIND:-}" = a ] || return 7
  b=$(media_bucket "$s"); rf=$(mktemp) || return 1
  python3 -I "$WFP/az_record.py" get "$b" "$rf" >/dev/null 2>&1 || rc=$?
  case "$rc" in
    0) ;;
    3) rm -f "$rf"; return 7 ;;
    *) rm -f "$rf"; echo "site $s: the Azure record cannot be read; stopping before anything else is removed" >&2; return 1 ;;
  esac
  info=$(python3 -I -c 'import json, re, sys
try: d = json.load(open(sys.argv[1]))
except (ValueError, OSError): sys.exit(1)
n = re.compile(r"[a-z][a-z0-9]{2,31}"); h = re.compile(r"[a-z0-9][a-z0-9-]{0,61}[a-z0-9]\.mysql\.database\.azure\.com")
if not all(isinstance(d.get(k), str) for k in ("host", "database", "user")) or not (h.fullmatch(d["host"]) and n.fullmatch(d["database"]) and n.fullmatch(d["user"])): sys.exit(1)
print(d["host"], d["database"], d["user"], d.get("made_by") if isinstance(d.get("made_by"), str) else "?", "1" if d.get("deleted") is True else "0")' "$rf") || { rm -f "$rf"; echo "site $s: the Azure record is not valid; the database is kept" >&2; az_keep_warning "$s" - "" ""; return 0; }
  rm -f "$rf"
  read -r host db user made del <<< "$info"
  if [ "$del" = 1 ]; then echo "site $s: the Azure database $db was dropped by an earlier remove (recorded)"; return 0; fi
  [ "$made" = onboard ] || { echo "site $s: the Azure record does not say onboard made the database" >&2; az_keep_warning "$s" "$host" "$db" "$user"; return 0; }
  if [ "$mode" = keep ]; then echo "site $s: the add was refused; no database is dropped on this path" >&2; az_keep_warning "$s" "$host" "$db" "$user"; return 0; fi
  # 1. the live Hyperdrive config, BEFORE the config is deleted. The record is a claim; the config proves it.
  [[ "${REC_HD_ID:-}" =~ ^[0-9a-f]{32}$ ]] || { echo "site $s: no recorded Hyperdrive config id; stopping" >&2; return 1; }
  info2=$(ps_cfg_read "$REC_HD_ID") || { echo "site $s: the Hyperdrive config could not be read, so the database cannot be proven to be this site's; stopping before anything else is removed" >&2; return 1; }
  if [ -z "$info2" ]; then echo "site $s: the Hyperdrive config is not a MySQL config with a host, database and user" >&2; az_keep_warning "$s" "$host" "$db" "$user"; return 0; fi
  read -r chost cdb cuser <<< "$info2"
  az_host_ok "$chost" || { echo "site $s: the Hyperdrive config host is not an Azure MySQL host (exact suffix $AZ_HOST_SUFFIX)" >&2; az_keep_warning "$s" "$host" "$db" "$user"; return 0; }
  [ "$chost" = "$host" ] || { echo "site $s: the Hyperdrive config uses a different host than the record" >&2; az_keep_warning "$s" "$host" "$db" "$user"; return 0; }
  [ "$cdb" = "$db" ] || { echo "site $s: the Hyperdrive config uses a different database than the record" >&2; az_keep_warning "$s" "$host" "$db" "$user"; return 0; }
  [ "$cuser" = "$user" ] || { echo "site $s: the Hyperdrive config uses a different user than the record" >&2; az_keep_warning "$s" "$host" "$db" "$user"; return 0; }
  # 2. no other Hyperdrive config of the account uses this host with this database or this user.
  ids=$(hd_configs | awk '{print $1}') || { echo "site $s: the Hyperdrive config list cannot be read, so shared use of the database cannot be ruled out; stopping" >&2; return 1; }
  while read -r id; do
    [ -n "$id" ] && [ "$id" != "$REC_HD_ID" ] || continue
    other=$(ps_cfg_read "$id") || { echo "site $s: Hyperdrive config $id cannot be read, so shared use of the database cannot be ruled out; stopping" >&2; return 1; }
    read -r h2 d2 u2 <<< "$other"
    if [ "${h2:-}" = "$host" ] && { [ "${d2:-}" = "$db" ] || [ "${u2:-}" = "$user" ]; }; then
      echo "site $s: REFUSED, the database $db or the user $user is also used by Hyperdrive config $id; they are kept" >&2
      az_keep_warning "$s" "$host" "$db" "$user"; return 0
    fi
  done <<< "$ids"
  # 3. the admin login, then the SERVER's own answer (names exist once, the grants are the per-site grants and nothing else).
  if [ -z "${_AZ_ADMIN_USER:-}" ] || [ -z "${_AZ_ADMIN_PW:-}" ]; then
    echo "site $s: AZ_MYSQL_ADMIN_USER and AZ_MYSQL_ADMIN_PASSWORD are not set; the Azure database is kept" >&2
    az_keep_warning "$s" "$host" "$db" "$user"; return 0
  fi
  vrc=0; az_run "$host" verify --database "$db" --user "$user" >/dev/null || vrc=$?
  case "$vrc" in
    0) ;;
    1) echo "site $s: the server does not show exactly this site's database and user with per-site grants; both are kept" >&2; az_keep_warning "$s" "$host" "$db" "$user"; return 0 ;;
    *) echo "site $s: could not check the Azure database before the drop; nothing was dropped, stopping" >&2; az_keep_warning "$s" "$host" "$db" "$user"; return 1 ;;
  esac
  # 4. confirm by name, then drop.
  echo "site $s: the Azure database $db and user $user ($host) were made by deploy/azure-mysql for this site and nothing else uses them"
  az_confirm "$host" "$db" || { az_keep_warning "$s" "$host" "$db" "$user"; return 0; }
  az_name_ok "$db" && az_name_ok "$user" || { echo "site $s: bad name; kept" >&2; return 0; }
  drc=0; az_run "$host" drop --database "$db" --user "$user" || drc=$?
  case "$drc" in
    0) ;;
    1) echo "site $s: the drop was refused at the last check; nothing was dropped" >&2; az_keep_warning "$s" "$host" "$db" "$user"; return 0 ;;
    *) echo "site $s: LEFT BEHIND? the Azure database $db or user $user could not be read back gone; stopping" >&2; az_keep_warning "$s" "$host" "$db" "$user"; return 1 ;;
  esac
  python3 -I "$WFP/az_record.py" mark-deleted "$b" >/dev/null 2>&1 || echo "  (the record could not be marked dropped; a rerun will say could not check)" >&2
  return 0
}
