#!/bin/bash
# Upload release assets one file at a time (pagefeather#2044). One `gh release upload` of ~200 files in parallel hit GitHub's
# secondary (content-creation) rate limit in the v0.4.0 run, after 180 assets; a release left half uploaded can never be re-run
# (assets are never replaced). So: sequential uploads, a pause between files, and bounded retry passes.
#   upload-assets.sh <tag> <file>...        (needs GITHUB_REPOSITORY and GH_TOKEN, as in Actions)
# A PASS lists the release's assets ONCE (name, size, sha256 digest), then walks the files in order:
#   - same name, same size, same digest: already uploaded in this run, skipped.
#   - same name, any other size or digest (or no digest): red at once. Never a mixed set, never --clobber.
#   - not there: `gh release upload` it, then pause.
# A secondary-rate-limit answer (HTTP 403 "secondary rate limit", or HTTP 429) ends the pass; wait 60s, 120s, 240s, ... then run a
# new pass (which re-lists, so a 403 that landed after the asset was created is seen as present). At most UPLOAD_TRIES (6) passes,
# then red. Any other upload error is red at once. The FIRST pass requires an empty release: assets from another run are never
# accepted (the workflow step before this one refuses too). After the last pass the release is listed once more and its asset
# names must equal EXACTLY the given file names (no extra, none missing), else red. The download-and-verify step after this is the proof.
# LIMIT: a half-made asset (an upload that failed after the asset exists with another size or digest) is red and is NOT removed;
# removing or replacing assets is never done here. The fix is a new version.
set -uo pipefail
tag=${1:?usage: upload-assets.sh <tag> <file>...}; shift
[ $# -gt 0 ] || { echo "upload-assets: no files" >&2; exit 2; }
repo=${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is not set}
tries=${UPLOAD_TRIES:-6}; base=${UPLOAD_BACKOFF_BASE:-60}; pause=${UPLOAD_PAUSE:-2}
err=$(mktemp) || exit 1; list=$(mktemp) || exit 1; trap 'rm -f "$err" "$list"' EXIT
hash256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
die() { echo "::error::upload-assets: $*"; exit 1; }

for f in "$@"; do [ -f "$f" ] && [ ! -L "$f" ] || die "$f is not a regular file"; done
dups=$(for f in "$@"; do basename "$f"; done | sort | uniq -d | head -1); [ -z "$dups" ] || die "two files are named $dups"

# list_assets: name<TAB>size<TAB>digest of every asset of the release; a failed read is red, never an empty list
list_assets() {
  local id
  id=$(gh api "repos/$repo/releases/tags/$tag" --jq .id 2> "$err") && [[ "$id" =~ ^[0-9]+$ ]] || die "cannot read release $tag: $(head -c 200 "$err")"
  gh api --paginate "repos/$repo/releases/$id/assets?per_page=100" --jq '.[] | [.name, .size, .digest] | @tsv' > "$list" 2> "$err" \
    || die "cannot list the assets of $tag: $(head -c 200 "$err")"
}

pass=1; wait=$base
while :; do
  list_assets
  if [ "$pass" = 1 ] && [ -s "$list" ]; then die "release $tag already has assets; refusing to accept assets from another run"; fi
  limited=0; up=0; skipped=0
  for f in "$@"; do
    name=$(basename "$f"); size=$(wc -c < "$f" | tr -d ' ')
    have=$(awk -F'\t' -v n="$name" '$1==n{print $2 "\t" $3; exit}' "$list")
    if [ -n "$have" ]; then
      [ "$have" = "$(printf '%s\tsha256:%s' "$size" "$(hash256 "$f")")" ] || die "$name is on the release with a different size or digest ($have); not replacing it"
      skipped=$((skipped + 1)); continue
    fi
    if gh release upload "$tag" "$f" 2> "$err"; then up=$((up + 1)); sleep "$pause"; continue; fi
    if grep -qiE 'secondary rate limit|HTTP 429' "$err"; then limited=1; break; fi
    die "upload of $name failed (not a rate limit): $(head -c 300 "$err")"
  done
  if [ "$limited" = 0 ]; then
    list_assets
    want=$(for f in "$@"; do basename "$f"; done | LC_ALL=C sort); got=$(cut -f1 "$list" | LC_ALL=C sort)
    [ "$want" = "$got" ] || die "the release assets are not exactly the given files; extra or missing: $(diff <(printf '%s\n' "$want") <(printf '%s\n' "$got") | grep '^[<>]' | head -5 | tr '\n' ' ')"
    echo "upload-assets: done in $pass pass(es): $up uploaded, $skipped already present; the release holds exactly the $# given files"; exit 0
  fi
  [ "$pass" -lt "$tries" ] || die "still rate limited after $pass passes"
  echo "upload-assets: rate limited in pass $pass of $tries ($up uploaded, $skipped skipped); waiting ${wait}s"
  sleep "$wait"; wait=$((wait * 2)); pass=$((pass + 1))
done
