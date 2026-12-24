# shellcheck shell=bash
# #3748. Never infer the selected route from a leftover credential.
mysql_transport_check() {
  local key
  for key in "${!MYSQL_DIRECT_@}"; do
    [ "$key" = MYSQL_DIRECT_SECRETS_FILE ] || return 2
  done
  case "${MYSQL_TRANSPORT-hyperdrive}" in
    hyperdrive)
      [ -z "${MYSQL_DIRECT_SECRETS_FILE+x}" ] || return 2
      [ -z "${MYSQL_TRANSPORT+x}" ] || [ "${VARIANT:-}" = a ] || return 2 ;;
    direct)
      [ "${VARIANT:-}" = a ] && [ "${A_CLIENT:-lean}" = lean ] &&
        [ "${BOOT_SQL_PREFETCH-off}" = off ] && [ "${MYSQL:-external}" = external ] &&
        [ -n "${MYSQL_DIRECT_SECRETS_FILE:-}" ] && [ "${RENDER_WFP:-0}" = 0 ] &&
        [ -z "${HYPERDRIVE+x}${HYPERDRIVE_ID+x}${MYSQL_PORT+x}${MYSQL_HOST+x}${MYSQL_USER+x}${MYSQL_DATABASE+x}" ] &&
        [ -z "${MYSQL_PASSWORD+x}${MYSQL_ACCESS_CLIENT_ID+x}${MYSQL_ACCESS_CLIENT_SECRET+x}${TF_VAR_mysql_password+x}" ] ||
        return 2
      # #4321: the page version read would be a login for each request, cached ones too. Direct has no pool.
      [ "${PAGE_CACHE_VERSIONS:-off}" = off ] || {
        echo "mysql_transport_refused: MYSQL_TRANSPORT=direct cannot use PAGE_CACHE_VERSIONS. Unset it, or set it to off." >&2
        return 2
      } ;;
    *) return 2 ;;
  esac
}

# Keep the response in the pipe. Only the parser's fixed diagnostics and
# verified result leave it. A transfer error must fail even on a partial 200.
mysql_transport_read() {
  local -a rc
  cf_curl -s -m 30 -w '\n%{http_code}' "$2" | node "$ROOT/deploy/lib/mysql-stage.mjs" "$1"
  rc=("${PIPESTATUS[@]}")
  if [ "${rc[0]}" != 0 ]; then
    mysql_read_error "${rc[0]}"
    return 2
  fi
  [ "${rc[1]}" = 0 ] || return 2
}

mysql_read_error() {
  case "$1" in
    28) echo 'mysql_transport_refused: Cloudflare read timed out. Check connectivity and retry.' >&2 ;;
    *) echo 'mysql_transport_refused: Cloudflare read failed. Check connectivity and API access, then retry.' >&2 ;;
  esac
}

# /settings is only an existence probe. Read the bindings from the serving
# version because /settings can have stale bindings (#1063).
mysql_hyperdrive_version() {
  local base="$CF_API/accounts/$ACCOUNT_ID/workers/scripts/$NAME" status vid transport
  status=$(cf_curl -s -m 30 -o /dev/null -w '%{http_code}' "$base/settings") || { mysql_read_error "$?"; return 2; }
  case "$status" in
    404) echo absent; return 0 ;;
    200) ;;
    [0-9][0-9][0-9]) echo "mysql_transport_refused: Cloudflare settings read failed (HTTP $status). Check the account, API access and service status, then retry." >&2; return 2 ;;
    *) mysql_read_error 1; return 2 ;;
  esac
  vid=$(mysql_transport_read version "$base/deployments") || return 2
  [[ "$vid" =~ ^[0-9a-fA-F-]{36}$ ]] || { mysql_read_error 1; return 2; }
  transport=$(mysql_transport_read bindings "$base/versions/$vid") || return 2
  [ "$transport" = hyperdrive ] || { mysql_read_error 1; return 2; }
  printf '%s\n' "$vid"
}
