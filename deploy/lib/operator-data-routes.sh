# shellcheck shell=bash
# #1521 (threat T1 of #1519): OPERATOR_DATA_ROUTES turns the operator import and export routes off.
# Unset or on: /_dbexport, /_mysqlexport, /_dbimport and /_sqlimport work (the deploy, update and restore tooling
# uses them). off: they answer 403 `operator-data-routes-off` and the refusal is logged. Rendered as a plain var
# only when set; recorded with the site's other inputs (deploy/lib/recorded-inputs.sh). Any value but on or off is
# refused here, before any step. The engine itself fails closed on an odd value (spikes/b2-wordpress/operator-routes.mjs).
# Turning it off removes the tooling's way in: to import, update with a rollback point, or restore, set it back to on
# for the window and redeploy. Test: deploy/tests/operator-data-routes-test.sh.
operator_data_routes_check() {
  case "${OPERATOR_DATA_ROUTES:-}" in
    ""|on|off) return 0 ;;
    *) echo "OPERATOR_DATA_ROUTES must be on, off or unset, not ${OPERATOR_DATA_ROUTES}" >&2; return 2 ;;
  esac
}
# [vars] lines. Unset prints nothing, so a deploy without it is unchanged. Only ever the literal on or off, never the
# operator's raw value (a value with a quote or a newline would add TOML); a value that is not on fails closed to off.
operator_data_routes_vars() {
  [ -z "${OPERATOR_DATA_ROUTES:-}" ] && return 0
  if [ "$OPERATOR_DATA_ROUTES" = on ]; then echo 'OPERATOR_DATA_ROUTES = "on"'; else echo 'OPERATOR_DATA_ROUTES = "off"'; fi
}
