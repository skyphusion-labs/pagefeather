#!/bin/bash
# preflight fake of deploy/deploy.sh (approach A): the site exists once this ran.
st=${PF_PREFLIGHT_ROOT:?}/fake-state; mkdir -p "$st"
[ -n "${NAME:-}" ] || exit 2
{ echo "create worker $NAME"; echo "create state-bucket ${STATE_BUCKET:-wp-on-cf-tfstate}"; } >> "$PF_PREFLIGHT_ROOT/calls.log"
: > "$st/$NAME"; printf '%s' "${MYSQL_DATABASE:-}" > "$st/db-$NAME"; echo "build id fake"
