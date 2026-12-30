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
copy=""
# Runs on every exit. It removes the temp files and the copy of the tree (registered as soon as the copy is created, so a failed copy or cd leaves nothing
# behind), keeps the exit status of whatever ended the script (a suite failure stays a failure), and turns a passing run into a failure if the copy cannot be removed.
cleanup() {
  local crc=$?
  [ -z "$tmp" ] || rm -f "$tmp" "$tmp.err"
  if [ -n "$copy" ] && [ -e "$copy" ]; then
    cd "$root" 2> /dev/null || cd /
    if ! rm -rf "$copy" || [ -e "$copy" ]; then
      echo "cibox: FAILED: could not remove the copy $copy"
      [ "$crc" -ne 0 ] || crc=1
    fi
  fi
  exit "$crc"
}
trap cleanup EXIT

# Reads the list into entries. Sets reason and returns 1 on a list this script does not accept (entries is then empty).
load_list() {
  entries=()
  if [ ! -s "$list" ]; then reason="path list $list is missing or empty"; return 1; fi
  local line
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in ''|'#'*) continue ;; esac
    if ! [[ $line =~ ^[A-Za-z0-9._/-]+$ ]] || [[ $line == /* || $line == *..* ]]; then
      reason="path list has an entry this script does not accept"; entries=(); return 1
    fi
    # a spelling the filesystem resolves but the string match below never hits (./x, a//b, a/./b, a/.) would copy the file and still skip a PR that changes only it
    if [[ $line == . || $line == ./* || $line == *//* || $line == */./* || $line == */. ]]; then reason="path list refuses non-canonical entries"; entries=(); return 1; fi
    # a trailing-slash entry that exists and is not a directory matches no changed file
    if [[ $line == */ && -e ${line%/} && ! -d ${line%/} ]]; then reason="path list entry $line has a trailing slash but is not a directory"; entries=(); return 1; fi
    # a directory written without its trailing slash would match only a file of that exact name, so a change under it would skip: refuse the list
    if [[ $line != */ && -d $line ]]; then reason="path list entry $line is a directory written without a trailing slash"; entries=(); return 1; fi
    entries+=("$line")
  done < "$list"
  if [ "${#entries[@]}" -eq 0 ]; then reason="path list has no entry"; return 1; fi
  return 0
}

# Reads a NUL-separated path list. Sets mcount (files) and mhit (the first path that is under a listed path, or is a .gitattributes file at any level:
# an attributes rule (eol, filter) can change the bytes of a listed file that the diff does not name).
match_files() {
  local path e r
  mhit=""; mcount=0
  exec 3< "$1" || return 1
  while :; do
    path=""
    IFS= read -r -d '' path <&3
    r=$?
    [ "$r" -eq 0 ] || break
    mcount=$((mcount + 1))
    [ -z "$mhit" ] || continue
    if [[ $path == .gitattributes || $path == */.gitattributes ]]; then mhit="$path"; continue; fi
    for e in "${entries[@]}"; do
      if [[ $e == */ ]]; then
        if [[ $path == "$e"* ]]; then mhit="$path"; break; fi
      elif [[ $path == "$e" ]]; then mhit="$path"; break
      fi
    done
  done
  exec 3<&-
  # git -z ends every path with a NUL: the read ends at end of file (status 1) with nothing left over. Anything else is a failed or cut-off read.
  if [ "$r" -ne 1 ] || [ -n "$path" ]; then return 1; fi
  return 0
}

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
  load_list || return
  tmp=$(mktemp "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/cibox.XXXXXX") || { reason="no temp file"; return; }
  git diff --name-only --no-renames -z "$base...$head" > "$tmp" 2> "$tmp.err"
  local rc=$?
  if [ "$rc" -ne 0 ]; then
    reason="git diff exited $rc: $(head -c 300 "$tmp.err" | tr '\n' ' ')"; rm -f "$tmp.err"; return
  fi
  rm -f "$tmp.err"
  local hit=""
  if ! match_files "$tmp"; then count=$mcount; reason="the list of changed files could not be read completely"; return; fi
  hit=$mhit; count=$mcount
  if [ "$count" -eq 0 ]; then reason="the diff lists no file"; return; fi
  if [ -n "$hit" ]; then reason="a box path changed: $(printf '%s' "$hit" | LC_ALL=C tr -c '[:print:]' '?')"; return; fi
  # The suite runs on the MERGE checkout, not on the PR head: a file the base moved into a listed path, edited by the PR at its old path,
  # changes the listed file in the merge while the PR diff names only the old path. So the merge checkout is compared with its base parent too.
  if [ "$event" = pull_request ]; then
    local parents
    parents=$(git rev-list --parents -n 1 HEAD 2> /dev/null) || { reason="HEAD is not readable as a commit"; return; }
    set -- $parents
    if [ "$#" -ne 3 ]; then reason="HEAD is not a two-parent merge checkout"; return; fi
    git diff --name-only --no-renames -z "HEAD^1" HEAD > "$tmp" 2> "$tmp.err"
    rc=$?
    if [ "$rc" -ne 0 ]; then reason="git diff of the merge checkout exited $rc: $(head -c 300 "$tmp.err" | tr '\n' ' ')"; rm -f "$tmp.err"; return; fi
    rm -f "$tmp.err"
    if ! match_files "$tmp"; then reason="the list of changed files of the merge checkout could not be read completely"; return; fi
    if [ -n "$mhit" ]; then reason="a box path changed in the merge checkout: $(printf '%s' "$mhit" | LC_ALL=C tr -c '[:print:]' '?')"; return; fi
  fi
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
# The suite runs from a COPY of the tree that holds only the paths of the list (#2692), on every event. A read outside the list then finds
# nothing and fails the suite, so the list cannot rot: a path the suite needs but the list lacks is a red check, not a silent skip later.
# An unusable list (missing, empty, CRLF, an odd entry) FAILS the step: it never falls back to the whole tree with no self-check. A listed path that is not in the tree is skipped here;
# tests/ci/cibox_run_test.py checks every entry of the real list against the real tree.
if [ "${#entries[@]}" -eq 0 ]; then
  if ! load_list; then
    msg="cibox: FAILED: the path list is not usable ($reason), so the self-check (the suite from a copy of the listed paths) cannot run"
    echo "$msg"
    if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then { echo; echo "\`$msg\`"; } >> "$GITHUB_STEP_SUMMARY" 2> /dev/null || true; fi
    exit 1
  fi
fi
if [ "${#entries[@]}" -gt 0 ]; then
  copy=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/cibox-copy.XXXXXX") || { copy=""; echo "cibox: FAILED: no temp dir for the copy"; exit 1; }
  for e in "${entries[@]}"; do
    src=${e%/}
    # a listed path that is not in the tree is a failure (the list names something the suite would then lack), and so is a symlink anywhere on the path
    if [ ! -e "./$src" ] && [ ! -L "./$src" ]; then echo "cibox: FAILED: the list names $e, which is not in the tree"; exit 1; fi
    walk=""
    IFS=/ read -r -a parts <<< "$src"
    for comp in "${parts[@]}"; do
      walk="${walk:+$walk/}$comp"
      if [ -L "./$walk" ]; then echo "cibox: FAILED: the list entry $e has a symlink component: $walk"; exit 1; fi
    done
    mkdir -p "$copy/$(dirname -- "$src")" && cp -RP -- "./$src" "$copy/$(dirname -- "$src")/" || { echo "cibox: FAILED: could not copy $e"; exit 1; }
  done
  # the copy holds no symlink at all: one could point out of it (an absolute target, or a relative one that climbs out)
  if ! links=$(find "$copy" -type l -print); then echo "cibox: FAILED: the scan of the copy for symlinks failed"; exit 1; fi
  if [ -n "$links" ]; then echo "cibox: FAILED: the copy holds a symlink: ${links#"$copy"/}"; exit 1; fi
  echo "cibox: running the suite from a copy that holds only the ${#entries[@]} paths of $list: $copy"
  cd "$copy" || exit 1
  # any exported variable that points into the real checkout (GITHUB_WORKSPACE, a path of the runner) is moved onto the copy, or the suite could read the real tree through it
  for k in $(compgen -e); do
    case "$k" in PWD|OLDPWD|_|BASH_*) continue ;; esac
    v=${!k}
    case "$v" in "$root"|"$root"/*) export "$k=$copy${v#"$root"}" ;; esac
  done
  unset OLDPWD
fi
python3 -I tools/box/tests/box-test.py --mutants
exit $?   # no exec here: the EXIT trap removes the copy and keeps this status
