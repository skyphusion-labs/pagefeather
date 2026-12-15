#!/bin/bash
# mr1214 latency attribution (#2549), PHASE 2 of 3: UNTRUSTED. Runs as user pfjob (not root) with NO credential on the box and no route to the metadata service.
# A fresh clone at PF_SHA, then the bundles the job uploads, built the way the release builds them (deploy/release/build-bundle.sh):
#   bundle-a  BUNDLE_ENGINE=a: approach A (index-a-lean.js, remote packs in release/), for the configs a-c20 and a-c100
#   bundle-b  the b-dosql bundle, for the config b
#   bundle-wa the approach A build (runtime/build) the way deploy/wfp/site builds it for KIND=a (a_remote_pack_defaults, build_a, WOO_ACTIVE=1: the same engine and
#             packs as bundle-a), in its OWN fresh clone, for the config wa-c100 (root deploys it with BUILD=0 through deploy/wfp/site add)
# The result is ONE tarball of DATA in /home/pfjob/work. Root checks it (regular files, no link, no absolute or .. path, only bundle-a/, bundle-b/ and bundle-wa/) and
# extracts it into its own directory. Operator step before create: replace __PF_SHA__ and __CONFIGS__ with sed; both must equal job.sh's. Read the file back.
# CONFIGS is a space list from: a-c20 a-c100 b wa-c100. NOT RUN yet: the first real run is the proof.
set -euo pipefail
PF_SHA=__PF_SHA__
CONFIGS="__CONFIGS__"
case $PF_SHA in __*|*[!0-9a-f]*) echo "PF_SHA is not a 40-hex commit"; exit 9;; esac
[ ${#PF_SHA} = 40 ] || exit 9
for c in $CONFIGS; do case $c in a-c20|a-c100|b|wa-c100) ;; *) echo "CONFIGS holds a name that is not a-c20, a-c100, b or wa-c100"; exit 9;; esac; done
W=$HOME/work; PFD=$HOME/pf
mkdir -p "$W"
git clone -q https://github.com/skyphusion-labs/pagefeather.git "$PFD"
cd "$PFD" && git checkout -q "$PF_SHA"
[ "$(git rev-parse HEAD)" = "$PF_SHA" ] || { echo "clone HEAD is not PF_SHA"; exit 13; }
export ALLOW_DIRTY=0
mkdir -p "$W/bundles"
case " $CONFIGS " in *" a-c20 "*|*" a-c100 "*) BUNDLE_ENGINE=a deploy/release/build-bundle.sh "$W/bundles/bundle-a" || exit 21 ;; esac
case " $CONFIGS " in *" b "*) deploy/release/build-bundle.sh "$W/bundles/bundle-b" || exit 22 ;; esac
case " $CONFIGS " in *" wa-c100 "*)
  # a second, fresh clone: the bundle build above leaves its own state in the first one
  PFW=$HOME/pf-wa
  git clone -q https://github.com/skyphusion-labs/pagefeather.git "$PFW" || exit 24
  ( cd "$PFW" && git checkout -q "$PF_SHA" && [ "$(git rev-parse HEAD)" = "$PF_SHA" ] ) || { echo "WfP clone HEAD is not PF_SHA"; exit 13; }
  # deref_links <build dir>: build.sh keeps an upstream clone in build/cache with a symlink. Root refuses every link in the tarball, so each link is replaced by a copy of
  # its target. A link whose target is not inside <build dir>, or does not exist, is refused (28); a link left after the pass is refused too.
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
  (
    cd "$PFW" || exit 24
    export WOO_ACTIVE=1
    . deploy/wfp/lib.sh   # no reference.env, no credential, no API call in this phase
    a_remote_pack_defaults
    build_a || { rc=$?; echo "build_a rc $rc; dev.log tail:"; grep -v '^[[:space:]]*$' "$APP/dev.log" 2> /dev/null | tail -n 40 | cut -c1-300; exit 25; }
    rm -f "$APP/build/opcache.log"   # the marker of a b-dosql build, as deploy/wfp/site does after build_a (#1931)
    a_build_check || exit 26
    deref_links "$APP/build" || exit 28
    mkdir -p "$W/bundles/bundle-wa"
    tar -C "$APP" --exclude=build/cache -cf - build | tar -C "$W/bundles/bundle-wa" -xf - || exit 27
    echo "wa build $(sed -n 's/export default "\(.*\)";/\1/p' "$APP/build/build-id.js")"
  ) || exit $?
  ;;
esac
tar -C "$W/bundles" -czf "$W/bundles.tgz" . || exit 23
echo "untrusted phase ok: $(ls "$W/bundles" | tr '\n' ' ')"
