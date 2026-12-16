#!/bin/bash
# preflight fake of deploy/variants/r2-empty.sh <endpoint> <bucket>: nothing to empty.
[ -n "${1:-}" ] && [ -n "${2:-}" ] && [ -s "${R2_CRED_FILE:-}" ] || exit 2
echo "$2: 0 object(s) deleted"
