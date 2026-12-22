#!/bin/bash
# Put the pc1202 known-bad fixture plugin into a plugins directory (#1649 item 2, TM-PC1202 MUST 7, T8).
#   PC_FIXTURE=1 THROWAWAY=1 SITE=<throwaway name> tests/plugins/pc-fixture.sh <plugins-dir>
#   PC_FIXTURE=1 THROWAWAY=1 SITE=<name it deploys to> tests/plugins/pc-fixture.sh --check <build or plugins dir>
# The fixture fatals on activation on purpose. It is in no default build: build.sh does not read tests/fixtures/.
# This script is the ONLY way in, and it refuses unless ALL of these hold:
#   - PC_FIXTURE=1 (an explicit variable), THROWAWAY=1, and SITE set;
#   - SITE starts with pc1202 (the sprint's own names);
#   - SITE is not a live site: no deploy/wfp/live-sites/<SITE> and no deploy/live-sites/<SITE>.env (the same two
#     markers obs_live_site reads), and not a demo site. The markers are read under PC_ROOT (tests only; default is this
#     repo) and the directory deploy/wfp MUST exist there: a copy with no deploy/ has no markers, and that is a refusal,
#     never a pass.
# --check (RV-1653 S4): for a deploy step to call with the name it deploys to. A tree that holds pc-known-bad is refused
# unless the same conditions hold for THAT name; a tree without it passes. Wiring it into deploy/wfp/site.sh is a deploy
# change and is not made here.
# It copies a tree, never a link, and prints what it did. Run it on the throwaway box after build.sh.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=${PC_ROOT:-$(cd "$here/../.." && pwd)}
mode=install
if [ "${1:-}" = --check-build ]; then
  mode=build
  tier=${2:?tier required}
  recorded=${3:?recorded build id required}
  shift 3
fi
if [ "${1:-}" = --check ]; then mode=check; shift; fi
dest=${1:?usage: PC_FIXTURE=1 THROWAWAY=1 SITE=<name> pc-fixture.sh [--check] <dir>}
refuse() { echo "pc-fixture: $1; refused" >&2; exit 1; }
conditions() {
  [ "${PC_FIXTURE:-}" = 1 ] || refuse "needs PC_FIXTURE=1"
  [ "${THROWAWAY:-}" = 1 ] || refuse "needs THROWAWAY=1 (the plugin fatals on purpose)"
  site=${SITE:-}
  [ -n "$site" ] || refuse "needs SITE=<throwaway name>"
  case $site in pc1202*) ;; *) refuse "SITE must start with pc1202" ;; esac
  case $site in */*|*..*) refuse "bad SITE" ;; esac
  [ -d "$root/deploy/wfp" ] || refuse "no deploy/wfp under $root, so the live-site markers cannot be read"
  for marker in "$root/deploy/wfp/live-sites/$site" "$root/deploy/live-sites/$site.env" "$root/deploy/wfp/demo-sites/$site"; do
    [ ! -e "$marker" ] || refuse "$site is a live or demo site"
  done
}
# The trusted S2 job always stages a fixture. Remote packs may already
# contain it, so do not decide by searching the unpacked plugins tree.
if [ "$mode" = build ]; then
  conditions
  case "$tier:$site" in a:pc1202a|b:pc1202b) ;; *) refuse "tier and destination differ" ;; esac
  actual=$(sed -n 's/^export default "\(.*\)";$/\1/p' "$dest/build-id.js") || refuse "cannot read staged build id"
  [ "$actual" = "$recorded" ] || refuse "staged build id differs"
  exit 0
fi
if [ "$mode" = check ]; then
  [ -d "$dest" ] || refuse "no directory $dest"
  if [ -e "$dest/pc-known-bad" ] || find "$dest" -maxdepth 3 -name 'pc-known-bad*' 2>/dev/null | grep -q .; then
    conditions
    echo "pc-fixture: $dest holds pc-known-bad and $site passes every condition" >&2
  fi
  exit 0
fi
conditions
[ -d "$dest" ] || refuse "no plugins dir $dest"
src=$here/../fixtures/pc-known-bad/pc-known-bad
[ -f "$src/pc-known-bad.php" ] || refuse "fixture missing"
rm -rf "${dest:?}/pc-known-bad"
cp -R "$src" "$dest/pc-known-bad"
echo "pc-fixture: pc-known-bad installed for $site (fatals on activation on purpose)" >&2
