#!/bin/bash
# Write the bundle pin of the npm package (pagefeather#2006, #2244; ernst TM-NP1209-1). The pin is { tag, sha256, sha256Wp, sha256Wasmer }: the
# digest of the release's a.SHA256SUMS (approach A) and, when --dir-wp is given, the digest of its SHA256SUMS (the b-dosql bundle).
# When --wasix is given, attest and pin the WASIX operator archive directly.
# deploy/provision/bundle-fetch.mjs reads the Worker pins. It is only as good as what the digests were taken from, so this script takes them
# from files that passed every check below, never from an unchecked download:
#
#   npm-pin.sh --dir <assets> [--dir-wp <assets-wp>] [--wasix <operator-archive>] --tag vX.Y.Z --out <bundle-pin.json> --attest <owner/repo> <tag-commit-sha>
#   npm-pin.sh --dir <assets> [--dir-wp <assets-wp>] [--wasix <operator-archive>] --tag vX.Y.Z --out <bundle-pin.json> --dry
#
# <assets> holds a.SHA256SUMS and every a.* asset of the release, and nothing else. <assets-wp> holds SHA256SUMS and every
# unprefixed asset of the release (the b-dosql bundle), and nothing else. Both sets go through the SAME checks, in order:
#   1. --attest: `gh attestation verify` on a.SHA256SUMS, and on SHA256SUMS when --dir-wp is given. Each attestation must come from
#      release-bundle.yml of this repository, run on refs/tags/<tag>, at the tag commit. A branch run of a workflow with that
#      name does not pass. Nothing is written or parsed before every one passes.
#   2. The sums file is at most 1 MiB and strict: `<64 lower hex><two spaces><name>` (a.<name> for the a set; a name that does not
#      start with a. for the wp set), no duplicate, at most 1000 lines.
#   3. The files in the folder are exactly the files the sums file names, plus the sums file itself, and each hashes to its line.
#   4. Only then is <out> written (by rename), with the sha256 of each sums file and the optional WASIX archive.
# Without --dir-wp the pin is { tag, sha256 } as before, and a later fetch of the b-dosql bundle is refused by name.
# --dry skips step 1 and says so: the dry job of npm-publish.yml checks the pin code path with a made-up digest and never
# publishes. Neither flag is exit 2, so a caller cannot skip the attestation by leaving an argument out.
# Exit 0 pinned, 1 a check failed, 2 bad arguments.
set -u

die() { echo "npm-pin: $*" >&2; exit 1; }
usage() { echo "npm-pin: usage: npm-pin.sh --dir <assets> [--dir-wp <assets-wp>] [--wasix <operator-archive>] --tag vX.Y.Z --out <file> (--attest <owner/repo> <sha> | --dry)" >&2; exit 2; }

dir=""; dirwp=""; wasix=""; tag=""; out=""; mode=""; repo=""; sha=""
while [ $# -gt 0 ]; do
  case "$1" in
    --dir) [ $# -ge 2 ] || usage; dir=$2; shift 2 ;;
    --dir-wp) [ $# -ge 2 ] || usage; dirwp=$2; shift 2 ;;
    --wasix) [ $# -ge 2 ] || usage; wasix=$2; shift 2 ;;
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
sumswp=""
if [ -n "$dirwp" ]; then
  [ -d "$dirwp" ] || die "$dirwp is not a folder"
  [ "$dirwp" != "$dir" ] || die "--dir and --dir-wp are the same folder"
  sumswp="$dirwp/SHA256SUMS"
  [ -f "$sumswp" ] && [ ! -L "$sumswp" ] || die "SHA256SUMS is missing from $dirwp"
fi

if [ -n "$wasix" ]; then
  [ -s "$wasix" ] && [ -f "$wasix" ] && [ ! -L "$wasix" ] && [ "$(basename "$wasix")" = wasix.operator.tar.gz ] \
    || die "expected a regular, non-empty wasix.operator.tar.gz"
fi

hash256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }

# 1. the attestations, before anything reads the content
if [ "$mode" = attest ]; then
  [[ "$repo" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || die "repository $repo is not owner/name"
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || die "commit $sha is not a 40 hex sha"
  for att in "$sums" ${sumswp:+"$sumswp"} ${wasix:+"$wasix"}; do
    gh attestation verify "$att" --repo "$repo" \
      --signer-workflow "$repo/.github/workflows/release-bundle.yml" \
      --source-ref "refs/tags/$tag" --source-digest "$sha" \
      --cert-oidc-issuer https://token.actions.githubusercontent.com --deny-self-hosted-runners >/dev/null \
      || die "$(basename "$att") has no valid attestation from release-bundle.yml on refs/tags/$tag at $sha; refusing to pin"
    echo "npm-pin: $(basename "$att") is attested by release-bundle.yml on refs/tags/$tag at $sha"
  done
else
  echo "npm-pin: DRY: the sums file(s) are NOT attested; this pin is for a dry run and must never be published"
fi

# check_set <folder> <name prefix: a. or empty>: steps 2 and 3 for one set. Prints the sums file's digest and the asset count
# ("<digest> <count>") on stdout; every refusal goes to stderr and returns 1.
check_set() {
  local d=$1 pre=$2 f s size lines bad named have t dd h
  s="$d/${pre}SHA256SUMS"
  # 2. strict shape
  size=$(wc -c < "$s" | tr -d ' ')
  { [ "$size" -gt 0 ] && [ "$size" -le 1048576 ]; } || { echo "npm-pin: ${pre}SHA256SUMS is $size bytes (1 to 1048576 allowed)" >&2; return 1; }
  lines=$(wc -l < "$s" | tr -d ' ')
  { [ "$lines" -ge 1 ] && [ "$lines" -le 1000 ]; } || { echo "npm-pin: ${pre}SHA256SUMS has $lines lines (1 to 1000 allowed)" >&2; return 1; }
  if [ -n "$pre" ]; then
    bad=$(grep -Evc '^[0-9a-f]{64}  a\.[A-Za-z0-9._-]{1,200}$' "$s")
  else
    # the b-dosql set: a plain name (no leading dot, so never . or ..), and never an a. name, so the two sets cannot be mixed
    bad=$(grep -Evc '^[0-9a-f]{64}  [A-Za-z0-9_-][A-Za-z0-9._-]{0,199}$' "$s")
    [ "$bad" != 0 ] || bad=$(grep -Ec '^[0-9a-f]{64}  a\.' "$s")
  fi
  [ "$bad" = 0 ] || { echo "npm-pin: ${pre}SHA256SUMS has $bad line(s) that are not '<sha256>  ${pre:-<not a.>}<name>'" >&2; return 1; }
  [ "$(wc -l < "$s" | tr -d ' ')" = "$(grep -c '' "$s")" ] || { echo "npm-pin: ${pre}SHA256SUMS does not end in a newline" >&2; return 1; }
  named=$(awk '{print $2}' "$s" | LC_ALL=C sort)
  # A name twice makes $named differ from the files in the folder, so step 3 refuses it.

  # 3. the files are exactly the named files, each at its digest
  have=$( (cd "$d" && ls -A) | grep -v "^${pre//./\\.}SHA256SUMS\$" | LC_ALL=C sort)
  if [ "$have" != "$named" ]; then
    t=$(mktemp -d "${TMPDIR:-/tmp}/npm-pin.XXXXXX") || return 1
    echo "$have" > "$t/have"; echo "$named" > "$t/named"
    dd=$(diff "$t/have" "$t/named" | head -5 | tr '\n' ' '); rm -rf "$t"
    echo "npm-pin: the files in the folder are not the files ${pre}SHA256SUMS names: $dd" >&2; return 1
  fi
  for f in $have; do [ -f "$d/$f" ] && [ ! -L "$d/$f" ] || { echo "npm-pin: $f is not a plain file" >&2; return 1; }; done
  (cd "$d" && while read -r h f; do
    [ "$(hash256 "$f")" = "$h" ] || { echo "npm-pin: $f does not match its ${pre}SHA256SUMS line" >&2; exit 1; }
  done < "${pre}SHA256SUMS") || return 1
  echo "$(hash256 "$s") $(echo "$named" | wc -l | tr -d ' ')"
}

res=$(check_set "$dir" "a.") || exit 1
digest=${res% *}; count=${res#* }
digestwp=""; countwp=0
if [ -n "$dirwp" ]; then
  reswp=$(check_set "$dirwp" "") || exit 1
  digestwp=${reswp% *}; countwp=${reswp#* }
fi

# 4. write the pin
tmp="$out.tmp.$$"
(
  set -e
  printf '{\n  "tag": "%s",\n  "sha256": "%s"' "$tag" "$digest"
  if [ -n "$dirwp" ]; then printf ',\n  "sha256Wp": "%s"' "$digestwp"; fi
  if [ -n "$wasix" ]; then
    digest_wasix=$(hash256 "$wasix")
    [[ "$digest_wasix" =~ ^[a-f0-9]{64}$ ]]
    printf ',\n  "sha256Wasmer": "%s"' "$digest_wasix"
  fi
  printf '\n}\n'
) > "$tmp"
[ $? -eq 0 ] && mv "$tmp" "$out" || die "could not write $out"
echo "npm-pin: wrote $out ($tag, $count approach A assets and ${countwp:-0} b-dosql assets checked)"
