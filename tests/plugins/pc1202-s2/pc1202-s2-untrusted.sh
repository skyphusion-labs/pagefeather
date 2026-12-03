#!/bin/bash
# pc1202 stage s2, PHASE 2 of 3: UNTRUSTED. Runs as user pfjob (NOT root) under a 2 h limit, with no creds on the box, no route to the
# metadata service, and no read of /root or the user-data (box.py checks all three from pfjob's side before this starts).
# Native code runs here: curl, unzip of the plugin zips, the build, the opcache prime. When this phase ends, root kills every
# process of pfjob, writes the build-done marker, and only then do the creds arrive. What this phase hands over is DATA:
#   /home/pfjob/work/build-b.tgz   spikes/b2-wordpress/build of the b-dosql bundle (plugins, fixture, primed opcache)
#   /home/pfjob/work/build-a.tgz   the same for kind a
#   /home/pfjob/work/build-ids.txt "<tier> <build id>"
# Phase 3 (root, with the creds) never runs anything from this tree: it checks the tarballs, extracts them into ITS OWN clone, and
# deploys with BUILD=0 (the build that is there).
# NOT RUN yet: the first real run is s2. __PF_SHA__ is replaced by the operator (sed) before create, like the prep script.
set -euo pipefail
PF_SHA=__PF_SHA__
case $PF_SHA in __*|*[!0-9a-f]*) echo "PF_SHA is not a 40-hex commit"; exit 9;; esac
[ ${#PF_SHA} = 40 ] || exit 9
W=$HOME/work; PFD=$HOME/pf
mkdir -p "$W"
git clone -q https://github.com/skyphusion-labs/pagefeather.git "$PFD"
cd "$PFD" && git checkout -q "$PF_SHA"
[ "$(git rev-parse HEAD)" = "$PF_SHA" ] || { echo "clone HEAD is not PF_SHA"; exit 13; }
. deploy/wfp/reference.env; export ACCOUNT_ID
. deploy/wfp/lib.sh
# every slug of the plugin list is in the build (the harness runs them one at a time, each activated by the harness)
SUITE=pc-top.txt
PLUGINS=$(awk '!/^#/ && NF && $1 !~ /^pc-known-bad$/ {print $1}' tests/plugins/pc-top.txt | tr '\n' ' ')
[ "$(wc -w <<<"$PLUGINS")" -ge 50 ] || { echo "the plugin list gave $(wc -w <<<"$PLUGINS") slugs"; exit 15; }
export SUITE PLUGINS WOO_ACTIVE=1 THROWAWAY=1 CONFORMANCE=on
# BEGIN zipcheck
# zip_check <zip> <slugs> (B4 family): the listing goes to a FILE and unzip's own status is read, then grep reads the file. NEVER
# `unzip -l | grep -q` under pipefail: grep -q exits at the first hit, unzip dies on the closed pipe, and the pipeline reads 141 for a
# plugin that IS in the zip. Prints the refusal; returns 0, 23 (cannot list), 20 (pc-known-bad absent) or 21 (a slug absent).
zip_check() {
  unzip -l "$1" > "$W/zip.lst" || { echo "CHECK: site.zip cannot be listed"; return 23; }
  grep -qF 'plugins/pc-known-bad/' "$W/zip.lst" || { echo "CHECK: pc-known-bad is not in site.zip"; return 20; }
  local s; for s in $2; do grep -qF "plugins/$s/" "$W/zip.lst" || { echo "CHECK: $s is not in site.zip"; return 21; }; done
  return 0
}
# END zipcheck
build_one() {  # build_one <b|a> <site name that will carry the fixture>
  local tier=$1 site=$2 id
  if [ "$tier" = b ]; then build_dosql; else export KIND=a OPCACHE_A=1; build_a; fi
  # the known-bad control fixture goes into the tree (it is in no default build), then site.zip is rebuilt from that tree
  PC_FIXTURE=1 THROWAWAY=1 SITE=$site tests/plugins/pc-fixture.sh "$APP/build/wordpress/wp-content/plugins"
  ( cd "$APP/build" && zip -qr -9 site.zip wordpress )
  zrc=0; zmsg=$(zip_check "$APP/build/site.zip" "$PLUGINS") || zrc=$?
  [ "$zrc" = 0 ] || { echo "$zmsg ($tier)"; exit "$zrc"; }
  id=$(sed -n 's/export default "\(.*\)";/\1/p' "$APP/build/build-id.js")
  [ -n "$id" ] || { echo "no build id ($tier)"; exit 22; }
  echo "$tier $id" >> "$W/build-ids.txt"
  tar -C "$APP" -czf "$W/build-$tier.tgz" build
}
: > "$W/build-ids.txt"
build_one b pc1202b
build_one a pc1202a
echo "untrusted phase ok: $(cat "$W/build-ids.txt" | tr '\n' ';')"
