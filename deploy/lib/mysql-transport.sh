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
        return 2 ;;
    *) return 2 ;;
  esac
}

# Avoid /settings, which can be stale (#1063). Record the serving version
# before applying and compare immediately before upload. No script body is read.
mysql_hyperdrive_version() {
  local base="$CF_API/accounts/$ACCOUNT_ID/workers/scripts/$NAME" status vid
  status=$(cf_curl -s -m 30 -o /dev/null -w '%{http_code}' "$base/settings") || return 2
  case "$status" in
    404) echo absent; return 0 ;;
    200) ;;
    *) return 2 ;;
  esac
  vid=$(cf_curl -sf -m 30 "$base/deployments" | node "$ROOT/deploy/lib/mysql-stage.mjs" version) || return 2
  [[ "$vid" =~ ^[0-9a-fA-F-]{36}$ ]] || return 2
  [ "$(cf_curl -sf -m 30 "$base/versions/$vid" | node "$ROOT/deploy/lib/mysql-stage.mjs" bindings)" = hyperdrive ] || return 2
  printf '%s\n' "$vid"
}
