#!/bin/bash
# mr1214 latency attribution (#2549), PHASE 2 of 3: UNTRUSTED. Runs as user pfjob (not root) with NO credential on the box and no route to the metadata service.
# A fresh clone at PF_SHA, then the bundles the job uploads, built the way the release builds them (deploy/release/build-bundle.sh):
#   bundle-a  BUNDLE_ENGINE=a: approach A (index-a-lean.js, remote packs in release/), for the configs a-c20 and a-c100
#   bundle-b  the b-dosql bundle, for the config b
# The result is ONE tarball of DATA in /home/pfjob/work. Root checks it (regular files, no link, no absolute or .. path, only bundle-a/ and bundle-b/) and
# extracts it into its own directory. Operator step before create: replace __PF_SHA__ and __CONFIGS__ with sed; both must equal job.sh's. Read the file back.
# CONFIGS is a space list from: a-c20 a-c100 b. NOT RUN yet: the first real run is the proof.
set -euo pipefail
PF_SHA=__PF_SHA__
CONFIGS="__CONFIGS__"
case $PF_SHA in __*|*[!0-9a-f]*) echo "PF_SHA is not a 40-hex commit"; exit 9;; esac
[ ${#PF_SHA} = 40 ] || exit 9
for c in $CONFIGS; do case $c in a-c20|a-c100|b) ;; *) echo "CONFIGS holds a name that is not a-c20, a-c100 or b"; exit 9;; esac; done
W=$HOME/work; PFD=$HOME/pf
mkdir -p "$W"
git clone -q https://github.com/skyphusion-labs/pagefeather.git "$PFD"
cd "$PFD" && git checkout -q "$PF_SHA"
[ "$(git rev-parse HEAD)" = "$PF_SHA" ] || { echo "clone HEAD is not PF_SHA"; exit 13; }
export ALLOW_DIRTY=0
mkdir -p "$W/bundles"
case " $CONFIGS " in *" a-c20 "*|*" a-c100 "*) BUNDLE_ENGINE=a deploy/release/build-bundle.sh "$W/bundles/bundle-a" || exit 21 ;; esac
case " $CONFIGS " in *" b "*) deploy/release/build-bundle.sh "$W/bundles/bundle-b" || exit 22 ;; esac
tar -C "$W/bundles" -czf "$W/bundles.tgz" . || exit 23
echo "untrusted phase ok: $(ls "$W/bundles" | tr '\n' ' ')"
