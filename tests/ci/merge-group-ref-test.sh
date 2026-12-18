#!/usr/bin/env bash
# #1070, rewritten for TM-MQ1219 (fleet-chezmoi#2897). The merge-queue ref parser moved to the
# org reusable (skyphusion-labs/.github#77), which has its own tests. This caller now has ONE
# job and carries no parser, so this test pins the SHAPE of the caller instead:
#   N1  one job, no job-level `if:`, no `needs:` (a refusal is a red gate, never a skipped one)
#   N2  no `with:` block, and the reusable pinned at a full 40 hex sha
#   M1  workflow permissions unchanged (contents, pull-requests, actions: read) and no secrets
#   and no queue-ref job and no HEAD_REF anywhere (the old caller printed the ref)
# It also checks that the workflows answer merge_group and that the retrigger-run caller uses
# the SAME pin. Pure grep and awk; runs under macOS bash 3.2.
#
# Exit 0 = all passed, 1 = a check failed, 2 = COULD NOT MEASURE.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
WF="$ROOT/.github/workflows/approval-at-head.yml"
RUN="$ROOT/.github/workflows/approval-at-head-retrigger-run.yml"
SIG="$ROOT/.github/workflows/approval-at-head-retrigger.yml"
for f in "$WF" "$RUN" "$SIG" "$ROOT/.github/workflows/ci.yml" "$ROOT/.github/workflows/codeql.yml"; do
    [ -r "$f" ] || { echo "merge-group-ref-test: COULD NOT MEASURE: cannot read $f" >&2; exit 2; }
done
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
# code <file>: the file with full-line comments removed.
code() { grep -vE '^[[:space:]]*#' "$1"; }

# Jobs: the keys at 2-space indent under the top-level `jobs:` key.
jobs_of() { code "$1" | awk '/^jobs:/{f=1; next} f && /^[^ ]/{f=0} f && /^  [A-Za-z0-9_-]+:/{sub(/:.*/,""); gsub(/ /,""); print}'; }
JOBS="$(jobs_of "$WF")"
check "approval-at-head.yml has exactly one job" "$(printf '%s\n' "$JOBS" | grep -c .)" "1"
check "that job is approval-at-head (the context name)" "$JOBS" "approval-at-head"
check "no queue-ref job" "$(code "$WF" | grep -c 'queue-ref')" "0"
check "no job-level if:" "$(code "$WF" | grep -cE '^[[:space:]]+if:')" "0"
check "no needs:" "$(code "$WF" | grep -cE '^[[:space:]]+needs:')" "0"
check "no with: block (N2)" "$(code "$WF" | grep -cE '^[[:space:]]+with:')" "0"
check "no HEAD_REF printed or read (SM-11)" "$(code "$WF" | grep -c 'HEAD_REF')" "0"
check "no secrets and no environment" "$(code "$WF" | grep -cE 'secrets\.|environment:|id-token')" "0"
check "no write permission" "$(code "$WF" | grep -cE ': write')" "0"
check "workflow permissions are the three read grants" "$(code "$WF" | awk '/^permissions:/{f=1; next} f && /^[^ ]/{f=0} f' | tr -d ' ' | grep . | sort | tr '\n' ' ')" "actions:read contents:read pull-requests:read "
check "answers pull_request" "$(grep -c '^  pull_request:' "$WF")" "1"
check "answers merge_group" "$(grep -c '^  merge_group:' "$WF")" "1"

pins=$(code "$WF" | grep 'approval-at-head-reusable.yml@' | sed 's/.*@//' | sort -u)
check "one pin" "$(printf '%s\n' "$pins" | grep -c .)" "1"
check "the pin is a full 40 hex sha" "$(printf '%s' "$pins" | grep -cE '^[0-9a-f]{40}$')" "1"
check "the retrigger-run caller uses that same pin" "$(code "$RUN" | grep -c "approval-at-head-retrigger-run-reusable.yml@$pins")" "1"
# fleet-chezmoi#2816: the review workflow is a signal only; it holds no write grant and calls no reusable.
check "the review signal calls no reusable" "$(grep -c 'uses: skyphusion-labs/' "$SIG")" "0"
check "the review signal has no permissions" "$(grep -c '^permissions: {}$' "$SIG")" "1"

check "ci.yml answers merge_group" "$(grep -c '^  merge_group:' "$ROOT/.github/workflows/ci.yml")" "1"
check "codeql.yml answers merge_group" "$(grep -c '^  merge_group:' "$ROOT/.github/workflows/codeql.yml")" "1"

if [ "$FAILS" -ne 0 ]; then
    echo "$FAILS failed"
    exit 1
fi
echo "all passed"
