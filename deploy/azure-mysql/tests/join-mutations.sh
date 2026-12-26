#!/bin/bash
# join-mutations.sh: each wrong join must turn the probe red (threat model N23). CI runs this.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
fails=0
bash "$HERE/join-test.sh" >/dev/null || { echo "FAIL the probe does not pass on the real join.tf"; exit 1; }
mutant() { # <name> <sed script>
	out=$(bash "$HERE/join-test.sh" "$2")
	rc=$?
	# Red for the right reason: the address comparison itself fails, not only a count.
	if [ "$rc" = 1 ] && case "$out" in *"do not admit exactly"*) true ;; *) false ;; esac; then echo "PASS red: $1"; else echo "FAIL not red (exit $rc): $1"; fails=$((fails + 1)); fi
}
mutant "join over a gap of one address" 's/r\.last + 1\])/r.last + 2])/; s/r\.first <= s\.last + 1 /r.first <= s.last + 2 /'
mutant "drop a range" 's/for n, start in local.direct_starts : {/for n, start in slice(local.direct_starts, 1, length(local.direct_starts)) : {/'
mutant "add 1 to an end" 's|floor(run\.last / pow(2, p))|floor((run.last + 1) / pow(2, p))|'
[ "$fails" = 0 ] && echo "join mutants: all red" || { echo "join mutants: $fails not red"; exit 1; }
