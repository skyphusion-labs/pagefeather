# shellcheck shell=bash

# live_site_marker <name>: print a matching marker. Return 1 for no match or 2 for an unreadable registry.
# Keep case matching and glob settings local to the lookup.
live_site_marker() (
  local name=$1 root marker registry standalone wfp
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
  for registry in "$root/deploy/live-sites" "$root/deploy/wfp/live-sites"; do
    if [ ! -d "$registry" ] || [ ! -r "$registry" ] || [ ! -x "$registry" ]; then
      printf 'cannot read the live-site registry %s. Measurement refused.\n' "${registry#"$root/"}" >&2
      return 2
    fi
  done
  return 1
)
