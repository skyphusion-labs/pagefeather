#!/usr/bin/env bash
# Copy each image in tests/ci/service-images.txt from its upstream to our GHCR mirror, by digest (#3713).
#   crane auth login ghcr.io -u <user> --password-stdin   (a token with write:packages)
#   tests/ci/mirror-service-images.sh
# Needs crane. The copy keeps every platform, so the mirror has the same index digest as the upstream.
# A NEW GHCR package is not public. An organization owner makes it public once, in the package settings page (there is no API for it).
# The last step reads every image back with no credentials, as a runner does, so it fails while a package is not public.
set -euo pipefail
cd "$(dirname "$0")/../.."
command -v crane >/dev/null || { echo "mirror-service-images: crane not found" >&2; exit 2; }
while read -r ref digest upstream; do
  case "$ref" in ''|'#'*) continue ;; esac
  crane copy "$upstream@$digest" "$ref" </dev/null
done < tests/ci/service-images.txt
python3 -I tests/ci/service_images.py --resolve
