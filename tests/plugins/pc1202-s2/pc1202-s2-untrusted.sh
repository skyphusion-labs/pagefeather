#!/bin/bash
# pc1202 stage s2, PHASE 2 of 3: UNTRUSTED. Runs as user pfjob (NOT root) under a 2 h limit, with no creds on the box, no route to the
# metadata service, and no read of /root or the user-data (box.py checks all three from pfjob's side before this starts).
# Native code runs here: curl, unzip of the plugin zips, the build, the opcache prime. When this phase ends, root kills every
# process of pfjob, writes the build-done marker, and only then do the creds arrive. What this phase hands over is DATA:
#   /home/pfjob/work/build-b.tgz   runtime/build of the b-dosql bundle (plugins, fixture, primed opcache)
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
. deploy/wfp/lib.sh   # #2067: no reference.env (the production account); this phase holds no credential and makes no API call
# every slug of the plugin list is in the build (the harness runs them one at a time, each activated by the harness)
# S2-ONE (lead ruling, #1649 7384819342; #1673): ONE box per tier, and every bundle is the base plus ONE plugin plus the known-bad fixture. All 60
# installed plugins together run the isolate out of memory (s2d), so the installed set stays small. TIER is a or b; BATCH is N-M, a 1-based line range of
# the plugins of pc-top.txt (pc-known-bad is not one), at most 20 (pc1202t1 measured 148 to 237 s per bundle on the 8 vCPU box: 20 bundles take 50 to 80 min).
TIER=__TIER__
BATCH=__BATCH__
case $TIER in a|b) ;; *) echo "TIER is not a or b"; exit 9;; esac
[[ $BATCH =~ ^[0-9]{1,3}-[0-9]{1,3}$ ]] || { echo "BATCH is not N-M"; exit 9; }
SUITE=pc-top.txt
SLUGS=$(awk '!/^#/ && NF && $1 !~ /^pc-known-bad$/ {print $1}' tests/plugins/pc-top.txt | sed -n "${BATCH%-*},${BATCH#*-}p" | tr '\n' ' ')
[ "$(wc -w <<<"$SLUGS")" -ge 1 ] && [ "$(wc -w <<<"$SLUGS")" -le 20 ] || { echo "the batch $BATCH gave $(wc -w <<<"$SLUGS") slugs (1 to 20 wanted)"; exit 15; }
export SUITE WOO_ACTIVE=1 THROWAWAY=1 CONFORMANCE=on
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
# BEGIN packcheck
# packs_check <app dir> <build id>: after the pack step the bundle holds no site or OPcache zip (they left as packs under build/public/_pf/<id>/),
# and that directory holds at least one oc-*.zip and one st-*.zip pack. Prints the refusal; returns 0, 24 (a zip is missing or not empty) or 25
# (no pack). The first box (pc1202s2, 2026-12-03) built b-dosql WITHOUT remote_pack_defaults, so site.zip 187 MiB and opcache.zip 92 MiB stayed
# in the bundle and the 62 MiB gate refused it. deploy/wfp/site add runs remote_pack_defaults before build_dosql; this phase must do the same.
packs_check() {
  local app=$1 id=$2 z p d="$1/build/public/_pf/$2"
  for z in build/site.zip build/opcache.zip; do
    [ -f "$app/$z" ] || { echo "CHECK: $z is missing after the pack step"; return 24; }
    [ "$(wc -c < "$app/$z")" -le 1048576 ] || { echo "CHECK: $z is not empty after the pack step: the remote packs did not leave the bundle"; return 24; }
  done
  [ -d "$d" ] || { echo "CHECK: no pack directory build/public/_pf/$id"; return 25; }
  for p in oc st; do
    ls "$d"/$p-*.zip > /dev/null 2>&1 || { echo "CHECK: no $p-*.zip pack in build/public/_pf/$id"; return 25; }
  done
  return 0
}
# END packcheck
# add_fixture <site>: from the app dir, after the LAST build.sh and BEFORE the remote packs are made. The packs take site.zip as it is then,
# so the known-bad control fixture (in no default build) has to be in the tree and in site.zip by now; it is not in the OPcache prime or the
# file trace (inactive, never requested). zip_check then proves the fixture and every plugin slug are in site.zip, while it still holds them.
add_fixture() {
  PC_FIXTURE=1 THROWAWAY=1 SITE=$1 "$PFD/tests/plugins/pc-fixture.sh" "$APP/build/wordpress/wp-content/plugins" || return 26
  ( cd "$APP/build" && zip -qr -9 site.zip wordpress ) || return 27
  zrc=0; zmsg=$(zip_check "$APP/build/site.zip" "$PLUGINS") || zrc=$?
  [ "$zrc" = 0 ] || { echo "$zmsg"; return "$zrc"; }
  return 0
}
# build_b <site>: build_dosql (deploy/wfp/lib.sh) step by step, in its order, with add_fixture between build.sh and opcache.sh, so the packs carry
# the fixture. remote_pack_defaults first, as deploy/wfp/site add does (OPCACHE_REMOTE=1, SITE_REMOTE=1).
build_b() {
  local site=$1 woo blog; woo=$(woo_active_for_build) || return 2
  remote_pack_defaults
  ( cd "$APP"
    [ -d node_modules ] || npm ci --silent
    engine_ensure || { echo "the PHP engine cannot be resolved"; exit 1; }
    ./prepare.sh || { echo "prepare.sh failed: the loader was not rebuilt"; exit 1; }
    blog=$(mktemp); WOO=$woo WOO_ACTIVE=$woo ./build.sh > "$blog" || { echo "build.sh failed:"; tail -25 "$blog"; rm -f "$blog"; exit 1; }
    tail -1 "$blog"; rm -f "$blog"
    add_fixture "$site" || exit $?
    WOO_ACTIVE=$woo DEV_ENV=dosql-local ./opcache.sh > build/opcache.log 2>&1 || { echo "opcache.sh failed:"; tail -25 build/opcache.log; exit 1; }
    tail -1 build/opcache.log
    remote_pack_build "$woo" || exit 1 ) || return $?
  bundle_size_check
}
# build_a_pc <site>: build_a and a_build_primed (deploy/wfp/lib.sh, deploy/a-settings.sh) in their order, with add_fixture after the last build.sh
# (opcache-a.sh runs it) and before the packs.
build_a_pc() {
  local site=$1 alog
  export KIND=a OPCACHE_A=1
  a_remote_pack_defaults
  ( . "$WFP/../a-settings.sh" && a_settings_check a ) || return 2
  ( cd "$APP"
    [ -d node_modules ] || npm ci --silent
    engine_ensure || { echo "the PHP engine cannot be resolved"; exit 1; }
    ./prepare.sh || { echo "prepare.sh failed: the loader was not rebuilt"; exit 1; }
    . "$WFP/../a-settings.sh"
    alog=$(mktemp); TRACE=${OPCACHE_REMOTE:-0} WOO_ACTIVE=${WOO_ACTIVE:-0} ./opcache-a.sh > "$alog" 2>&1 || { echo "opcache-a.sh failed:"; tail -25 "$alog"; rm -f "$alog"; exit 1; }
    rm -f "$alog"
    a_opcache_count build/opcache.zip || exit 1
    add_fixture "$site" || exit $?
    if [ "${OPCACHE_REMOTE:-0}" = 1 ]; then python3 -I opcache-remote.py build/opcache.zip build/file-trace.json build/build-id.js || exit 1; fi
    if [ "${SITE_REMOTE:-0}" = 1 ]; then python3 -I site-remote.py build/site.zip build/file-trace.json build/build-id.js || exit 1; fi ) || return $?
  bundle_size_check
}
# BEGIN derefcheck
# deref_links <build dir> (pc1202s2c): build.sh keeps an upstream git clone in build/cache (sqlite-database-integration) whose
# packages/plugin-sqlite-database-integration/wp-includes/database is a symlink to ../../mysql-on-sqlite/src/. The trusted phase refuses every
# link in the tarball (job.sh, return 31) and that is right, so each link is replaced here by a copy of its target (cp -RL, which also
# resolves links inside the copy). A link whose target is not inside <build dir>, or does not exist, is refused (return 28): the tarball is
# for root to check, never to carry a path out of build/. A link that is left after the one pass is refused too. Prints the count replaced.
deref_links() {
  local d l t n=0
  d=$(cd "$1" && pwd -P) || return 28
  while IFS= read -r -d '' l; do
    [ -L "$l" ] || continue
    t=$(cd "$(dirname "$l")" && readlink -f "$(readlink "$l")" 2> /dev/null) || t=""
    [ -e "$t" ] || { echo "CHECK: a link in build/ points at nothing: refused"; return 28; }   # GNU readlink -f accepts a missing last component
    case "$t" in "$d"/*) ;; *) echo "CHECK: a link in build/ points outside it: refused"; return 28;; esac
    rm "$l" && cp -RL "$t" "$l" || { echo "CHECK: a link in build/ could not be replaced by a copy"; return 28; }
    n=$((n + 1))
  done < <(find "$d" -type l -print0 | LC_ALL=C sort -z)   # a fixed order, the whole list read before the first copy: the order of find is not one (Ubuntu vs APFS), and a link inside a copied directory is only seen when the outer link goes first
  [ -z "$(find "$d" -type l -print -quit)" ] || { echo "CHECK: a link is left in build/ after the copies: refused"; return 28; }
  echo "deref: $n link(s) replaced by copies"
}
# END derefcheck
build_one() {  # build_one <b|a> <site name that will carry the fixture> <plugin slug>: PLUGINS (exported) is that one slug
  local tier=$1 site=$2 slug=$3 id prc pmsg
  [[ $slug =~ ^[a-z0-9][a-z0-9-]{0,60}$ ]] || { echo "bad plugin slug"; exit 15; }
  if [ "$tier" = b ]; then build_b "$site" || exit $?; else build_a_pc "$site" || exit $?; fi
  id=$(sed -n 's/export default "\(.*\)";/\1/p' "$APP/build/build-id.js")
  [ -n "$id" ] || { echo "no build id ($tier)"; exit 22; }
  prc=0; pmsg=$(packs_check "$APP" "$id") || prc=$?
  [ "$prc" = 0 ] || { echo "$pmsg ($tier)"; exit "$prc"; }
  echo "$tier $slug $id" >> "$W/build-ids.txt"
  deref_links "$APP/build" || exit $?
  # build/cache (the WordPress zip and the upstream clone, 80 to 105 MiB) stays in the tree for the next bundle but is not shipped: nothing in the
  # trusted path reads it (BUILD=0; ernst RV6-LINKS section 3), and without it a tarball is smaller and cannot carry a link from the clone.
  tar -C "$APP" --exclude=build/cache -czf "$W/build-$tier-$slug.tgz" build
}
: > "$W/build-ids.txt"
for slug in $SLUGS; do
  PLUGINS=$slug; export PLUGINS
  build_one "$TIER" "pc1202$TIER" "$slug"
done
echo "untrusted phase ok: $TIER, $(wc -l < "$W/build-ids.txt" | tr -d ' ') bundle(s)"
