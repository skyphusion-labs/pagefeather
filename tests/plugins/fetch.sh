#!/bin/bash
# Put pinned plugins or themes from wordpress.org into a WordPress directory.
#   fetch.sh <plugins-dir> [slug ...]           plugins (no slug: every plugin of the list)
#   fetch.sh --themes <themes-dir> [slug ...]   themes (#457; no slug: every theme of the list)
# The list: SUITE=<file> for plugins (default suite.txt; seo.txt is #279, gate2-build.txt #426),
# THEME_SUITE=<file> for themes (default themes.txt). A name without "/" is a file beside this
# script; a path is read as given. Line format: slug version sha256 [anything], "#" comments.
# Each zip is checked against its pinned SHA-256. Refused (non-zero exit, so the build stops):
#   - a slug that is not in the list (#457: it was skipped with exit 0, so a mistyped PLUGINS
#     slug shipped a build without that plugin and no message);
#   - a SHA-256 mismatch or a zip entry outside the pinned slug directory;
#   - a symbolic link in an unzipped tree (zip follows links; content.sh refuses them too);
#   - a child theme whose parent (Template: in style.css) is neither fetched in this run nor
#     already in the themes directory.
# FETCH_CACHE=<dir> moves the zip cache (tests); default runtime/build/cache.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
kind=plugin
[ "${1:-}" != --themes ] || { kind=theme; shift; }
dest=${1:?usage: fetch.sh [--themes] <dir> [slug ...]}; shift
if [ "$kind" = theme ]; then list=${THEME_SUITE:-themes.txt}; else list=${SUITE:-suite.txt}; fi
case $list in */*) ;; *) list=$here/$list ;; esac
[ -f "$list" ] || { echo "fetch: no list $list" >&2; exit 2; }
cache=${FETCH_CACHE:-$here/../../runtime/build/cache}/${kind}s
mkdir -p "$cache" "$dest"
zip_matches() {
  printf '%s  %s\n' "$1" "$2" | shasum -a 256 -c - >/dev/null 2>&1
}

fetch_zip() (
  local z=$1 sha=$2 url=$3 fallback=$4 tmp attempt
  if [ -f "$z" ]; then
    zip_matches "$sha" "$z" && exit 0
    rm -f -- "$z" || exit 1
  fi
  tmp=$(mktemp "${z}.part.XXXXXX") || exit 1
  trap 'rm -f -- "$tmp"' EXIT
  for attempt in 1 2 3; do
    if { curl -q -sfL "$url" -o "$tmp" || curl -q -sfL "$fallback" -o "$tmp"; } && zip_matches "$sha" "$tmp"; then
      mv -f -- "$tmp" "$z"
      exit $?
    fi
    if [ "$attempt" -lt 3 ]; then sleep "$attempt"; fi
  done
  exit 1
)

install_zip() (
  local z=$1 slug=$2 stage links
  # The extractor can use Unicode path metadata instead of the ZIP header name.
  # Check the extracted tree before replacing the installed copy.
  stage=$(mktemp -d "$dest/.pf-fetch.XXXXXX") || exit 1
  trap 'rm -rf -- "$stage"' EXIT
  unzip -q "$z" -d "$stage" || exit 1
  shopt -s dotglob
  set -- "$stage"/*
  if [ "$#" != 1 ] || [ "$1" != "$stage/$slug" ] || [ ! -d "$1" ] || [ -L "$1" ]; then
    echo "fetch: $kind $slug: the extracted zip must contain only the $slug/ directory" >&2
    exit 1
  fi
  links=$(find "$1" -type l) || exit 1
  if [ -n "$links" ]; then
    echo "fetch: $kind $slug: the extracted directory contains a symbolic link" >&2
    exit 1
  fi
  rm -rf -- "${dest:?}/$slug" && mv -- "$1" "$dest/$slug"
)

want=" $* "
found=" "
while read -r slug ver sha _; do
  case $slug in \#*|'') continue ;; esac
  [ $# -eq 0 ] || [[ $want == *" $slug "* ]] || continue
  case $slug in */*|.|..) echo "fetch: bad $kind slug in $list: $slug" >&2; exit 1 ;; esac
  z=$cache/$slug-$ver.zip
  # Some plugins have no zip for their current version (no tag): duplicate-page
  # 4.5.9 answered 404 at <slug>.<ver>.zip and is at <slug>.zip (2026-11-05).
  # The SHA-256 check below refuses the fallback once the plugin moves on.
  fetch_zip "$z" "$sha" "https://downloads.wordpress.org/$kind/$slug.$ver.zip" \
    "https://downloads.wordpress.org/$kind/$slug.zip" || { echo "fetch: $kind $slug $ver: the zip could not be fetched or does not match the pinned SHA-256; refused" >&2; exit 1; }
  # Inspect the pinned archive before touching the existing install.
  if ! python3 -I - "$z" "$slug" <<'PYZIP'
import stat
import sys
import zipfile

path, slug = sys.argv[1:]
try:
    with zipfile.ZipFile(path) as archive:
        entries = archive.infolist()
        for entry in entries:
            if entry.create_system == 3 and stat.S_ISLNK(entry.external_attr >> 16):
                sys.exit("fetch: the zip contains a symbolic link")
            name = entry.orig_filename
            parts = name.removesuffix("/").split("/")
            if (not name.startswith(slug + "/") or "\\" in name or "\x00" in name
                    or any(part in ("", ".", "..") for part in parts)):
                sys.exit(1)
        if not entries:
            sys.exit(1)
except (OSError, ValueError, zipfile.BadZipFile):
    sys.exit(1)
PYZIP
  then
    echo "fetch: $kind $slug: the zip is unreadable, empty or has an entry outside $slug/; refused" >&2
    exit 1
  fi
  install_zip "$z" "$slug"
  found="$found$slug "
  echo "fetch: $kind $slug $ver ($(du -sk "$dest/$slug" | cut -f1) KiB)" >&2
done < "$list"
missing=""
for s in "$@"; do [[ $found == *" $s "* ]] || missing="$missing $s"; done
[ -z "$missing" ] || { echo "fetch: not pinned in $list:$missing; refused (pin each one: slug version sha256)" >&2; exit 1; }
if [ "$kind" = theme ]; then
  for s in $found; do
    # As WordPress reads a header (get_file_data): any of " \t/*#@" before the key, any case,
    # and a closing "*/" is not part of the value.
    # WordPress reads theme headers from the first 8 KiB only (get_file_data). twentytwenty 3.3 has "/* TEMPLATE: COVER */"
    # far below that, in its CSS, and is no child theme (#937).
    parent=$(head -c 8192 "$dest/$s/style.css" 2>/dev/null | grep -iE '^[[:space:]/*#@]*Template:' | head -1 | sed -E 's/^[^:]*:[[:space:]]*//; s/[[:space:]]*(\*\/.*)?$//' | tr -d '\r' || true)
    [ -z "$parent" ] || [ -d "$dest/$parent" ] || { echo "fetch: theme $s is a child of $parent, which is not in this build; refused (add $parent to THEMES)" >&2; exit 1; }
  done
fi
