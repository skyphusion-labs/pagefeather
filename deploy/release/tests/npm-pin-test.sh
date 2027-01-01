#!/bin/bash
# npm-pin.sh refuses what it must (pagefeather#2006; ernst TM-NP1209-1), and each refusal has a mutation that turns this test red.
# `gh` is a stub on PATH: it stands for an attestation that exists only for the (workflow, ref) in STUB_ATT_WF / STUB_ATT_REF, so
# the decision path is exercised; the shipped path (a real attestation) is proven by the first real release, not here.
# NPM_PIN=<script> runs the same cases against another copy of the script (the mutations below).
set -u
# Bash 3.2 (macOS) keeps the quotes of a quoted replacement in ${s//old/new}, so the replacement is not quoted, and the
# bash 5.2 meaning of & in it is switched off: each mutant is then the same text in both (#5238).
shopt -u patsub_replacement 2>/dev/null || :
MU=0; [ "${1:-}" != --mutants ] || MU=1; nm=0   # #5050: the mutants run only with --mutants, which CI passes
cd "$(dirname "$0")/../../.." || exit 1
pin=${NPM_PIN:-deploy/release/npm-pin.sh}
work=$(mktemp -d "${TMPDIR:-/tmp}/npm-pin-test.XXXXXX") || exit 1
trap 'rm -rf "$work"' EXIT
fail=0
expect() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1 (wanted exit $2, got $3)"; fail=1; fi; }

mkdir "$work/bin"
cat > "$work/bin/gh" <<'STUB'
#!/bin/bash
# gh attestation verify <file> --repo R --signer-workflow W --source-ref REF --source-digest SHA ...
echo "$*" >> "$STUB_LOG"
[ "$1 $2" = "attestation verify" ] || exit 9
file=$3; wf=""; ref=""; dg=""
while [ $# -gt 0 ]; do case "$1" in --signer-workflow) wf=$2; shift 2 ;; --source-ref) ref=$2; shift 2 ;; --source-digest) dg=$2; shift 2 ;; *) shift ;; esac; done
# STUB_ATT_FILES, when set, names the only files (by basename) that have an attestation
if [ -n "${STUB_ATT_FILES:-}" ]; then case " $STUB_ATT_FILES " in *" $(basename "$file") "*) ;; *) echo "no attestation for $(basename "$file")" >&2; exit 1 ;; esac; fi
[ "$wf" = "$STUB_ATT_WF" ] && [ "$ref" = "$STUB_ATT_REF" ] && [ "$dg" = "$STUB_ATT_SHA" ] || { echo "no matching attestation" >&2; exit 1; }
STUB
chmod +x "$work/bin/gh"
export PATH="$work/bin:$PATH" STUB_LOG="$work/gh.log"
REPO=skyphusion-labs/pagefeather TAG=v9.9.9 SHA=$(printf 'ab%.0s' $(seq 1 20))
export STUB_ATT_WF="$REPO/.github/workflows/release-bundle.yml" STUB_ATT_REF="refs/tags/$TAG" STUB_ATT_SHA=$SHA

h() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
fresh() { # a clean assets folder in $work/assets and a placeholder pin in $work/pin.json
  rm -rf "$work/assets" "$work/pin.json"; mkdir "$work/assets"
  echo '{"tag":"PLACEHOLDER","sha256":"PLACEHOLDER"}' > "$work/pin.json"
  echo one > "$work/assets/a.manifest.json"; echo two > "$work/assets/a.mod.js"; echo three > "$work/assets/a.NOTICE"
  (cd "$work/assets" && for f in a.NOTICE a.manifest.json a.mod.js; do echo "$(h "$f")  $f"; done > a.SHA256SUMS)
}
untouched() { grep -q PLACEHOLDER "$work/pin.json"; }
run() { bash "$pin" --dir "$work/assets" --tag "$TAG" --out "$work/pin.json" "$@" > "$work/out" 2>&1; }

fresh; run --attest "$REPO" "$SHA"; expect "a good attested set pins" 0 $?
want=$(h "$work/assets/a.SHA256SUMS")
grep -q "\"sha256\": \"$want\"" "$work/pin.json" && grep -q "\"tag\": \"$TAG\"" "$work/pin.json"; expect "the pin holds the tag and the sha256 of a.SHA256SUMS" 0 $?
# The pin this script writes is the pin deploy/provision/bundle-fetch.mjs (#2018) reads: the real loadPin accepts it for this version,
# refuses it for another, and refuses the placeholder that is in the repository.
loadpin() { node --input-type=module -e 'const { loadPin } = await import(process.argv[1]); try { const p = await loadPin(process.argv[2], process.argv[3]); console.log(JSON.stringify(p)); } catch (e) { console.log("REFUSED " + e.message); process.exit(3); }' "$PWD/deploy/provision/bundle-fetch.mjs" "$1" "$2"; }
loadpin "$work/pin.json" "${TAG#v}" | grep -q "\"tag\":\"$TAG\",\"sha256\":\"$want\""; expect "bundle-fetch loadPin accepts the written pin for its version" 0 $?
loadpin "$work/pin.json" "9.9.8" > "$work/lp" 2>&1; expect "bundle-fetch loadPin refuses the written pin for another version" 3 $?
loadpin deploy/provision/bundle-pin.json "${TAG#v}" > "$work/lp" 2>&1; expect "bundle-fetch loadPin refuses the placeholder pin of the repository" 3 $?
grep -q -- "--deny-self-hosted-runners" "$STUB_LOG"; expect "the verify denies self-hosted runners" 0 $?
grep -q -- "--signer-workflow $STUB_ATT_WF" "$STUB_LOG" && grep -q -- "--source-ref refs/tags/$TAG" "$STUB_LOG" && grep -q -- "--source-digest $SHA" "$STUB_LOG"; expect "the verify names the signer workflow, the tag ref and the tag commit" 0 $?

fresh; STUB_ATT_REF=refs/heads/main run --attest "$REPO" "$SHA"; expect "an attestation from a BRANCH run does not pass" 1 $?
untouched; expect "a refused branch-run attestation writes no pin" 0 $?
fresh; STUB_ATT_WF="$REPO/.github/workflows/other.yml" run --attest "$REPO" "$SHA"; expect "an attestation from another workflow does not pass" 1 $?
untouched; expect "a refused attestation from another workflow writes no pin" 0 $?
fresh; STUB_ATT_SHA=$(printf 'cd%.0s' $(seq 1 20)) run --attest "$REPO" "$SHA"; expect "an attestation at another commit does not pass" 1 $?
fresh; : > "$STUB_LOG"; PATH=/usr/bin:/bin run --attest "$REPO" "$SHA"; expect "no gh at all is a refusal, never a pass" 1 $?
untouched; expect "no gh writes no pin" 0 $?

fresh; run; expect "neither --attest nor --dry is a usage error" 2 $?
fresh; run --dry --attest "$REPO" "$SHA"; expect "both --dry and --attest is a usage error" 2 $?
fresh; run --dry; expect "--dry pins without gh" 0 $?
grep -q 'NOT attested' "$work/out"; expect "--dry says the pin is not attested" 0 $?

fresh; echo tampered > "$work/assets/a.mod.js"; run --dry; expect "a changed asset is refused" 1 $?
untouched; expect "a changed asset writes no pin" 0 $?
fresh; echo extra > "$work/assets/a.extra"; run --dry; expect "an asset a.SHA256SUMS does not name is refused" 1 $?
fresh; rm "$work/assets/a.mod.js"; run --dry; expect "an asset a.SHA256SUMS names but the folder lacks is refused" 1 $?
fresh; echo x > "$work/assets/notprefixed"; run --dry; expect "a file without the a. prefix is refused" 1 $?
fresh; head -n 1 "$work/assets/a.SHA256SUMS" >> "$work/assets/a.SHA256SUMS"; run --dry; expect "a duplicate line is refused" 1 $?
fresh; sed 's/^\(.\{64\}\)  /\1 /' "$work/assets/a.SHA256SUMS" > "$work/s" && cp "$work/s" "$work/assets/a.SHA256SUMS"; run --dry; expect "one space between hash and name is refused" 1 $?
fresh; printf '%s  ../a.mod.js\n' "$(printf 'a%.0s' $(seq 1 64))" > "$work/assets/a.SHA256SUMS"; run --dry; expect "a path in a name is refused" 1 $?
fresh; : > "$work/assets/a.SHA256SUMS"; run --dry; expect "an empty a.SHA256SUMS is refused" 1 $?
fresh; run --dry --tag v1.2; expect "a malformed tag is refused" 1 $?
fresh; rm "$work/assets/a.SHA256SUMS"; run --dry; expect "a missing a.SHA256SUMS is refused" 1 $?

# ---- the b-dosql set (--dir-wp, pagefeather#2244): the same checks on SHA256SUMS and the unprefixed assets ----
freshwp() { # fresh, plus a b-dosql set in $work/assets-wp
  fresh; rm -rf "$work/assets-wp"; mkdir "$work/assets-wp"
  echo uno > "$work/assets-wp/manifest.json"; echo dos > "$work/assets-wp/index.js"; echo tres > "$work/assets-wp/NOTICE"
  (cd "$work/assets-wp" && for f in NOTICE index.js manifest.json; do echo "$(h "$f")  $f"; done > SHA256SUMS)
}
runwp() { bash "$pin" --dir "$work/assets" --dir-wp "$work/assets-wp" --tag "$TAG" --out "$work/pin.json" "$@" > "$work/out" 2>&1; }
freshwp; : > "$STUB_LOG"; runwp --attest "$REPO" "$SHA"; expect "a good attested pair of sets pins" 0 $?
wantwp=$(h "$work/assets-wp/SHA256SUMS")
grep -q "\"sha256\": \"$want\"" "$work/pin.json" && grep -q "\"sha256Wp\": \"$wantwp\"" "$work/pin.json"; expect "the pin holds both digests, one per kind" 0 $?
[ "$(grep -c '^attestation verify' "$STUB_LOG")" = 2 ] && grep -q "SHA256SUMS" "$STUB_LOG"; expect "both sums files are attestation-verified" 0 $?
loadpin2() { node --input-type=module -e 'const { loadPin } = await import(process.argv[1]); try { const p = await loadPin(process.argv[2], process.argv[3], process.argv[4]); console.log(JSON.stringify(p)); } catch (e) { console.log("REFUSED " + e.message); process.exit(3); }' "$PWD/deploy/provision/bundle-fetch.mjs" "$1" "$2" "$3"; }
loadpin2 "$work/pin.json" "${TAG#v}" wp | grep -q "\"sha256\":\"$wantwp\""; expect "bundle-fetch loadPin kind wp reads the b-dosql digest the script wrote" 0 $?
loadpin2 "$work/pin.json" "${TAG#v}" a | grep -q "\"sha256\":\"$want\""; expect "bundle-fetch loadPin kind a still reads the a digest" 0 $?
fresh; run --dry; loadpin2 "$work/pin.json" "${TAG#v}" wp > "$work/lp" 2>&1; expect "a pin made without --dir-wp is refused for kind wp by bundle-fetch" 3 $?
grep -q 'sha256Wp' "$work/lp"; expect "and the refusal names the b-dosql digest" 0 $?
! grep -q sha256Wp "$work/pin.json"; expect "no --dir-wp writes no b-dosql digest (the a-only pin is unchanged)" 0 $?

freshwp; STUB_ATT_FILES="a.SHA256SUMS" runwp --attest "$REPO" "$SHA"; expect "SHA256SUMS with no attestation is refused (only a.SHA256SUMS attested)" 1 $?
untouched; expect "a refused b-dosql attestation writes no pin" 0 $?
freshwp; STUB_ATT_FILES="SHA256SUMS" runwp --attest "$REPO" "$SHA"; expect "a.SHA256SUMS with no attestation is refused when --dir-wp is given" 1 $?
untouched; expect "a refused a attestation writes no pin" 0 $?
freshwp; runwp --dry; expect "--dry pins the pair without gh" 0 $?
freshwp; echo tampered > "$work/assets-wp/index.js"; runwp --dry; expect "a changed b-dosql asset is refused" 1 $?
untouched; expect "a changed b-dosql asset writes no pin" 0 $?
freshwp; echo extra > "$work/assets-wp/extra.js"; runwp --dry; expect "a b-dosql file SHA256SUMS does not name is refused" 1 $?
freshwp; echo x > "$work/assets-wp/a.stray"; runwp --dry; expect "an a. file in the b-dosql folder is refused" 1 $?
freshwp; echo x > "$work/assets-wp/a.stray"; echo "$(h "$work/assets-wp/a.stray")  a.stray" >> "$work/assets-wp/SHA256SUMS"; runwp --dry; expect "an a. name in the b-dosql sums is refused even when the file is there" 1 $?
untouched; expect "an a. name in the b-dosql sums writes no pin" 0 $?
freshwp; rm "$work/assets-wp/index.js"; runwp --dry; expect "a b-dosql asset the sums names but the folder lacks is refused" 1 $?
freshwp; head -n 1 "$work/assets-wp/SHA256SUMS" >> "$work/assets-wp/SHA256SUMS"; runwp --dry; expect "a duplicate b-dosql line is refused" 1 $?
freshwp; printf '%s  ../index.js\n' "$(printf 'a%.0s' $(seq 1 64))" > "$work/assets-wp/SHA256SUMS"; runwp --dry; expect "a path in a b-dosql name is refused" 1 $?
freshwp; echo x > "$work/assets-wp/.hidden"; echo "$(h "$work/assets-wp/.hidden")  .hidden" >> "$work/assets-wp/SHA256SUMS"; runwp --dry; expect "a leading-dot name in the b-dosql sums is refused even when the file is there (#2250)" 1 $?
freshwp; : > "$work/assets-wp/SHA256SUMS"; runwp --dry; expect "an empty SHA256SUMS is refused" 1 $?
freshwp; rm "$work/assets-wp/SHA256SUMS"; runwp --dry; expect "a missing SHA256SUMS is refused" 1 $?
freshwp; bash "$pin" --dir "$work/assets" --dir-wp "$work/assets" --tag "$TAG" --out "$work/pin.json" --dry > "$work/out" 2>&1; expect "the same folder for both sets is refused" 1 $?
freshwp; bash "$pin" --dir "$work/assets" --dir-wp "$work/nodir" --tag "$TAG" --out "$work/pin.json" --dry > "$work/out" 2>&1; expect "a --dir-wp that is not a folder is refused" 1 $?
freshwp; echo tampered > "$work/assets/a.mod.js"; runwp --dry; expect "a changed a asset is still refused when --dir-wp is given" 1 $?

# The Wasmer archive is attested directly. It never enters either Worker sums set.
printf 'fixture Wasmer operator\n' > "$work/wasix.operator.tar.gz"
wasix="$work/wasix.operator.tar.gz"
freshwp; runwp --wasix "$wasix" --attest "$REPO" "$SHA"; expect "an attested WASIX operator pins" 0 $?
grep -Fq "$(printf '"sha256Wasmer": "%s"' "$(h "$wasix")")" "$work/pin.json"; expect "the WASIX pin is the archive digest" 0 $?
freshwp; STUB_ATT_FILES="a.SHA256SUMS SHA256SUMS" runwp --wasix "$wasix" --attest "$REPO" "$SHA"; expect "a WASIX operator with no attestation is refused" 1 $?
untouched; expect "a refused WASIX attestation writes no pin" 0 $?

# Mutations: each removes one check from a copy of the script. Run only at the top level (NPM_PIN unset). Every mutant must turn
# this test red, and the edit must have changed the copy (an edit that did not load proves nothing).
if [ -z "${NPM_PIN:-}" ]; then
  mutate() { # name, old, new
    nm=$((nm+1)); [ "$MU" = 1 ] || return 0
    local m="$work/mutant-$1.sh" s; s=$(cat "$pin")
    printf '%s\n' "${s//"$2"/$3}" > "$m"
    if cmp -s "$pin" "$m"; then echo "FAIL mutation $1: the edit did not change the script"; fail=1; return; fi
    NPM_PIN="$m" bash "$0" > "$work/mut.out" 2>&1
    if [ $? -ne 0 ]; then echo "PASS mutation $1 turns the test red ($(grep -c '^FAIL' "$work/mut.out") case(s))"; else echo "FAIL mutation $1 stayed green"; fail=1; fi
  }
  mutate no-attest 'gh attestation verify ' 'true '
  mutate no-deny-self-hosted ' --deny-self-hosted-runners' ''
  mutate no-digest-check '[ "$(hash256 "$f")" = "$h" ]' 'true'
  mutate no-name-set '[ "$have" != "$named" ]' '[ 0 = 1 ]'
  mutate no-shape '[ "$bad" = 0 ]' 'true'
  mutate no-wp-attest '${sumswp:+"$sumswp"} ${wasix:+"$wasix"}; do' '${wasix:+"$wasix"}; do'
  mutate no-wasix-attest '${wasix:+"$wasix"}; do' '; do'
  mutate no-wp-check-set 'reswp=$(check_set "$dirwp" "") || exit 1' 'reswp="$(hash256 "$sumswp") 0"'
  mutate no-wp-a-guard "[ \"\$bad\" != 0 ] || bad=\$(grep -Ec '^[0-9a-f]{64}  a\\.' \"\$s\")" ':'
  mutate no-wp-digest '"sha256Wp": "%s"' '"sha256Wp": "0"'
  mutate no-mode-guard '[ -n "$dir" ] && [ -n "$tag" ] && [ -n "$out" ] && [ -n "$mode" ] || usage' 'true'
if [ "$MU" = 1 ]; then echo "mutants: ran $nm of $nm in the list"; else echo "mutants: left out $nm (run with --mutants)"; fi
fi
exit "$fail"
