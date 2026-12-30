#!/bin/bash
# preflight fake of deploy/deploy.sh (approach A): the site exists once this ran.
st=${PF_PREFLIGHT_ROOT:?}/fake-state; mkdir -p "$st"
[ -n "${NAME:-}" ] || exit 2
# pf#5126: the settings this product call really got, for the preflight check token-grants.
{ echo "call deploy/deploy.sh"; for pf_k in WP_VECTORIZE_SEARCH AI MYSQL_CA_CERTIFICATE_ID; do [ -z "${!pf_k:-}" ] || echo "$pf_k=${!pf_k}"; done; } >> "${PF_PREFLIGHT_ROOT:?}/settings.log"
{ echo "create worker $NAME"; echo "create state-bucket ${STATE_BUCKET:-wp-on-cf-tfstate}"; } >> "$PF_PREFLIGHT_ROOT/calls.log"
: > "$st/$NAME"; printf '%s' "${MYSQL_DATABASE:-}" > "$st/db-$NAME"; echo "build id fake"
