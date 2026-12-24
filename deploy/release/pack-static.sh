#!/usr/bin/env bash
# Pack <build dir>/public as the static archive (#4489):
#   deploy/release/pack-static.sh <build dir> <archive>
# COPYFILE_DISABLE: without it, macOS tar adds a ._* entry for each file that has extended attributes, and the
# upload refuses that archive.
set -euo pipefail
export COPYFILE_DISABLE=1
tar -czf "${2:?usage: pack-static.sh <build dir> <archive>}" -C "${1:?}" public
