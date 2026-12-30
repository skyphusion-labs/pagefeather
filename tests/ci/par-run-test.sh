#!/bin/bash
# #2634: tests/ci/par_run.py, the runner of the WfP reference tests. Each case plants a list and reads what the runner
# said and how it exited: all pass is green; one failure is red and named; two failures are both named; a script
# that hangs is cut by the timeout, named, and its children die; a failed script's log is printed in full; the
# serial tail runs after the parallel part; each script has its own TMPDIR; an empty list and a missing script are red.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
RUN="$HERE/par_run.py"
T=$(mktemp -d "${TMPDIR:-/tmp}/par-run-test.XXXXXX"); trap 'rm -rf "$T"' EXIT
fails=0
ok() { if [ "$2" = 1 ]; then echo "  ok   $1"; else echo "  FAIL $1"; fails=$((fails + 1)); fi; }
has() { grep -qF -- "$2" "$1" && echo 1 || echo 0; }
lacks() { grep -qF -- "$2" "$1" && echo 0 || echo 1; }
run() { # run <name> <args...> : the list is in $T/list; sets RC, output in $T/<name>.out
  local n=$1; shift
  python3 -I "$RUN" --logs "$T/$n.logs" "$@" < "$T/list" > "$T/$n.out" 2>&1; RC=$?
}

# 1. all pass
printf '%s\n' "true" "bash -c 'exit 0'" "# a comment" "" "bash -c 'echo hi'" > "$T/list"; run allpass -j 3
ok "all pass: exit 0 (rc $RC)" "$([ "$RC" = 0 ] && echo 1 || echo 0)"
ok "all pass: 3 of 3 ran, 0 failed" "$(has "$T/allpass.out" '3 of 3 ran, 3 passed, 0 failed')"

# 1b. #5050: the log of a passing script is not printed, so its `mutants:` line is printed by the runner.
printf '%s\n' "bash -c 'echo \"mutants: ran 2 of 2 in the list\"; echo OTHER-LOG-LINE'" > "$T/list"; run mcount -j 1
ok "a passing script: its mutant count is printed (rc $RC)" "$([ "$RC" = 0 ] && has "$T/mcount.out" '        mutants: ran 2 of 2 in the list' || echo 0)"
ok "a passing script: the rest of its log is not printed" "$(grep -q '^ *OTHER-LOG-LINE' "$T/mcount.out" && echo 0 || echo 1)"

# 2. one failure: red, named, with its rc, and the others still ran
printf '%s\n' "true" "bash -c 'echo LOGLINE-ONE; echo LOGLINE-TWO >&2; exit 3'" "true" > "$T/list"; run one -j 3
ok "one failure: exit 1 (rc $RC)" "$([ "$RC" = 1 ] && echo 1 || echo 0)"
ok "one failure: named with its exit code" "$(has "$T/one.out" "par_run FAILED: bash -c 'echo LOGLINE-ONE; echo LOGLINE-TWO >&2; exit 3' [FAIL rc=3]")"
ok "one failure: its log is printed in full (stdout and stderr)" "$([ "$(has "$T/one.out" LOGLINE-ONE)$(has "$T/one.out" LOGLINE-TWO)" = 11 ] && echo 1 || echo 0)"
ok "one failure: the other two still ran and passed" "$(has "$T/one.out" '3 of 3 ran, 2 passed, 1 failed')"

# 3. two failures at once: both named, not just the first
printf '%s\n' "bash -c 'exit 4'" "true" "bash -c 'exit 5'" > "$T/list"; run two -j 3
ok "two failures: exit 1 (rc $RC)" "$([ "$RC" = 1 ] && echo 1 || echo 0)"
ok "two failures: the first is named" "$(has "$T/two.out" "par_run FAILED: bash -c 'exit 4' [FAIL rc=4]")"
ok "two failures: the second is named" "$(has "$T/two.out" "par_run FAILED: bash -c 'exit 5' [FAIL rc=5]")"
ok "two failures: 2 failed in the count" "$(has "$T/two.out" '3 of 3 ran, 1 passed, 2 failed')"

# 4. a hang: cut by the timeout, named, and what it started dies with it
printf '%s\n' "true" "bash -c 'sleep 4711 & wait'" > "$T/list"; t0=$SECONDS; run hang -j 2 --timeout 1; took=$((SECONDS - t0))
ok "hang: cut at the 1 s timeout, not later (took $took s)" "$([ "$took" -le 3 ] && echo 1 || echo 0)"
ok "hang: exit 1 (rc $RC)" "$([ "$RC" = 1 ] && echo 1 || echo 0)"
ok "hang: named as a TIMEOUT" "$(grep -q "par_run FAILED: bash -c 'sleep 4711 & wait' \[TIMEOUT" "$T/hang.out" && echo 1 || echo 0)"
ok "hang: the script that did not hang passed" "$(has "$T/hang.out" '2 of 2 ran, 1 passed, 1 failed')"
gone=0; for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do [ -z "$(pgrep -f 'sleep 4711' 2>/dev/null)" ] && { gone=1; break; }; sleep 0.5; done
ok "hang: no sleep 4711 left running (the process group was killed)" "$gone"

# 4b. #2671: a script that ends but leaves a process running fails as ORPHAN, the survivor is named (pid and command), and it is killed.
# Two plants: a child in the script's own process group, and one that left it with setsid (found by the PAR_RUN_MARK in its environment).
cat > "$T/escape.py" <<'PYEOF'
import os, time
if os.fork() == 0:
    os.setsid()
    time.sleep(4714)
PYEOF
printf '%s\n' "true" "bash -c 'sleep 4713 & exit 0'" "python3 $T/escape.py" > "$T/list"; run orphan -j 3
ok "orphan: exit 1 (rc $RC)" "$([ "$RC" = 1 ] && echo 1 || echo 0)"
ok "orphan: the same-group survivor is named by its command and pid" "$(grep -Eq 'ORPHAN: pid [0-9]+ still running after the script ended: sleep 4713' "$T/orphan.out" && echo 1 || echo 0)"
ok "orphan: the setsid survivor is named too" "$(grep -Eq 'ORPHAN: pid [0-9]+ still running after the script ended: .*escape.py' "$T/orphan.out" && echo 1 || echo 0)"
ok "orphan: both scripts fail as ORPHAN, the script with no survivor passes" "$(has "$T/orphan.out" '3 of 3 ran, 1 passed, 2 failed')"
ok "orphan: named in the failure list" "$(has "$T/orphan.out" "par_run FAILED: bash -c 'sleep 4713 & exit 0' [ORPHAN rc=0]")"
sleep 0.5
ok "orphan: both survivors were killed" "$([ -z "$(pgrep -f 'sleep 4713' 2>/dev/null)" ] && [ -z "$(pgrep -f 'escape.py' 2>/dev/null)" ] && echo 1 || echo 0)"
printf '%s\n' "bash -c 'sleep 0.2 & wait; exit 0'" > "$T/list"; run noorphan -j 1
ok "orphan control: a script that waits for its own child leaves nothing and passes (rc $RC)" "$([ "$RC" = 0 ] && echo 1 || echo 0)"

# 5. the serial tail runs after every parallel script, one at a time
printf '%s\n' "bash -c 'sleep 1; echo p1'" "bash -c 'sleep 1; echo p2'" "--- serial tail" "bash -c 'echo t1'" "bash -c 'echo t2'" > "$T/list"; run tail -j 4
ok "tail: exit 0 (rc $RC)" "$([ "$RC" = 0 ] && echo 1 || echo 0)"
ok "tail: 4 scripts, 2 in the tail" "$(has "$T/tail.out" '4 scripts (2 parallel at -j 4, 2 in the serial tail)')"
order=$(grep -nE "^ok .*(echo p1|echo p2|echo t1|echo t2)'" "$T/tail.out" | sed -E "s/.*echo (p1|p2|t1|t2).*/\1/" | tr '\n' ' ')
good=0; [ "$order" = "p1 p2 t1 t2 " ] && good=1; [ "$order" = "p2 p1 t1 t2 " ] && good=1
ok "tail: both parallel scripts end before the tail starts, tail in list order (got: $order)" "$good"
printf '%s\n' "true" "--- serial tail" "bash -c 'exit 9'" > "$T/list"; run tailfail -j 2
ok "tail: a failure in the tail is red and named (rc $RC)" "$([ "$RC" = 1 ] && [ "$(has "$T/tailfail.out" "par_run FAILED: bash -c 'exit 9' [FAIL rc=9]")" = 1 ] && echo 1 || echo 0)"

# 6. each script has its own TMPDIR, and it exists
mkdir -p "$T/mark"
printf '%s\n' "bash -c 'test -d \"\$TMPDIR\" && echo \"\$TMPDIR\" > $T/mark/a'" "bash -c 'test -d \"\$TMPDIR\" && echo \"\$TMPDIR\" > $T/mark/b'" > "$T/list"; run tmp -j 2
a=$(cat "$T/mark/a" 2>/dev/null); b=$(cat "$T/mark/b" 2>/dev/null)
ok "tmpdir: both scripts had a TMPDIR that existed, and the two differ" "$([ "$RC" = 0 ] && [ -n "$a" ] && [ -n "$b" ] && [ "$a" != "$b" ] && echo 1 || echo 0)"

# 6b. --private-tree: each script has its own checkout; what one writes into it, the other and the real tree never see
R=$(cd "$HERE/../.." && pwd)
printf '%s\n' "bash -c 'echo one > tests/ci/par-run-private-mark; pwd > $T/mark/p1; sleep 1; ls tests/ci > $T/mark/ls1'" "bash -c 'sleep 0.5; echo two > tests/ci/par-run-private-mark; pwd > $T/mark/p2; ls tests/ci > $T/mark/ls2'" "bash -c 'test -f tests/ci/par_run.py'" > "$T/list"
run tree -j 3 --private-tree
ok "private tree: exit 0, all three scripts ran in a tree that has the tracked files (rc $RC)" "$([ "$RC" = 0 ] && echo 1 || echo 0)"
ok "private tree: the two scripts ran in two different directories, neither the real tree" "$([ -s "$T/mark/p1" ] && [ -s "$T/mark/p2" ] && [ "$(cat "$T/mark/p1")" != "$(cat "$T/mark/p2")" ] && [ "$(cat "$T/mark/p1")" != "$R" ] && [ "$(cat "$T/mark/p2")" != "$R" ] && echo 1 || echo 0)"
ok "private tree: neither script saw the other's file, and the real tree has none" "$([ "$(grep -c par-run-private-mark "$T/mark/ls1")$(grep -c par-run-private-mark "$T/mark/ls2")" = 11 ] && [ ! -e "$R/tests/ci/par-run-private-mark" ] && echo 1 || echo 0)"
ok "private tree: the trees are gone after the run" "$([ -z "$(ls "$T/tree.logs/trees" 2>/dev/null)" ] && echo 1 || echo 0)"
ok "private tree: git no longer lists this run's worktrees" "$([ "$(git -C "$R" worktree list | grep -c "$T/tree.logs")" = 0 ] && echo 1 || echo 0)"
LK=tests/ci/__pycache__/par-run-link-test; made=0; [ -d "$R/tests/ci/__pycache__" ] || { mkdir -p "$R/tests/ci/__pycache__"; made=1; }
: > "$R/$LK"
printf '%s\n' "bash -c 'test -L $LK && test -e $LK'" > "$T/list"
run link -j 1 --private-tree --link "$LK"
rm -f "$R/$LK"; [ "$made" = 1 ] && rmdir "$R/tests/ci/__pycache__" 2>/dev/null
ok "private tree: --link puts a symlink to the real path in the tree (rc $RC)" "$([ "$RC" = 0 ] && echo 1 || echo 0)"
printf '%s\n' "bash -c 'test -L $LK'" > "$T/list"
run nolink -j 1 --private-tree
ok "private tree: without --link there is no such path (the control: rc $RC)" "$([ "$RC" = 1 ] && echo 1 || echo 0)"

# 7. an empty list, a missing script
printf '%s\n' "# nothing" "" > "$T/list"; run empty -j 2
ok "empty list: exit 1, says so (rc $RC)" "$([ "$RC" = 1 ] && [ "$(has "$T/empty.out" 'the list is empty')" = 1 ] && echo 1 || echo 0)"
printf '%s\n' "true" "no-such-script-2634.sh" > "$T/list"; run missing -j 2
ok "missing script: exit 1, named (rc $RC)" "$([ "$RC" = 1 ] && [ "$(has "$T/missing.out" 'par_run FAILED: no-such-script-2634.sh')" = 1 ] && echo 1 || echo 0)"

# 8. logs: a pass keeps no log directory when --logs is not given
printf '%s\n' "true" > "$T/list"; python3 -I "$RUN" < "$T/list" > "$T/nologs.out" 2>&1; rc=$?
d=$(sed -n 's/.*logs in //p' "$T/nologs.out" | head -1)
ok "no --logs: a green run removes its own log directory (rc $rc)" "$([ "$rc" = 0 ] && [ -n "$d" ] && [ ! -e "$d" ] && echo 1 || echo 0)"

[ "$fails" = 0 ] && echo "par_run tests: all passed" || { echo "par_run tests: $fails failed"; exit 1; }
