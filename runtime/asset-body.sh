# shellcheck shell=bash
# asset_body_ok <code> <size> <url> <base> <public-dir>: exit 0 when a script or stylesheet of the site
# answered a real body, 1 when not. e2e.sh's scripts_ok checks every asset a page loads with it (#578).
#   ok:    200 with 32 bytes or more;
#          200 with fewer bytes, when the build's own copy (<public-dir>/<path>, query dropped) has exactly that
#          size. WordPress 7.2 ships reusable-blocks/style.min.css and nux/style.min.css with 0 bytes (#2497).
#   fail:  any other code; a short body with no such file (load-scripts.php answered one newline per handle,
#          #578); a short body for a file whose size differs; a path with "..".
# Test: tests/asset-body-test.sh.
asset_body_ok() {
  local code=$1 size=$2 url=$3 base=$4 pub=$5 path have
  [ "$code" = 200 ] || return 1
  [ "$size" -lt 32 ] || return 0
  case "$url" in "$base"/*) ;; *) return 1 ;; esac
  path=${url#"$base"}; path=${path%%\?*}; path=${path%%#*}
  case "$path" in *..*) return 1 ;; esac
  [ -f "$pub$path" ] || return 1
  have=$(wc -c < "$pub$path" | tr -d ' ')
  [ "$have" = "$size" ]
}
