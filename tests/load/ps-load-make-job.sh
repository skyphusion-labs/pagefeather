#!/bin/bash
# Usage: ps-load-make-job.sh <B_A url> <B_K url> > job.sh
# Writes the job script with the two site urls filled in. Refuses anything that is not a plain https origin.
# A url of "none" skips that tier (a one-tier job).
set -eu
re='^(https://[A-Za-z0-9.-]+|none)$'
[[ $1 =~ $re && $2 =~ $re ]] || { echo "urls must be https://host with no path or credentials" >&2; exit 2; }
sed -e "s|@@B_A@@|$1|" -e "s|@@B_K@@|$2|" "$(dirname "$0")/ps-load-job.sh"
