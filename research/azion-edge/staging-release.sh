#!/usr/bin/env bash
set -euo pipefail
umask 077
if [ "$#" -ne 6 ]; then
  echo "Usage: $0 <up|release> <private-site-directory> <token-file> <WordPress ZIP> <asset URL> <WooCommerce ZIP>" >&2
  exit 2
fi
action=$1
site=$(cd "$2" && pwd -P)
token=$3
archive=$4
asset=$5
woo=$6
here=$(cd "$(dirname "$0")" && pwd -P)
case "$action" in up|release) ;; *) exit 2 ;; esac
woo_url=$(python3 - "$asset" "$woo" <<'PY'
import pathlib,sys,urllib.parse
url=urllib.parse.urlsplit(sys.argv[1])
if url.scheme!="https" or not url.hostname or not url.hostname.endswith(".workers.dev") or url.query or url.fragment:
    raise SystemExit("Use the generated HTTPS static asset Worker URL")
print(urllib.parse.urljoin(sys.argv[1],urllib.parse.quote(pathlib.Path(sys.argv[2]).name)))
PY
)
mkdir -p "$site/bundle"
PF_AZION_WOO_ARCHIVE="$woo" PF_AZION_WOO_URL="$woo_url" \
  bash "$here/bundle-site.sh" "$archive" "$site/bundle" "$asset"
gitleaks stdin --redact=100 < "$site/bundle/site.mjs"
python3 -u "$here/staging.py" "$action" "$site" --token-file "$token"
