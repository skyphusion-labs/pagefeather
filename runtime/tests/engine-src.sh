#!/bin/sh
# Prints the engine source: runtime/index.js, then each runtime/index/*.mjs in sorted name order
# (LC_ALL=C), each after a newline. Same text as engineSrc() in engine-src.mjs (#1994).
# A missing or empty runtime/index/ prints index.js, byte for byte.
#   sh runtime/tests/engine-src.sh [runtime dir]
# Use it as: sh "$HERE/engine-src.sh" > "$T/engine.js", then grep that file. $(...) would drop trailing newlines.
set -eu
R=${1:-$(cd "$(dirname "$0")/.." && pwd)}
cat "$R/index.js"
if [ -d "$R/index" ]; then
	for f in $(cd "$R/index" && LC_ALL=C ls | LC_ALL=C sort); do
		case $f in
		*.mjs) printf '\n'; cat "$R/index/$f" ;;
		esac
	done
fi
