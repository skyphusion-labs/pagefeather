# shellcheck shell=bash
# Sourced by deploy/import/mysql.sh and tests/fixtures/load-sample-store.sh. Not run on its own.
#
# The login for the `mysql` client path of a kind a (Hyperdrive) load (#1478). The client talks to the provider
# database directly; /_sqlimport refuses replace=1 and any DROP body on kind a, so a whole-database load goes here.
#
# The login comes from the environment only: MYSQL_HOST, MYSQL_USER, MYSQL_PASSWORD, MYSQL_DATABASE (optional:
# MYSQL_PORT, default 3306; MYSQL_SSL_MODE, default REQUIRED). It never goes in argv (ps shows argv): mysql_login_file
# writes a client option file, mode 600, in a directory the caller made mode 700, and the caller removes the directory
# when the client ends. printf is a shell builtin, so the password is on no process's argument list.
#
# PlanetScale: the login is a short-lived password of the database, made for the load and deleted after it:
#   pscale password create <db> main <name> --role admin --ttl <duration>   (prints host, username, password once)
#   export MYSQL_HOST=... MYSQL_USER=... MYSQL_PASSWORD=... MYSQL_DATABASE=<db>
#   ... run the load ...
#   pscale password delete <db> main <name> --force
# Never a long-lived password, never one written into a file you keep.

mysql_login_check() {
  local v val
  for v in MYSQL_HOST MYSQL_USER MYSQL_PASSWORD MYSQL_DATABASE; do
    val=${!v:-}
    [ -n "$val" ] || { echo "mysql login: $v is not set (the kind a bulk load needs MYSQL_HOST, MYSQL_USER, MYSQL_PASSWORD, MYSQL_DATABASE in the environment; see deploy/import/README.md)" >&2; return 1; }
  done
  for v in MYSQL_HOST MYSQL_USER MYSQL_PASSWORD MYSQL_DATABASE MYSQL_PORT MYSQL_SSL_MODE; do
    val=${!v:-}
    case "$val" in *$'\n'*|*$'\r'*) echo "mysql login: $v holds a line break; refusing" >&2; return 1 ;; esac
  done
  [[ "$MYSQL_HOST" =~ ^[A-Za-z0-9._:-]+$ ]] || { echo "mysql login: MYSQL_HOST is not a host name; refusing" >&2; return 1; }
  [[ "$MYSQL_DATABASE" =~ ^[A-Za-z0-9_.$-]+$ ]] || { echo "mysql login: MYSQL_DATABASE has a character outside A-Za-z0-9_.-\$; refusing" >&2; return 1; }
  [[ "${MYSQL_PORT:-3306}" =~ ^[0-9]{1,5}$ ]] || { echo "mysql login: MYSQL_PORT is not a port number; refusing" >&2; return 1; }
  case "${MYSQL_SSL_MODE:-REQUIRED}" in REQUIRED|VERIFY_CA|VERIFY_IDENTITY|PREFERRED) ;; *) echo "mysql login: MYSQL_SSL_MODE must be REQUIRED, VERIFY_CA, VERIFY_IDENTITY or PREFERRED; refusing" >&2; return 1 ;; esac
}

# mysql_login_file <path>: the option file, created mode 600 before it holds anything. Values sit in double quotes
# with backslash and quote escaped (the option file's own rule).
mysql_login_file() {
  local f=$1
  [ ! -e "$f" ] || { echo "mysql login: $f exists; refusing to reuse it" >&2; return 1; }
  ( umask 077; : > "$f" ) && chmod 600 "$f" || return 1
  q() { local x=$1; x=${x//\\/\\\\}; x=${x//\"/\\\"}; printf '"%s"' "$x"; }
  {
    printf '[client]\n'
    printf 'host=%s\n' "$(q "$MYSQL_HOST")"
    printf 'port=%s\n' "${MYSQL_PORT:-3306}"
    printf 'user=%s\n' "$(q "$MYSQL_USER")"
    printf 'password=%s\n' "$(q "$MYSQL_PASSWORD")"
    printf 'ssl-mode=%s\n' "${MYSQL_SSL_MODE:-REQUIRED}"
  } >> "$f"
}
