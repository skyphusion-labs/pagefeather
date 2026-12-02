#!/bin/bash
# Put the pc1202 known-bad fixture plugin into a plugins directory (#1649 item 2, TM-PC1202 MUST 7, T8).
#   PC_FIXTURE=1 THROWAWAY=1 SITE=<throwaway name> tests/plugins/pc-fixture.sh <plugins-dir>
# The fixture fatals on activation on purpose. It is in no default build: build.sh does not read tests/fixtures/.
# This script is the ONLY way in, and it refuses unless ALL of these hold:
#   - PC_FIXTURE=1 (an explicit variable), THROWAWAY=1, and SITE set;
#   - SITE starts with pc1202 (the sprint's own names);
#   - SITE is not a live site: no deploy/wfp/live-sites/<SITE> and no deploy/live-sites/<SITE>.env (the same two
#     markers obs_live_site reads), and not a demo site.
# It copies a tree, never a link, and prints what it did. Run it on the throwaway box after build.sh.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
dest=${1:?usage: PC_FIXTURE=1 THROWAWAY=1 SITE=<name> pc-fixture.sh <plugins-dir>}
[ "${PC_FIXTURE:-}" = 1 ] || { echo "pc-fixture: needs PC_FIXTURE=1; refused" >&2; exit 1; }
[ "${THROWAWAY:-}" = 1 ] || { echo "pc-fixture: needs THROWAWAY=1 (the plugin fatals on purpose); refused" >&2; exit 1; }
site=${SITE:-}
[ -n "$site" ] || { echo "pc-fixture: needs SITE=<throwaway name>; refused" >&2; exit 1; }
case $site in pc1202*) ;; *) echo "pc-fixture: SITE must start with pc1202; refused" >&2; exit 1 ;; esac
case $site in */*|*..*) echo "pc-fixture: bad SITE; refused" >&2; exit 1 ;; esac
for marker in "$root/deploy/wfp/live-sites/$site" "$root/deploy/live-sites/$site.env" "$root/deploy/wfp/demo-sites/$site"; do
  [ ! -e "$marker" ] || { echo "pc-fixture: $site is a live or demo site; refused" >&2; exit 1; }
done
[ -d "$dest" ] || { echo "pc-fixture: no plugins dir $dest; refused" >&2; exit 1; }
src=$root/tests/fixtures/pc-known-bad/pc-known-bad
[ -f "$src/pc-known-bad.php" ] || { echo "pc-fixture: fixture missing; refused" >&2; exit 1; }
rm -rf "${dest:?}/pc-known-bad"
cp -R "$src" "$dest/pc-known-bad"
echo "pc-fixture: pc-known-bad installed for $site (fatals on activation on purpose)" >&2
