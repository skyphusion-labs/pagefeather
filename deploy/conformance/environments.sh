#!/bin/bash
# Set the three conformance GitHub environments as code, then read each back (ca1216, #2759; MUSTs 1, 3, 23, SHOULD 3).
#   deploy/conformance/environments.sh [--dry-run]
#   REPO=owner/name overrides the repository (default skyphusion-labs/pagefeather).
# Needs `gh` authed as a repository ADMIN (the environments API needs admin) and `jq`. Idempotent: run it twice, the
# second run changes nothing. Every request body is built with jq from arguments, never by string interpolation.
#
#   conformance           deployment branch policy: custom, ONE branch policy `main` (type branch); no reviewers.
#                         Holds the cloud secrets. A dispatch from any other ref is refused by GitHub (MUST 1).
#   conformance-unmerged  NO branch policy, ON PURPOSE: it gates UNMERGED shas, so any ref may ask and the two reviewers are the
#                         whole gate (MUST 3). NO secret. Required reviewers `skyphusion` and `skyphusion-mackaye`, prevent self review.
#                         A PR head runs only through here (MUST 3).
#   conformance-pr        deployment branch policy: custom, ONE policy `main`. Holds only the GitHub App key (MUST 23).
#
# All three set can_admins_bypass false (lead ruling, ca1216): an org or repo admin gets no skip of a rule, and the read-back checks it.
#
# --dry-run prints the three bodies and the branch policies and makes NO call (reviewer ids print as 1 and 2: the real
# run looks the two logins up). Without --dry-run the script exits non-zero when any read-back differs.
# Sourceable for the payload test: ENVIRONMENTS_SH_SOURCE_ONLY=1 . deploy/conformance/environments.sh
set -u

REPO=${REPO:-skyphusion-labs/pagefeather}
BRANCH=main

# body_main: the environment body for a main-only environment with no reviewer.
body_main() {
	jq -n '{wait_timer: 0, prevent_self_review: false, can_admins_bypass: false, reviewers: [], deployment_branch_policy: {protected_branches: false, custom_branch_policies: true}}'
}

# body_unmerged <id1> <id2>...: required reviewers (user ids), prevent self review, any ref (the reviewers are the gate).
body_unmerged() {
	local ids
	ids=$(printf '%s\n' "$@" | jq -R 'tonumber' | jq -s '.')
	jq -n --argjson ids "$ids" '{wait_timer: 0, prevent_self_review: true, can_admins_bypass: false, reviewers: ($ids | map({type: "User", id: .})), deployment_branch_policy: null}'
}

# body_policy: one branch policy.
body_policy() {
	jq -n --arg name "$1" '{name: $name, type: "branch"}'
}

# check_env <env json> <policies json> <kind>: print each mismatch, return non-zero on any. kind: main | unmerged
check_env() {
	local env=$1 pol=$2 kind=$3 bad=0 line
	line=$(printf '%s' "$env" | jq -r '.can_admins_bypass')
	[ "$line" = false ] || { echo "  MISMATCH can_admins_bypass: [$line], want [false]"; bad=1; }
	if [ "$kind" = main ]; then
		line=$(printf '%s' "$env" | jq -r '.deployment_branch_policy | if . == null then "none" else "protected=\(.protected_branches) custom=\(.custom_branch_policies)" end')
		[ "$line" = "protected=false custom=true" ] || { echo "  MISMATCH deployment_branch_policy: [$line], want [protected=false custom=true]"; bad=1; }
		line=$(printf '%s' "$pol" | jq -r '[.branch_policies[] | "\(.name):\(.type)"] | sort | join(",")')
		[ "$line" = "$BRANCH:branch" ] || { echo "  MISMATCH branch policies: [$line], want [$BRANCH:branch]"; bad=1; }
		line=$(printf '%s' "$env" | jq -r '[.protection_rules[]? | select(.type == "required_reviewers")] | length')
		[ "$line" = 0 ] || { echo "  MISMATCH required reviewers: $line rule(s), want none"; bad=1; }
	else
		line=$(printf '%s' "$env" | jq -r '.deployment_branch_policy | if . == null then "none" else "restricted" end')
		[ "$line" = none ] || { echo "  MISMATCH unmerged has a branch policy: [$line], want [none] (it gates unmerged shas)"; bad=1; }
		line=$(printf '%s' "$env" | jq -r '[.protection_rules[]? | select(.type == "required_reviewers") | .reviewers[]? | .reviewer.login] | sort | join(",")')
		[ "$line" = "skyphusion,skyphusion-mackaye" ] || { echo "  MISMATCH reviewers: [$line], want [skyphusion,skyphusion-mackaye]"; bad=1; }
		line=$(printf '%s' "$env" | jq -r '[.protection_rules[]? | select(.type == "required_reviewers") | .prevent_self_review] | join(",")')
		[ "$line" = "true" ] || { echo "  MISMATCH prevent_self_review: [$line], want [true]"; bad=1; }
	fi
	return $bad
}

# check_no_secrets <secrets json>: unmerged holds none.
check_no_secrets() {
	local n
	n=$(printf '%s' "$1" | jq -r '.total_count // "unreadable"')
	[ "$n" = 0 ] || { echo "  MISMATCH secrets: [$n], want [0]"; return 1; }
}

main() {
	local dry=0 rc=0 id1 id2 repo_id
	[ "${1:-}" = "--dry-run" ] && dry=1
	if [ "$dry" = 1 ]; then
		echo "# repository: $REPO"
		echo "## PUT environments/conformance"; body_main
		echo "## PUT environments/conformance-pr"; body_main
		echo "## PUT environments/conformance-unmerged (reviewer ids are placeholders)"; body_unmerged 1 2
		echo "## POST environments/{conformance,conformance-pr}/deployment-branch-policies"; body_policy "$BRANCH"
		return 0
	fi
	command -v gh >/dev/null 2>&1 && command -v jq >/dev/null 2>&1 || { echo "environments.sh: gh and jq are required" >&2; return 2; }
	id1=$(gh api "users/skyphusion" --jq .id) && id2=$(gh api "users/skyphusion-mackaye" --jq .id) || { echo "environments.sh: cannot look up the reviewers" >&2; return 2; }
	repo_id=$(gh api "repos/$REPO" --jq .id) || { echo "environments.sh: cannot read $REPO" >&2; return 2; }

	for e in conformance conformance-pr; do
		body_main | gh api -X PUT "repos/$REPO/environments/$e" --input - >/dev/null || { echo "FAIL PUT $e"; return 1; }
		pol=$(gh api "repos/$REPO/environments/$e/deployment-branch-policies") || { echo "FAIL list policies $e"; return 1; }
		# Remove every policy that is not exactly main:branch; create main when missing.
		for pid in $(printf '%s' "$pol" | jq -r --arg b "$BRANCH" '.branch_policies[] | select(.name != $b or .type != "branch") | .id'); do
			gh api -X DELETE "repos/$REPO/environments/$e/deployment-branch-policies/$pid" >/dev/null || { echo "FAIL delete policy $pid on $e"; return 1; }
		done
		if [ "$(printf '%s' "$pol" | jq -r --arg b "$BRANCH" '[.branch_policies[] | select(.name == $b and .type == "branch")] | length')" = 0 ]; then
			body_policy "$BRANCH" | gh api -X POST "repos/$REPO/environments/$e/deployment-branch-policies" --input - >/dev/null || { echo "FAIL create policy on $e"; return 1; }
		fi
	done
	body_unmerged "$id1" "$id2" | gh api -X PUT "repos/$REPO/environments/conformance-unmerged" --input - >/dev/null || { echo "FAIL PUT conformance-unmerged"; return 1; }

	# Read back each one: the state, not the response.
	for e in conformance conformance-pr conformance-unmerged; do
		# No policy list for unmerged: GitHub answers 404 on it when deployment_branch_policy is null (measured 2026-12-16),
		# and check_env reads the null from the environment itself.
		pol='{}'
		env=$(gh api "repos/$REPO/environments/$e") || { echo "FAIL read back $e"; rc=1; continue; }
		if [ "$e" != conformance-unmerged ]; then pol=$(gh api "repos/$REPO/environments/$e/deployment-branch-policies") || { echo "FAIL read back $e"; rc=1; continue; }; fi
		if [ "$e" = conformance-unmerged ]; then
			sec=$(gh api "repositories/$repo_id/environments/$e/secrets") || { echo "FAIL read back secrets of $e"; rc=1; continue; }
			check_env "$env" "$pol" unmerged && check_no_secrets "$sec"
		else
			check_env "$env" "$pol" main
		fi
		if [ $? = 0 ]; then echo "OK $e"; else echo "MISMATCH $e"; rc=1; fi
	done
	return $rc
}

[ -n "${ENVIRONMENTS_SH_SOURCE_ONLY:-}" ] || main "$@"
