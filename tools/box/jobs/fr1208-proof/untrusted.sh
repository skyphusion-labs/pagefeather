#!/bin/bash
# fr1208 run 3, PHASE 2 of 3: UNTRUSTED. Runs as user pfjob (NOT root) under the box's build limit, with no creds on the box, no route to the metadata
# service, and no read of /root or the user-data (box.py checks that from pfjob's side before this starts).
# A fresh `git clone` of main at PF_SHA, then the two builds the root phase deploys with BUILD=0 (TM-FR1208-BOX 1):
#   build-b.tgz  the b-dosql build that `up.sh` (SITES=none) needs in place (build_dosql, deploy/wfp/lib.sh)
#   build-a.tgz  the approach A build that `KIND=a site add` needs in place (a_remote_pack_defaults + build_a, as deploy/wfp/site does)
# What this phase hands over is DATA in /home/pfjob/work. Root never runs anything from this tree: it checks each tarball (regular files only, no absolute
# path, no .., no link), extracts it into ITS OWN clone and deploys with BUILD=0. Operator step before create: replace __PF_SHA__ with sed.
# NOT RUN yet: the first real run is the proof.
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
export WOO_ACTIVE=1
# deref_links <build dir>: build.sh keeps an upstream clone in build/cache with a symlink. Root refuses every link in the tarball, so each link is replaced by a copy
# of its target. A link whose target is not inside <build dir>, or does not exist, is refused (28); a link left after the pass is refused too.
deref_links() {
  local d l t n=0
  d=$(cd "$1" && pwd -P) || return 28
  while IFS= read -r -d '' l; do
    [ -L "$l" ] || continue
    t=$(cd "$(dirname "$l")" && readlink -f "$(readlink "$l")" 2> /dev/null) || t=""
    [ -e "$t" ] || { echo "CHECK: a link in build/ points at nothing: refused"; return 28; }
    case "$t" in "$d"/*) ;; *) echo "CHECK: a link in build/ points outside it: refused"; return 28;; esac
    rm "$l" && cp -RL "$t" "$l" || { echo "CHECK: a link in build/ could not be replaced by a copy"; return 28; }
    n=$((n + 1))
  done < <(find "$d" -type l -print0 | LC_ALL=C sort -z)
  [ -z "$(find "$d" -type l -print -quit)" ] || { echo "CHECK: a link is left in build/ after the copies: refused"; return 28; }
  echo "deref: $n link(s) replaced by copies"
}
pack() {  # pack <b|a>: the id of the build, the links copied, build/ (without the cache) tarred to $W/build-<kind>.tgz
  local id
  id=$(sed -n 's/export default "\(.*\)";/\1/p' "$APP/build/build-id.js")
  [ -n "$id" ] || { echo "no build id ($1)"; exit 22; }
  echo "$1 $id" >> "$W/build-ids.txt"
  deref_links "$APP/build" || exit $?
  tar -C "$APP" --exclude=build/cache -czf "$W/build-$1.tgz" build
}
: > "$W/build-ids.txt"
build_dosql || exit 21
pack b
a_remote_pack_defaults
mkdir -p "$W/diag"
# #2034: on a failed build, the tail of the dev server's own log goes to box.log (pfjob holds no credential; the dev server uses local values only),
# and a copy goes to $W/diag, which job.sh ships in out.tgz on a pass. The memwatch lines in box.log say whether the OOM killer ended it.
build_a || { rc=$?; tail -n 400 "$APP/dev.log" > "$W/diag/dev-a.log" 2> /dev/null; echo "build_a rc $rc; free -m: $(free -m | awk '/^Mem:/{print "used " $3 " avail " $7}'); dev.log tail:"; grep -v '^[[:space:]]*$' "$APP/dev.log" 2> /dev/null | grep -v 'Duplicate key\|original key\|SEEK_\|^ *[│╵~]' | tail -n 40 | cut -c1-300; exit 23; }
tail -n 400 "$APP/dev.log" > "$W/diag/dev-a.log" 2> /dev/null || true
rm -f "$APP/build/opcache.log"   # the marker of a b-dosql build, as deploy/wfp/site does after build_a (#1931)
a_build_check || exit 24
pack a
echo "untrusted phase ok: $(wc -l < "$W/build-ids.txt" | tr -d ' ') build(s)"
