# shellcheck shell=bash

# live_site_marker <name>: print the matching repo-relative marker, if present.
# Keep case matching and glob settings local to the lookup.
live_site_marker() (
  local name=$1 root marker standalone wfp
  local LC_ALL=C
  root=${ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}
  standalone="$root/deploy/live-sites/$name.env"
  wfp="$root/deploy/wfp/live-sites/$name"

  set +f
  unset GLOBIGNORE
  shopt -u failglob
  shopt -s dotglob nocasematch
  for marker in "$root"/deploy/live-sites/* "$standalone" "$root"/deploy/wfp/live-sites/* "$wfp"; do
    if [[ -e "$marker" && ( "$marker" == "$standalone" || "$marker" == "$wfp" ) ]]; then
      printf '%s\n' "${marker#"$root/"}"
      return 0
    fi
  done
  return 1
)
