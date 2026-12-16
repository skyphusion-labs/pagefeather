#!/usr/bin/env bash
# The ci-box step (#2633): decide, in shell, whether the tools/box suite runs, then run it or print why not.
#
# ci-box is a part of the required check `ci`. It always runs and always reports. This script is the only place
# that can skip the suite, so the CI gate (tests/ci/ci_split.py) needs no job `if:`, no `needs:` and no new job.
# ernst TM-CT1216-1 to -8 and -3 set the rules below.
#
# The suite is SKIPPED only on positive evidence, all of these at once:
#   - the event is pull_request or merge_group (every other event, or none, runs the suite in full, mutants included);
#   - both shas are 40 hex digits;
#   - `git diff --name-only --no-renames -z BASE...HEAD` exited 0 (--no-renames: the OLD path of a moved file is listed too);
#   - the diff lists at least one file;
#   - no listed file is under a path of tests/ci/cibox-paths.txt (a trailing slash means a directory; else an exact file).
# Anything else runs the suite: a failed git diff, a missing base commit, a missing or odd list, zero files.
# BASE...HEAD is the whole change of the PR (merge base to head), never the last push.
#
# Inputs, all from the step's env block (this file holds no workflow expression):
#   CIBOX_EVENT, CIBOX_PR_BASE, CIBOX_PR_HEAD, CIBOX_MG_BASE, CIBOX_MG_HEAD
# and one optional argument, the PART of the suite this CI job runs (#2691): a single digit, 1 to 3 in ci.yml, one job each (ci-box, ci-box2, ci-box3).
# The argument NEVER changes the decision: every part reads the same list and the same diff, so all parts run or all skip (TM-CT1216-1, -4, -8). It only
# says which share of the suite a run does, and box-test.py refuses a part its PART_PLAN does not know. No argument runs the whole suite. A caller's
# BOX_PART and NP_SHARD (the np1209 mutant share, set by the suite itself from its part) are dropped like the other BOX_ knobs; the one the suite sees is set here, from the argument, after the decision.
# There is no other knob. The test copies this script and the list into a scratch repo that holds a stub suite.
set -uo pipefail
part=${1-}
if [ "$#" -gt 1 ] || { [ -n "$part" ] && ! [[ $part =~ ^[1-9]$ ]]; }; then
  echo "cibox: REFUSED: the one optional argument is a single digit (the part number), got $# argument(s): '$*'"
  exit 2
fi
lc_was_set=${LC_ALL+set}; lc_was=${LC_ALL-}
export LC_ALL=C   # byte-wise matching: a non-ASCII path is compared as bytes, never as a locale string; put back before the suite runs

root=$(cd "$(dirname "$0")/../.." && pwd) || exit 1
cd "$root" || exit 1
list=tests/ci/cibox-paths.txt
event=${CIBOX_EVENT:-}
verdict=run
reason="decision not reached"
base=""
head=""
count="?"
entries=()
tmp=""
trap '[ -z "$tmp" ] || rm -f "$tmp" "$tmp.err"' EXIT

# Sets verdict and reason. It starts at run and changes to skip only at the very end, on positive evidence.
decide() {
  case "$event" in
    pull_request) base=${CIBOX_PR_BASE:-}; head=${CIBOX_PR_HEAD:-} ;;
    merge_group) base=${CIBOX_MG_BASE:-}; head=${CIBOX_MG_HEAD:-} ;;
    *) reason="event '${event:-none}' always runs the full suite"; return ;;
  esac
  if ! [[ $base =~ ^[0-9a-f]{40}$ && $head =~ ^[0-9a-f]{40}$ ]]; then
    reason="no usable base or head sha"; return
  fi
  if [ ! -s "$list" ]; then reason="path list $list is missing or empty"; return; fi
  local line
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in ''|'#'*) continue ;; esac
    if ! [[ $line =~ ^[A-Za-z0-9._/-]+$ ]] || [[ $line == /* || $line == *..* ]]; then
      reason="path list has an entry this script does not accept"; entries=(); return
    fi
    # a directory written without its trailing slash would match only a file of that exact name, so a change under it would skip: refuse the list
    if [[ $line != */ && -d $line ]]; then reason="path list entry $line is a directory written without a trailing slash"; entries=(); return; fi
    entries+=("$line")
  done < "$list"
  if [ "${#entries[@]}" -eq 0 ]; then reason="path list has no entry"; return; fi
  tmp=$(mktemp "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/cibox.XXXXXX") || { reason="no temp file"; return; }
  git diff --name-only --no-renames -z "$base...$head" > "$tmp" 2> "$tmp.err"
  local rc=$?
  if [ "$rc" -ne 0 ]; then
    reason="git diff exited $rc: $(head -c 300 "$tmp.err" | tr '\n' ' ')"; rm -f "$tmp.err"; return
  fi
  rm -f "$tmp.err"
  local path e hit="" n=0
  while IFS= read -r -d '' path; do
    n=$((n + 1))
    [ -z "$hit" ] || continue
    for e in "${entries[@]}"; do
      if [[ $e == */ ]]; then
        if [[ $path == "$e"* ]]; then hit="$path"; break; fi
      elif [[ $path == "$e" ]]; then hit="$path"; break
      fi
    done
  done < "$tmp"
  count=$n
  if [ "$n" -eq 0 ]; then reason="the diff lists no file"; return; fi
  if [ -n "$hit" ]; then reason="a box path changed: $(printf '%s' "$hit" | LC_ALL=C tr -c '[:print:]' '?')"; return; fi
  verdict=skip
  reason="no changed file is under a path of $list"
}

decide
[ -z "$tmp" ] || rm -f "$tmp" "$tmp.err"   # exec below skips the EXIT trap
tmp=""
line="cibox: part=${part:-all} event=${event:-none} base=${base:-none} head=${head:-none} files=$count verdict=$verdict ($reason)"
echo "$line"
if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  { echo "### ci-box path decision"; echo; echo "\`$line\`"; } >> "$GITHUB_STEP_SUMMARY" 2> /dev/null || true
fi
if [ "$verdict" = skip ]; then
  echo "cibox: SKIPPED. This is not a pass of the box suite; the nightly run and any PR that touches a box path run it in full."
  exit 0
fi
# The main and nightly run must not be narrowable: drop every knob that skips part of the suite, whatever set it (the workflow file, the runner).
unset BOX_NO_MUTANTS BOX_SUBSUITE BOX_PART NP_SHARD
if [ -n "$part" ]; then export BOX_PART="$part"; fi
if [ -n "$lc_was_set" ]; then export LC_ALL="$lc_was"; else unset LC_ALL; fi
exec python3 -I tools/box/tests/box-test.py
