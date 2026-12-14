#!/bin/bash
# preflight fake of deploy/destroy.sh (approach A): the site and its state marker go.
[ -n "${NAME:-}" ] || exit 2
echo "delete worker $NAME" >> "${PF_PREFLIGHT_ROOT:?}/calls.log"
rm -f "${PF_PREFLIGHT_ROOT:?}/fake-state/$NAME" "$PF_PREFLIGHT_ROOT/fake-state/db-$NAME"
exit "$(cat "$PF_PREFLIGHT_ROOT/remove.rc" 2>/dev/null || echo 0)"
