#!/usr/bin/env bash
set -euo pipefail
if [ "$#" -lt 1 ] || [ "$#" -gt 2 ]; then
  echo "Usage: $0 <private-staging-directory> [attempts]" >&2
  exit 2
fi
directory=$(cd "$1" && pwd -P)
attempts=${2:-3}
case "$attempts" in
  ''|*[!0-9]*) echo "Attempts must be a positive integer" >&2; exit 2 ;;
esac
if [ "$attempts" -lt 1 ] || [ "$attempts" -gt 20 ]; then
  echo "Use 1 to 20 attempts" >&2
  exit 2
fi
harness="$(dirname "$0")/staging.py"
ops=1
site=1
# Verify the services even when a checkout is interrupted. Every checkout uses a new cart.
python3 -u "$harness" verify-ops "$directory" || ops=0
for (( i=1; i<=attempts; i++ )); do
  if python3 -u "$harness" verify-site "$directory"; then site=0; break; fi
  if [ "$i" -lt "$attempts" ]; then sleep 3; fi
done
[ "$ops" -eq 1 ] && [ "$site" -eq 0 ]
