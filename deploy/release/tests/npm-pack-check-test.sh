#!/bin/bash
# npm-pack-check.sh refuses a pin with no usable sha256Wp (pagefeather#4538): the site add of the management API reads that
# digest (bundlePin in management/site-add.mjs), and a published version cannot be replaced. Each case runs the real script
# on a copy of the tracked tree with its own bundle-pin.json, so it packs, lists and scans as a release does.
# NPM_PACK_CHECK=<script> runs the same cases with another copy of the script (the mutations below).
set -u
# Bash 3.2 (macOS) keeps the quotes of a quoted replacement in ${s//old/new}, so the replacement is not quoted, and the
# bash 5.2 meaning of & in it is switched off: each mutant is then the same text in both (#5238).
shopt -u patsub_replacement 2>/dev/null || :
cd "$(dirname "$0")/../../.." || exit 1
check=${NPM_PACK_CHECK:-deploy/release/npm-pack-check.sh}
work=$(mktemp -d "${TMPDIR:-/tmp}/npm-pack-check-test.XXXXXX") || exit 1
trap 'rm -rf "$work"' EXIT
fail=0
mkdir "$work/tree"
# One tar reads the whole list. xargs can split it, and the reader stops after the first archive.
set -o pipefail
git ls-files -z | tar --null -T - -cf - | tar -xf - -C "$work/tree" || { echo "FAIL the copy of the tracked tree failed"; exit 1; }
set +o pipefail
tracked=$(git ls-files | wc -l | tr -d ' ')
copied=$(find "$work/tree" ! -type d | wc -l | tr -d ' ')
[ "$copied" = "$tracked" ] || { echo "FAIL the copy of the tree has $copied files, and git tracks $tracked"; exit 1; }
cp "$check" "$work/tree/deploy/release/npm-pack-check.sh" || exit 1

v=$(tr -d '[:space:]' < VERSION)
d=$(printf '0123456789abcdef%.0s' 1 2 3 4)
# case_of <name> <wanted exit> <the sha256Wp member of the pin, or nothing>
case_of() {
  printf '{ "tag": "v%s", "sha256": "%s", "sha256Wasmer": "%s"%s }\n' "$v" "$d" "$d" "${3:+, $3}" > "$work/tree/deploy/provision/bundle-pin.json"
  bash "$work/tree/deploy/release/npm-pack-check.sh" "$work/dest" > "$work/out" 2>&1
  got=$?
  if [ "$got" != "$2" ]; then echo "FAIL $1 (wanted exit $2, got $got)"; tail -n 3 "$work/out"; fail=1
  elif [ "$2" = 1 ] && ! grep -q 'the pin in the tarball has no sha256Wp' "$work/out"; then echo "FAIL $1 (refused for another reason)"; tail -n 3 "$work/out"; fail=1
  else echo "PASS $1"; fi
}
case_of "a pin with all four members passes" 0 "\"sha256Wp\": \"$d\""
case_of "a pin with no sha256Wp is refused" 1 ""
case_of "a sha256Wp of 63 hex digits is refused" 1 "\"sha256Wp\": \"${d%?}\""
case_of "a sha256Wp of 65 hex digits is refused" 1 "\"sha256Wp\": \"${d}0\""
case_of "a sha256Wp with a character that is not hex is refused" 1 "\"sha256Wp\": \"${d%?}g\""

# Mutations: each weakens the sha256Wp check in a copy of the script, and must fail exactly its own cases. Run only at the
# top level (NPM_PACK_CHECK unset), and only when every case above passed: in a broken setup a mutant proves nothing.
if [ -z "${NPM_PACK_CHECK:-}" ] && [ "$fail" = 0 ]; then
  mutate() { # name, old, new, then the names of the cases that must fail
    local name=$1 m="$work/mutant-$1.sh" s wanted got; s=$(cat "$check")
    printf '%s\n' "${s//"$2"/$3}" > "$m"
    if cmp -s "$check" "$m"; then echo "FAIL mutation $name: the edit did not change the script"; fail=1; return; fi
    shift 3
    wanted=$(printf '%s\n' "$@")
    NPM_PACK_CHECK="$m" bash "$0" > "$work/mut.out" 2>&1
    got=$(sed -n 's/^FAIL \(.*\) (.*)$/\1/p' "$work/mut.out")
    if [ "$got" = "$wanted" ]; then echo "PASS mutation $name fails its own case(s)"; else echo "FAIL mutation $name: wanted failures of [$wanted], got [$got]"; tail -n 8 "$work/mut.out"; fail=1; fi
  }
  re='!/^[0-9a-f]{64}$/.test(p.sha256Wp || "")'
  missing="a pin with no sha256Wp is refused"
  short="a sha256Wp of 63 hex digits is refused"
  long="a sha256Wp of 65 hex digits is refused"
  nothex="a sha256Wp with a character that is not hex is refused"
  mutate no-wp-check "$re" 'false' "$missing" "$short" "$long" "$nothex"
  mutate wp-only-present "$re" '!p.sha256Wp' "$short" "$long" "$nothex"
  mutate wp-no-end "$re" '!/^[0-9a-f]{64}/.test(p.sha256Wp || "")' "$long"
fi
exit "$fail"
