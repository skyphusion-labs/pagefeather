#!/usr/bin/env bash
# #2643. The `changes` job of opcache-build.yml decides, from `git diff --name-only`, whether the required build runs. Without
# --no-renames, git lists only the NEW path of a renamed file, so a file moved OUT of a covered path (runtime/) looked like no
# change. This test cuts the REAL run block of the "Did a path that this build covers change?" step out of the workflow and
# runs it in a scratch git repo, so the shipped code is tested, not a copy. WF=<file> points it at another copy of the workflow
# (to show the red on the unfixed one).
# Exit 0 = all passed, 1 = a check failed, 2 = COULD NOT MEASURE (the block was not found).
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
WF="${WF:-$ROOT/.github/workflows/opcache-build.yml}"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
FAILS=0
check() {
    if [ "$2" = "$3" ]; then
        echo "ok $1"
    else
        echo "FAIL $1"
        echo "  actual:   $2"
        echo "  expected: $3"
        FAILS=$((FAILS + 1))
    fi
}

# The run block of the step, with the workflow's 10-space indent removed.
awk '
  /^      - name: Did a path that this build covers change\?/ { f = 1; next }
  f && /^        run: \|/ { r = 1; next }
  f && r && /^          / { sub(/^          /, ""); print; next }
  f && r && /^[ ]*$/ { print ""; next }
  f && r { exit }
' "$WF" >"$T/block.sh"
if ! grep -q 'git diff --name-only' "$T/block.sh"; then
    echo "opcache-paths-rename-test: COULD NOT MEASURE: the paths step run block was not found in $WF" >&2
    exit 2
fi

# decide <repo dir> <base> <head>: runs the block in the repo as a pull_request and prints run=...
decide() {
    : >"$T/out"
    (cd "$1" && EVENT=pull_request PR_BASE="$2" PR_HEAD="$3" MG_BASE= MG_HEAD= GITHUB_OUTPUT="$T/out" bash "$T/block.sh" >"$T/log" 2>&1) || {
        echo "block failed:"; cat "$T/log"; return 1
    }
    cat "$T/out"
}

mkrepo() {
    rm -rf "$T/r"
    mkdir -p "$T/r/runtime" "$T/r/attic" "$T/r/docs"
    git -C "$T/r" init -q
    git -C "$T/r" config user.email t@example.org
    git -C "$T/r" config user.name t
    git -C "$T/r" config core.hooksPath /dev/null
    printf 'one\ntwo\nthree\nfour\nfive\nsix\n' >"$T/r/runtime/x.js"
    printf 'one\ntwo\nthree\nfour\nfive\nsix\n' >"$T/r/docs/y.md"
    git -C "$T/r" add -A && git -C "$T/r" commit -q -m base
    BASE="$(git -C "$T/r" rev-parse HEAD)"
}

# 1. a file moved OUT of runtime/ (identical content, so git sees a rename): the build must run
mkrepo
git -C "$T/r" mv runtime/x.js attic/x.js && git -C "$T/r" commit -q -m move
check "a rename out of runtime/ makes the decision run" "$(decide "$T/r" "$BASE" "$(git -C "$T/r" rev-parse HEAD)")" "run=true"

# 2. control: a rename that touches no covered path on either side does not run it
mkrepo
git -C "$T/r" mv docs/y.md attic/y.md && git -C "$T/r" commit -q -m move
check "a rename wholly outside the covered paths does not run" "$(decide "$T/r" "$BASE" "$(git -C "$T/r" rev-parse HEAD)")" "run=false"

# 3. control: a plain edit of a covered file still runs it
mkrepo
echo seven >>"$T/r/runtime/x.js" && git -C "$T/r" commit -q -am edit
check "an edit of a covered file runs" "$(decide "$T/r" "$BASE" "$(git -C "$T/r" rev-parse HEAD)")" "run=true"

echo "opcache-paths-rename-test: $FAILS failure(s)"
[ "$FAILS" = 0 ]
