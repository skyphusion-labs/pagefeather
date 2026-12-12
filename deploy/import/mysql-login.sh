# shellcheck shell=bash
# Sourced by deploy/import/mysql.sh, deploy/import.sh and tests/fixtures/load-sample-store.sh. Not run on its own.
#
# The login for the `mysql` client path of a kind a (Hyperdrive) load (#1478). The client talks to the provider
# database directly; /_sqlimport refuses replace=1 and any DROP body on kind a, so a whole-database load goes here.
#
# The login comes from the environment only: MYSQL_HOST, MYSQL_USER, MYSQL_PASSWORD, MYSQL_DATABASE (optional:
# MYSQL_PORT, default 3306; MYSQL_SSL_MODE, default VERIFY_IDENTITY, which checks the server certificate and its
# name; REQUIRED encrypts but does not check the certificate; PREFERRED is refused because the client then goes on
# without TLS; MYSQL_SSL_CA, a CA bundle file, written as ssl-ca). The VERIFY modes need a CA file or the client stops
# before it connects (ERROR 2026): with MYSQL_SSL_CA unset the first system bundle found in MYSQL_CA_SEARCH is used
# (/etc/ssl/cert.pem on macOS, /etc/ssl/certs/ca-certificates.crt on Debian and Ubuntu, /etc/pki/tls/certs/ca-bundle.crt
# on Red Hat; PlanetScale documents the system bundle), and none found is a refusal, before anything is changed. It never goes in argv (ps shows argv): mysql_login_file writes a client option file, mode 600, in a
# directory made mode 700, and the owner removes the directory when the run ends or a signal arrives. printf is a
# shell builtin, so the password is on no process's argument list.
#
# The password is held in the environment only until mysql_login_stage writes the option file; it then unsets
# MYSQL_PASSWORD and exports MYSQL_STAGED_CNF (the file's path). The loader and deploy/import.sh stage first, so
# terraform, curl, php and python children never inherit the password; only the mysql step reads the file.
#
# PlanetScale: the login is a short-lived password of the database, made for the load and deleted after it:
#   pscale password create <db> main <name> --role admin --ttl <duration>   (prints host, username, password once)
#   export MYSQL_HOST=... MYSQL_USER=... MYSQL_PASSWORD=... MYSQL_DATABASE=<db>
#   ... run the load ...
#   pscale password delete <db> main --name <name> --force
# Never a long-lived password, never one written into a file you keep.

# The system CA bundles tried, in order, when MYSQL_SSL_CA is not set. A colon list; the tests point it elsewhere.
: "${MYSQL_CA_SEARCH:=/etc/ssl/cert.pem:/etc/ssl/certs/ca-certificates.crt:/etc/pki/tls/certs/ca-bundle.crt}"

mysql_login_check() {
  MYSQL_CA_FILE=""
  local v val
  for v in MYSQL_HOST MYSQL_USER MYSQL_DATABASE; do
    val=${!v:-}
    [ -n "$val" ] || { echo "mysql login: $v is not set (the kind a bulk load needs MYSQL_HOST, MYSQL_USER, MYSQL_PASSWORD, MYSQL_DATABASE in the environment; see deploy/import/README.md)" >&2; return 1; }
  done
  # Staged (mysql_login_stage ran): the password is in the option file and gone from the environment. The path comes from
  # the environment, so it is trusted only when THIS run made it: a mysql-login.* directory directly under WORK or an
  # ancestor of WORK (the loader stages above the import's WORK), a regular file of ours. A stale value from an earlier
  # shell names none of that and is refused.
  if [ -n "${MYSQL_STAGED_CNF:-}" ]; then
    local sdir=${MYSQL_STAGED_CNF%/*}
    case "${sdir##*/}" in mysql-login.*) ;; *) echo "mysql login: MYSQL_STAGED_CNF=$MYSQL_STAGED_CNF is not a file this run made (unset it); refusing" >&2; return 1 ;; esac
    case "${WORK:-}/" in "${sdir%/*}"/*) ;; *) echo "mysql login: MYSQL_STAGED_CNF=$MYSQL_STAGED_CNF is not under this run's work directory (unset it); refusing" >&2; return 1 ;; esac
    [ -f "$MYSQL_STAGED_CNF" ] && [ ! -L "$MYSQL_STAGED_CNF" ] && [ -O "$MYSQL_STAGED_CNF" ] || { echo "mysql login: the staged option file $MYSQL_STAGED_CNF is gone or not ours; refusing" >&2; return 1; }
  else
    [ -n "${MYSQL_PASSWORD:-}" ] || { echo "mysql login: MYSQL_PASSWORD is not set (the kind a bulk load needs MYSQL_HOST, MYSQL_USER, MYSQL_PASSWORD, MYSQL_DATABASE in the environment; see deploy/import/README.md)" >&2; return 1; }
  fi
  for v in MYSQL_HOST MYSQL_USER MYSQL_PASSWORD MYSQL_DATABASE MYSQL_PORT MYSQL_SSL_MODE MYSQL_SSL_CA MYSQL_CA_SEARCH; do
    val=${!v:-}
    case "$val" in *$'\n'*|*$'\r'*) echo "mysql login: $v holds a line break; refusing" >&2; return 1 ;; esac
  done
  [[ "$MYSQL_HOST" =~ ^[A-Za-z0-9._:-]+$ ]] || { echo "mysql login: MYSQL_HOST is not a host name; refusing" >&2; return 1; }
  # Single-quoted variable: unquoted, bash expands $- in the bracket and drops the hyphen (#1773).
  local db_re='^[A-Za-z0-9_.$][A-Za-z0-9_.$-]*$'   # no leading hyphen: mysql.sh passes the name as the last argv word
  [[ "$MYSQL_DATABASE" =~ $db_re ]] || { echo "mysql login: MYSQL_DATABASE has a character outside A-Za-z0-9_.-\$ or starts with a hyphen; refusing" >&2; return 1; }
  [[ "${MYSQL_PORT:-3306}" =~ ^[0-9]{1,5}$ ]] || { echo "mysql login: MYSQL_PORT is not a port number; refusing" >&2; return 1; }
  case "${MYSQL_SSL_MODE:-VERIFY_IDENTITY}" in
    VERIFY_IDENTITY|VERIFY_CA|REQUIRED) ;;
    PREFERRED) echo "mysql login: MYSQL_SSL_MODE=PREFERRED lets the client go on without TLS; refusing (use VERIFY_IDENTITY, VERIFY_CA or REQUIRED)" >&2; return 1 ;;
    *) echo "mysql login: MYSQL_SSL_MODE must be VERIFY_IDENTITY, VERIFY_CA or REQUIRED; refusing" >&2; return 1 ;;
  esac
  # The CA file. The VERIFY modes cannot connect without one (the client stops: ERROR 2026), so a missing one is a refusal
  # HERE, before anything is changed.
  local ca=${MYSQL_SSL_CA:-} c
  if [ -n "$ca" ]; then
    [ -f "$ca" ] && [ -r "$ca" ] || { echo "mysql login: MYSQL_SSL_CA=$ca is not a readable file; refusing" >&2; return 1; }
  else
    case "${MYSQL_SSL_MODE:-VERIFY_IDENTITY}" in
      VERIFY_*)
        local IFS=:
        for c in $MYSQL_CA_SEARCH; do [ -f "$c" ] && [ -r "$c" ] && { ca=$c; break; }; done
        [ -n "$ca" ] || { echo "mysql login: MYSQL_SSL_MODE=${MYSQL_SSL_MODE:-VERIFY_IDENTITY} needs a CA file and none was found in $MYSQL_CA_SEARCH; set MYSQL_SSL_CA to a CA bundle file (or MYSQL_SSL_MODE=REQUIRED, which does not check the certificate); refusing" >&2; return 1; } ;;
    esac
  fi
  MYSQL_CA_FILE=$ca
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
    printf 'ssl-mode=%s\n' "${MYSQL_SSL_MODE:-VERIFY_IDENTITY}"
    [ -z "${MYSQL_CA_FILE:-}" ] || printf 'ssl-ca=%s\n' "$(q "$MYSQL_CA_FILE")"
  } >> "$f"
}

# mysql_login_stage <parent-dir>: check the login, write the option file in a new mode-700 directory under <parent-dir>,
# unset MYSQL_PASSWORD, and export MYSQL_STAGED_CNF. The caller (not this function) removes <parent-dir>'s child:
# MYSQL_STAGE_DIR holds it. Runs in the caller's shell (not a subshell), or the unset would not reach its children.
mysql_login_stage() {
  unset MYSQL_STAGED_CNF   # never the environment's: this run makes its own
  mysql_login_check || return 1
  local d
  d=$(mktemp -d "$1/mysql-login.XXXXXX") && chmod 700 "$d" || return 1
  mysql_login_file "$d/client.cnf" || { rm -rf "$d"; return 1; }
  # shellcheck disable=SC2034  # read by the caller (import.sh, the loader) for its cleanup trap
  MYSQL_STAGE_DIR=$d; MYSQL_STAGED_CNF=$d/client.cnf
  export MYSQL_STAGED_CNF
  unset MYSQL_PASSWORD
}
