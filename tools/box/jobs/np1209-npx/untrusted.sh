#!/bin/bash
# np1209 npx job, PHASE 2 of 3: UNTRUSTED. Runs as user pfjob (NOT root) under the box's build limit, with no creds on the box, no route to the
# metadata service, and no read of /root or the user-data (box.py checks that from pfjob's side before this starts).
# It proves the PUBLISHED package runs with no credential and no clone: in an EMPTY folder, `npx --yes pagefeather@0.4.3 --help` and `--version`.
# What this phase hands over is DATA in /home/pfjob/work (the two outputs and a record). Root reads them as data; it executes nothing of pfjob's.
# The version is a constant of this text: any other version string, from the command or from the package, ends the phase with a non-zero exit.
# NOT RUN yet: the first real run is the proof.
set -euo pipefail
PKG_VERSION=0.4.3
SPEC=pagefeather@$PKG_VERSION
W=$HOME/work; E=$HOME/empty
mkdir -p "$W" "$E"
cd "$E"
[ -z "$(ls -A "$E")" ] || { echo "CHECK: the folder is not empty"; exit 14; }
[ ! -e "$E/.git" ] && [ ! -e "$E/package.json" ] && [ ! -e "$E/deploy" ] || { echo "CHECK: a checkout is in the folder"; exit 14; }
command -v node > /dev/null || { echo "CHECK: node is missing (prep installs it)"; exit 15; }
npx --yes "$SPEC" --version > "$W/untrusted-version.txt" 2> "$W/untrusted-version.err"
v=$(cat "$W/untrusted-version.txt")
[ "$v" = "$PKG_VERSION" ] || { echo "CHECK: --version printed a version that is not $PKG_VERSION"; exit 16; }
npx --yes "$SPEC" --help > "$W/untrusted-help.txt" 2> "$W/untrusted-help.err"
grep -qx "pagefeather $PKG_VERSION" <<<"$(head -1 "$W/untrusted-help.txt")" || { echo "CHECK: --help does not open with pagefeather $PKG_VERSION"; exit 16; }
for c in site onboard setup teardown; do grep -q "^  $c " "$W/untrusted-help.txt" || { echo "CHECK: --help does not list $c"; exit 17; }; done
[ -z "$(ls -A "$E")" ] || { echo "CHECK: the package wrote into the working folder"; exit 18; }
echo "untrusted phase ok: pagefeather $v ran with no credential in an empty folder"
