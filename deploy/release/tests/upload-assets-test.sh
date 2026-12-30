#!/bin/bash
# upload-assets.sh against a stub gh (pagefeather#2044). The stub keeps the "release" in a state file (name, size, digest) and
# answers the two gh api reads the script makes. Cases: every file uploaded once; the Nth upload refused once with the secondary
# limit (retry pass: that file and the rest, none twice); a 403 that LANDED (asset created, call failed) with the right size and
# digest is skipped, not uploaded twice; the same name with a wrong digest, or a wrong size, is red at once with no replace; a
# non-empty release on the first pass is refused; an always-refused upload is red after exactly the bound; another error is red
# at once; one list per pass; no --clobber. Then a mutation per property turns the test red.
# UPLOAD_SCRIPT=<file> runs the same checks on a copy (used by the mutations).
set -u
MU=0; [ "${1:-}" != --mutants ] || MU=1; nm=0   # #5050: the mutants run only with --mutants, which CI passes
cd "$(dirname "$0")/../../.." || exit 1
script=${UPLOAD_SCRIPT:-deploy/release/upload-assets.sh}
fail=0
ok() { if [ "$2" = 0 ]; then echo "PASS $1"; else echo "FAIL $1"; fail=1; fi; }
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
mkdir -p "$work/bin" "$work/files"
for i in 1 2 3 4 5; do head -c $((i * 10)) /dev/zero | tr '\0' "$i" > "$work/files/f$i"; done
for i in $(seq 6 105); do printf 'file %s\n' "$i" > "$work/files/f$i"; done
h() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
cat > "$work/bin/gh" <<'STUB'
#!/bin/bash
# stub gh. STATE=<dir>; MODE: ok | failnth:<n> | landed:<n> | landedbad:<n> | landedshort:<n> | evil:<n> | listfail | forbid | always | other
st=$STATE
hash256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
if [ "$1" = api ]; then
  case "$*" in
    *releases/tags/*) echo 4242; exit 0 ;;
    *releases/4242/assets*)
      echo list >> "$st/lists"
      [ "$MODE" = listfail ] && [ "$(wc -l < "$st/lists" | tr -d ' ')" -ge 1 ] && { echo "HTTP 502: Bad Gateway" >&2; exit 1; }
      # the real API returns one page of per_page (here 100) unless --paginate is given
      pp=$(sed -n 's/.*per_page=\([0-9]*\).*/\1/p' <<< "$*")
      case " $* " in *" --paginate "*) cat "$st/assets" 2>/dev/null ;; *) head -n "${pp:-30}" "$st/assets" 2>/dev/null ;; esac
      exit 0 ;;
  esac
  echo "stub: unexpected: $*" >> "$st/bad"; exit 9
fi
if [ "$1 $2" = "release upload" ]; then
  shift 2; tag=$1; f=$2; shift 2
  [ $# -eq 0 ] || { echo "stub: unexpected extra args $*" >> "$st/bad"; exit 9; }
  echo "$tag $(basename "$f")" >> "$st/calls"
  c=$(wc -l < "$st/calls" | tr -d ' ')
  size=$(wc -c < "$f" | tr -d ' '); name=$(basename "$f"); d="sha256:$(hash256 "$f")"
  lim() { echo "HTTP 403: You have exceeded a secondary rate limit" >&2; exit 1; }
  case "$MODE" in
    failnth:*) [ "$c" = "${MODE#*:}" ] && lim ;;
    landed:*) [ "$c" = "${MODE#*:}" ] && { printf '%s\t%s\t%s\n' "$name" "$size" "$d" >> "$st/assets"; lim; } ;;
    landedbad:*) [ "$c" = "${MODE#*:}" ] && { printf '%s\t%s\t%s\n' "$name" "$size" "sha256:bad" >> "$st/assets"; lim; } ;;
    landedshort:*) [ "$c" = "${MODE#*:}" ] && { printf '%s\t%s\t%s\n' "$name" 1 "$d" >> "$st/assets"; lim; } ;;
    evil:*) [ "$c" = "${MODE#*:}" ] && printf '%s\t%s\t%s\n' a.evil 1 "sha256:x" >> "$st/assets" ;;
    forbid) echo "HTTP 403: Resource not accessible by integration" >&2; exit 1 ;;
    always) lim ;;
    other) echo "HTTP 422: Validation Failed" >&2; exit 1 ;;
  esac
  printf '%s\t%s\t%s\n' "$name" "$size" "$d" >> "$st/assets"; exit 0
fi
echo "stub: unexpected: $*" >> "$st/bad"; exit 9
STUB
chmod +x "$work/bin/gh"

run() { # run <mode> [preseed] -> rc, st
  st=$(mktemp -d "$work/st.XXXX"); : > "$st/calls"; [ -z "${2:-}" ] || printf '%s\n' "$2" > "$st/assets"
  PATH="$work/bin:$PATH" STATE="$st" MODE="$1" GITHUB_REPOSITORY=o/r UPLOAD_BACKOFF_BASE=0 UPLOAD_PAUSE=0 UPLOAD_TRIES=${TRIES:-4} \
    bash "$script" v9.9.9 ${FILES:-"$work"/files/f1 "$work"/files/f2 "$work"/files/f3 "$work"/files/f4 "$work"/files/f5} > "$st/out" 2>&1
  rc=$?
}
calls() { wc -l < "$st/calls" | tr -d ' '; }
lists() { wc -l < "$st/lists" 2>/dev/null | tr -d ' '; }
once() { [ "$(sort "$st/assets" | uniq -d | wc -l | tr -d ' ')" = 0 ] && [ "$(wc -l < "$st/assets" | tr -d ' ')" = "${1:-5}" ]; }

run ok; [ $rc = 0 ] && once && [ "$(calls)" = 5 ] && [ "$(lists)" = 2 ] && [ ! -e "$st/bad" ]; ok "all five uploaded once, one call each, one list per pass and one final list" $?
run failnth:3; [ $rc = 0 ] && once && [ "$(calls)" = 6 ] && [ "$(grep -c ' f3$' "$st/calls")" = 2 ] && [ "$(grep -c ' f1$' "$st/calls")" = 1 ] && [ "$(lists)" = 3 ]; ok "the 3rd upload refused once: new pass, f1 and f2 skipped, f3 retried, every file once, one list per pass plus the final" $?
run landed:2; [ $rc = 0 ] && once && [ "$(calls)" = 5 ] && [ "$(grep -c ' f2$' "$st/calls")" = 1 ]; ok "a 403 that landed (same size and digest) is skipped on the next pass, not uploaded twice" $?
run landedbad:2; [ $rc = 1 ] && [ "$(calls)" = 2 ] && grep -q 'different size or digest' "$st/out"; ok "same name, wrong digest: red at once, no replace, no later file" $?
run landedshort:2; [ $rc = 1 ] && [ "$(calls)" = 2 ] && grep -q 'different size or digest' "$st/out"; ok "same name, wrong size: red at once" $?
run ok "$(printf 'f1\t10\tsha256:%s' "$(h "$work/files/f1")")"; [ $rc = 1 ] && [ "$(calls)" = 0 ] && grep -q 'already has assets' "$st/out"; ok "a release with assets on the first pass is refused, even a matching one (another run)" $?
TRIES=4 run always; [ $rc = 1 ] && [ "$(calls)" = 4 ] && [ "$(lists)" = 4 ] && grep -q 'after 4 passes' "$st/out"; ok "an always-refused upload is red after exactly the bound" $?
run other; [ $rc = 1 ] && [ "$(calls)" = 1 ] && grep -q 'not a rate limit' "$st/out"; ok "another error is red at once, no retry" $?
! grep -v '^\s*#' "$script" | grep -qE -e '--clobber'; ok "no --clobber" $?
[ "$(PATH="$work/bin:$PATH" GITHUB_REPOSITORY=o/r bash "$script" v9.9.9 2>&1 | grep -c 'no files')" = 1 ]; ok "no files is refused" $?

run evil:3; [ $rc = 1 ] && grep -q 'not exactly the given files' "$st/out" && grep -q 'a.evil' "$st/out"; ok "an extra asset (a.evil) added during the run: red at the final check" $?
run listfail; [ $rc = 1 ] && [ "$(calls)" = 0 ] && grep -q 'cannot list the assets' "$st/out"; ok "a failed list read is red, not an empty release" $?
run forbid; [ $rc = 1 ] && [ "$(calls)" = 1 ] && grep -q 'not a rate limit' "$st/out"; ok "a 403 that is not the secondary limit is red at once, no retry" $?
FILES=$(for i in $(seq 1 105); do printf '%s ' "$work/files/f$i"; done) run ok; [ $rc = 0 ] && once 105 && [ "$(calls)" = 105 ] && [ "$(lists)" = 2 ]; ok "105 assets (two pages): the final list reads both pages and matches" $?

# ---- mutations: only at the top level
if [ -z "${UPLOAD_SCRIPT:-}" ]; then
  mutate() { # name, old, new
    nm=$((nm+1)); [ "$MU" = 1 ] || return 0
    cp "$script" "$work/m.sh"
    python3 - "$work/m.sh" "$2" "$3" <<'PY'
import sys
p,o,n=sys.argv[1:]
s=open(p).read()
assert o in s, "mutation target not found: "+o
open(p,"w").write(s.replace(o,n,1))
PY
    if cmp -s "$script" "$work/m.sh"; then echo "FAIL mutation $1: the edit did not change the file"; fail=1; return; fi
    UPLOAD_SCRIPT="$work/m.sh" bash "$0" > "$work/out" 2>&1
    if [ $? -ne 0 ]; then echo "PASS mutation $1 turns the test red ($(grep -c '^FAIL' "$work/out") check(s))"; else echo "FAIL mutation $1 stayed green"; fail=1; fi
  }
  mutate no-retry "secondary rate limit|HTTP 429" "NEVERMATCHES"
  mutate no-bound '[ "$pass" -lt "$tries" ] ||' '[ "$pass" -lt 999 ] ||'
  mutate skip-on-name-only '[ "$have" = "$(printf' '[ -n "$have" ] || [ "$have" = "$(printf'
  mutate ignore-digest 'sha256:%s'"'"' "$size" "$(hash256 "$f")")"' 'x%s'"'"' "$size" "")"'
  mutate accept-other-run '[ "$pass" = 1 ] && [ -s "$list" ]' '[ "$pass" = 0 ] && [ -s "$list" ]'
  mutate clobber 'gh release upload "$tag" "$f"' 'gh release upload "$tag" "$f" --clobber'
  mutate retry-everything "if grep -qiE 'secondary rate limit|HTTP 429' \"\$err\"; then" 'if true; then'
  mutate batch-upload 'for f in "$@"; do
    name=' 'gh release upload "$tag" "$@"; for f in "$@"; do
    name='
  mutate no-final-check '[ "$want" = "$got" ] ||' 'true ||'
  mutate failed-read-as-empty 'die "cannot list the assets of $tag: $(head -c 200 "$err")"' 'true'
  mutate no-paginate 'gh api --paginate' 'gh api'
  mutate retry-every-403 'secondary rate limit|HTTP 429' 'secondary rate limit|HTTP 429|HTTP 403'
  mutate relist-per-file 'have=$(awk' 'list_assets; have=$(awk'
if [ "$MU" = 1 ]; then echo "mutants: ran $nm of $nm in the list"; else echo "mutants: left out $nm (run with --mutants)"; fi
fi
[ "$fail" = 0 ] && echo "upload-assets: all passed" || { echo "upload-assets: FAILED"; exit 1; }
