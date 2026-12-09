#!/bin/bash
# Write the bundle pin of the npm package (pagefeather#2006; ernst TM-NP1209-1). The pin is { tag, sha256 }: the digest of the
# release's a.SHA256SUMS (deploy/provision/bundle-fetch.mjs reads it). It is only as good as what the digest was taken from, so
# this script takes it from files that passed every check below, never from an unchecked download:
#
#   npm-pin.sh --dir <assets> --tag vX.Y.Z --out <bundle-pin.json> --attest <owner/repo> <tag-commit-sha>
#   npm-pin.sh --dir <assets> --tag vX.Y.Z --out <bundle-pin.json> --dry
#
# <assets> holds a.SHA256SUMS and every a.* asset of the release, and nothing else. In order:
#   1. --attest: `gh attestation verify` on a.SHA256SUMS. The attestation must come from release-bundle.yml of this repository,
#      run on refs/tags/<tag>, at the tag commit. A branch run of a workflow with that name does not pass. Nothing is written
#      or parsed before this passes.
#   2. a.SHA256SUMS is at most 1 MiB and strict: `<64 lower hex><two spaces>a.<name>`, no duplicate, at most 1000 lines.
#   3. The files in <assets> are exactly the files a.SHA256SUMS names, plus a.SHA256SUMS itself, and each hashes to its line.
#   4. Only then is <out> written (by rename), with the sha256 of a.SHA256SUMS.
# --dry skips step 1 and says so: the dry job of npm-publish.yml checks the pin code path with a made-up digest and never
# publishes. Neither flag is exit 2, so a caller cannot skip the attestation by leaving an argument out.
# Exit 0 pinned, 1 a check failed, 2 bad arguments.
set -u

die() { echo "npm-pin: $*" >&2; exit 1; }
usage() { echo "npm-pin: usage: npm-pin.sh --dir <assets> --tag vX.Y.Z --out <file> (--attest <owner/repo> <sha> | --dry)" >&2; exit 2; }

dir=""; tag=""; out=""; mode=""; repo=""; sha=""
while [ $# -gt 0 ]; do
  case "$1" in
    --dir) [ $# -ge 2 ] || usage; dir=$2; shift 2 ;;
    --tag) [ $# -ge 2 ] || usage; tag=$2; shift 2 ;;
    --out) [ $# -ge 2 ] || usage; out=$2; shift 2 ;;
    --attest) [ $# -ge 3 ] || usage; [ -z "$mode" ] || usage; mode=attest; repo=$2; sha=$3; shift 3 ;;
    --dry) [ -z "$mode" ] || usage; mode=dry; shift ;;
    *) usage ;;
  esac
done
[ -n "$dir" ] && [ -n "$tag" ] && [ -n "$out" ] && [ -n "$mode" ] || usage
[[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "tag $tag is not vX.Y.Z"
[ -d "$dir" ] || die "$dir is not a folder"
sums="$dir/a.SHA256SUMS"
[ -f "$sums" ] && [ ! -L "$sums" ] || die "a.SHA256SUMS is missing from $dir"

hash256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }

# 1. the attestation, before anything reads the content
if [ "$mode" = attest ]; then
  [[ "$repo" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || die "repository $repo is not owner/name"
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || die "commit $sha is not a 40 hex sha"
  gh attestation verify "$sums" --repo "$repo" \
    --signer-workflow "$repo/.github/workflows/release-bundle.yml" \
    --source-ref "refs/tags/$tag" --source-digest "$sha" \
    --cert-oidc-issuer https://token.actions.githubusercontent.com --deny-self-hosted-runners >/dev/null \
    || die "a.SHA256SUMS has no valid attestation from release-bundle.yml on refs/tags/$tag at $sha; refusing to pin"
  echo "npm-pin: a.SHA256SUMS is attested by release-bundle.yml on refs/tags/$tag at $sha"
else
  echo "npm-pin: DRY: a.SHA256SUMS is NOT attested; this pin is for a dry run and must never be published"
fi

# 2. strict shape
size=$(wc -c < "$sums" | tr -d ' ')
{ [ "$size" -gt 0 ] && [ "$size" -le 1048576 ]; } || die "a.SHA256SUMS is $size bytes (1 to 1048576 allowed)"
lines=$(wc -l < "$sums" | tr -d ' ')
{ [ "$lines" -ge 1 ] && [ "$lines" -le 1000 ]; } || die "a.SHA256SUMS has $lines lines (1 to 1000 allowed)"
bad=$(grep -Evc '^[0-9a-f]{64}  a\.[A-Za-z0-9._-]{1,200}$' "$sums")
[ "$bad" = 0 ] || die "a.SHA256SUMS has $bad line(s) that are not '<sha256>  a.<name>'"
[ "$(wc -l < "$sums" | tr -d ' ')" = "$(grep -c '' "$sums")" ] || die "a.SHA256SUMS does not end in a newline"
named=$(awk '{print $2}' "$sums" | LC_ALL=C sort)
# A name twice makes $named differ from the files in the folder, so step 3 refuses it.

# 3. the files are exactly the named files, each at its digest
have=$( (cd "$dir" && ls -A) | grep -v '^a\.SHA256SUMS$' | LC_ALL=C sort)
if [ "$have" != "$named" ]; then
  t=$(mktemp -d "${TMPDIR:-/tmp}/npm-pin.XXXXXX") || exit 1
  echo "$have" > "$t/have"; echo "$named" > "$t/named"
  d=$(diff "$t/have" "$t/named" | head -5 | tr '\n' ' '); rm -rf "$t"
  die "the files in the folder are not the files a.SHA256SUMS names: $d"
fi
for f in $have; do [ -f "$dir/$f" ] && [ ! -L "$dir/$f" ] || die "$f is not a plain file"; done
(cd "$dir" && while read -r h f; do
  [ "$(hash256 "$f")" = "$h" ] || { echo "npm-pin: $f does not match its a.SHA256SUMS line" >&2; exit 1; }
done < a.SHA256SUMS) || exit 1

# 4. write the pin
digest=$(hash256 "$sums")
tmp="$out.tmp.$$"
printf '{\n  "tag": "%s",\n  "sha256": "%s"\n}\n' "$tag" "$digest" > "$tmp" && mv "$tmp" "$out" || die "could not write $out"
echo "npm-pin: wrote $out ($tag, a.SHA256SUMS sha256 $digest, $(echo "$named" | wc -l | tr -d ' ') assets checked)"
