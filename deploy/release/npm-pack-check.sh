#!/bin/bash
# Pack the npm package once and check THAT tarball (pagefeather#2006; ernst TM-NP1209-7 and 8). npm-publish.yml runs this in both
# jobs, so the dry job on a pull request exercises the code the publish job runs; only the pin differs.
#
#   npm-pack-check.sh <dest-folder>     packs into <dest-folder> and prints the tarball path as the LAST line
#
# Checks, in order, each one a refusal (exit 1): `npm pack --ignore-scripts`; the golden file list (tests/package, #2003) against
# `npm pack --dry-run` AND against the file list of the tarball itself; the tarball secret scan (tests/ci/tarball-scan.sh, #2003),
# which reads the unpacked files; and a pin in the tarball that is not the placeholder, names v<VERSION>, and has its three
# sha256 digests (sha256, sha256Wp, sha256Wasmer).
# Zero dependencies: nothing is installed. Lifecycle scripts never run.
set -euo pipefail
cd "$(dirname "$0")/../.."
dest=${1:?usage: npm-pack-check.sh <dest-folder>}
mkdir -p "$dest"

name=$(npm pack --silent --ignore-scripts --pack-destination "$dest" | tail -n 1)
tgz="$dest/$name"
[ -f "$tgz" ] || { echo "npm-pack-check: npm pack made no tarball" >&2; exit 1; }

node tests/package/pack-files-test.mjs >&2

got=$(tar -tzf "$tgz" | sed 's#^package/##' | grep -v '/$' | LC_ALL=C sort)
want=$(LC_ALL=C sort tests/package/golden-files.txt)
if [ "$got" != "$want" ]; then
  echo "npm-pack-check: the tarball's files are not the golden list:" >&2
  echo "$want" > "$dest/want.txt"; echo "$got" > "$dest/got.txt"
  diff "$dest/want.txt" "$dest/got.txt" >&2
  exit 1
fi

bash tests/ci/tarball-scan.sh "$tgz" >&2

version=$(tr -d '[:space:]' < VERSION)
pin=$(tar -xzOf "$tgz" package/deploy/provision/bundle-pin.json)
# The pin that was attested and written is the pin that ships: the bytes, not the shape.
tar -xzOf "$tgz" package/deploy/provision/bundle-pin.json | cmp - deploy/provision/bundle-pin.json >&2 || { echo "npm-pack-check: the pin in the tarball is not the pin file that was written" >&2; exit 1; }
echo "$pin" | node -e '
  const p = JSON.parse(require("fs").readFileSync(0, "utf8"));
  const v = process.argv[1];
  if (!/^[0-9a-f]{64}$/.test(p.sha256Wasmer || "")) {
    console.error("npm-pack-check: the pin in the tarball has no WASIX operator digest");
    process.exit(1);
  }
  if (!/^[0-9a-f]{64}$/.test(p.sha256Wp || "")) {
    console.error("npm-pack-check: the pin in the tarball has no sha256Wp of 64 hex digits, which the site add of the management API needs");
    process.exit(1);
  }
  if (p.tag !== "v" + v || !/^[0-9a-f]{64}$/.test(p.sha256 || "")) { console.error("npm-pack-check: the pin in the tarball is a placeholder or names " + p.tag + ", not v" + v); process.exit(1); }
' "$version" >&2

echo "$tgz"
