#!/bin/bash
# join-mutations.sh: each wrong join must turn the probe red (threat model N23). CI runs this.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
fails=0
bash "$HERE/join-test.sh" >/dev/null || { echo "FAIL the probe does not pass on the real join.tf"; exit 1; }
mutant() { # <name> <sed script>
	out=$(bash "$HERE/join-test.sh" "$2")
	rc=$?
	# Red for the right reason: the address comparison fails, and so does the module's own count check
	# (direct_join_exact), the one check that sees the real range list before an apply.
	if [ "$rc" = 1 ] && grep -q "do not admit exactly" <<<"$out" && grep -q "own count check must pass" <<<"$out"; then echo "PASS red: $1"; else echo "FAIL not red (exit $rc): $1"; fails=$((fails + 1)); fi
}
mutant "join over a gap of one address" 's/r\.last + 1\])/r.last + 2])/; s/r\.first <= s\.last + 1 /r.first <= s.last + 2 /'
mutant "drop a range" 's/for run in local.direct_runs :/for run in slice(local.direct_runs, 1, length(local.direct_runs)) :/'
mutant "add 1 to an end" 's|floor(run\.last / pow(2, p))|floor((run.last + 1) / pow(2, p))|'
# The module refuses a direct server with no direct rule. Join off, so that the count check cannot be what refuses.
# This needs the whole module and its providers.
no_rules() {
	local d out
	d=$(mktemp -d "${TMPDIR:-/tmp}/azure-mysql-norules.XXXXXX") || return 1
	mkdir "$d/tests" "$d/home" && cp "$HERE"/../*.tf "$HERE"/../*.tfvars "$HERE/../.terraform.lock.hcl" "$d/" &&
		cp "$HERE/direct-join.tftest.hcl" "$d/tests/" &&
		sed '/"cf-direct-${replace/s/$/ if false/' "$HERE/../main.tf" >"$d/main.tf" || return 1
	if cmp -s "$HERE/../main.tf" "$d/main.tf"; then echo "no_rules: the change did not load"; rm -rf "$d"; return 1; fi
	out=$(
		export HOME="$d/home"
		. "$HERE/../../lib/tf-init.sh"
		cd "$d" && tf_init "$d" -input=false -backend=false >/dev/null 2>&1 &&
			terraform test -no-color -filter=tests/direct-join.tftest.hcl -var-file=pfs4direct1223.tfvars 2>&1
	)
	rm -rf "$d"
	grep -q "there is no direct rule" <<<"$out"
}
if no_rules; then echo "PASS red: a direct server with no direct rule"; else echo "FAIL not red: a direct server with no direct rule"; fails=$((fails + 1)); fi
[ "$fails" = 0 ] && echo "join mutants: all red" || { echo "join mutants: $fails not red"; exit 1; }
