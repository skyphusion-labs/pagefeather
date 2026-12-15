#!/bin/bash
# Sourced by the pack end-to-end tests. Run in a subshell to scope cleanup.
check_private_packs() ( # check_private_packs <label> <origin> [authenticated curl options]
  local label=$1 origin=$2
  shift 2
  local file path public authenticated inventory
  local count=0 failed=0
  inventory=$(mktemp) || return 1
  trap 'rm -f "$inventory"' EXIT
  find build/public/_pf -type f -print0 > "$inventory" || return 1
  while IFS= read -r -d '' file; do
    path=/${file#build/public/}
    count=$((count + 1))
    public=$(curl -q -sS --globoff --max-time 10 -o /dev/null -w '%{http_code}' "$origin$path") || public=error
    authenticated=$(curl -q -sS --globoff --max-time 10 -o /dev/null -w '%{http_code}' "$@" "$origin$path") || authenticated=error
    if [ "$public" != 404 ] || [ "$authenticated" != 404 ]; then
      echo "FAIL $label: $path (public $public, authenticated $authenticated)"
      failed=1
    fi
  done < "$inventory"
  if [ "$count" = 0 ]; then
    echo "FAIL $label: no files found in build/public/_pf/"
    return 1
  fi
  if [ "$failed" = 0 ]; then
    echo "PASS $label: all $count files in /_pf/ returned 404 for both callers"
  fi
  return "$failed"
)
