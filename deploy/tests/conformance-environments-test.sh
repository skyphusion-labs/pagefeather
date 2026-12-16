#!/bin/bash
# No-network test of deploy/conformance/environments.sh (ca1216, #2759): the request bodies and the read-back checker,
# with a red case for each mismatch the checker must catch.
#   bash deploy/tests/conformance-environments-test.sh
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
fails=0
ok() { if [ "$2" = 1 ]; then echo "PASS $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi; }
command -v jq >/dev/null 2>&1 || { echo "FAIL: jq is required"; exit 1; }
# shellcheck source=../conformance/environments.sh
ENVIRONMENTS_SH_SOURCE_ONLY=1 . "$ROOT/deploy/conformance/environments.sh"
set +e
eq() { [ "$2" = "$3" ] && ok "$1" 1 || { echo "   got [$2] want [$3]"; ok "$1" 0; }; }

m=$(body_main | jq -c .)
eq "main body: custom branch policies, no reviewers" "$m" '{"wait_timer":0,"prevent_self_review":false,"can_admins_bypass":false,"reviewers":[],"deployment_branch_policy":{"protected_branches":false,"custom_branch_policies":true}}'
u=$(body_unmerged 11 22 | jq -c .)
eq "unmerged body: two user reviewers, prevent self review" "$u" '{"wait_timer":0,"prevent_self_review":true,"can_admins_bypass":false,"reviewers":[{"type":"User","id":11},{"type":"User","id":22}],"deployment_branch_policy":null}'
p=$(body_policy main | jq -c .)
eq "policy body: main, type branch" "$p" '{"name":"main","type":"branch"}'
# A hostile value stays data: jq escapes it.
h=$(body_policy 'a"},{"x":"y' | jq -c '.name')
eq "policy body: a quote in the name stays inside the string" "$h" '"a\"},{\"x\":\"y"'

good_env='{"can_admins_bypass":false,"deployment_branch_policy":{"protected_branches":false,"custom_branch_policies":true},"protection_rules":[{"type":"branch_policy"}]}'
good_pol='{"total_count":1,"branch_policies":[{"id":1,"name":"main","type":"branch"}]}'
check_env "$good_env" "$good_pol" main >/dev/null; eq "check main: a correct environment passes" "$?" 0
check_env "$good_env" '{"branch_policies":[{"name":"main","type":"branch"},{"name":"*","type":"branch"}]}' main >/dev/null; eq "check main RED: an extra branch policy" "$?" 1
check_env "$good_env" '{"branch_policies":[{"name":"main","type":"tag"}]}' main >/dev/null; eq "check main RED: main as a tag policy" "$?" 1
check_env "$good_env" '{"branch_policies":[]}' main >/dev/null; eq "check main RED: no branch policy" "$?" 1
check_env '{"can_admins_bypass":false,"deployment_branch_policy":null,"protection_rules":[]}' "$good_pol" main >/dev/null; eq "check main RED: any branch allowed" "$?" 1
check_env '{"can_admins_bypass":false,"deployment_branch_policy":{"protected_branches":true,"custom_branch_policies":false},"protection_rules":[]}' "$good_pol" main >/dev/null; eq "check main RED: protected branches instead of custom" "$?" 1
check_env '{"can_admins_bypass":false,"deployment_branch_policy":{"protected_branches":false,"custom_branch_policies":true},"protection_rules":[{"type":"required_reviewers","reviewers":[]}]}' "$good_pol" main >/dev/null; eq "check main RED: a reviewer rule on conformance" "$?" 1

ue='{"can_admins_bypass":false,"protection_rules":[{"type":"required_reviewers","prevent_self_review":true,"reviewers":[{"type":"User","reviewer":{"login":"skyphusion"}},{"type":"User","reviewer":{"login":"skyphusion-mackaye"}}]}]}'
check_env "$ue" '{}' unmerged >/dev/null; eq "check unmerged: the two reviewers with prevent self review pass" "$?" 0
check_env '{"can_admins_bypass":false,"protection_rules":[{"type":"required_reviewers","prevent_self_review":true,"reviewers":[{"reviewer":{"login":"skyphusion"}}]}]}' '{}' unmerged >/dev/null; eq "check unmerged RED: one reviewer missing" "$?" 1
check_env '{"can_admins_bypass":false,"protection_rules":[{"type":"required_reviewers","prevent_self_review":false,"reviewers":[{"reviewer":{"login":"skyphusion"}},{"reviewer":{"login":"skyphusion-mackaye"}}]}]}' '{}' unmerged >/dev/null; eq "check unmerged RED: self review allowed" "$?" 1
check_env '{"can_admins_bypass":false,"protection_rules":[]}' '{}' unmerged >/dev/null; eq "check unmerged RED: no reviewer rule" "$?" 1
check_env "${good_env/false/true}" "$good_pol" main >/dev/null; eq "check main RED: admins can bypass" "$?" 1
check_env '{"protection_rules":[]}' "$good_pol" main >/dev/null; eq "check main RED: can_admins_bypass absent is not false" "$?" 1
check_env "${ue/false/true}" '{}' unmerged >/dev/null; eq "check unmerged RED: admins can bypass" "$?" 1
check_env '{"can_admins_bypass":false,"deployment_branch_policy":{"protected_branches":false,"custom_branch_policies":true},"protection_rules":[{"type":"required_reviewers","prevent_self_review":true,"reviewers":[{"reviewer":{"login":"skyphusion"}},{"reviewer":{"login":"skyphusion-mackaye"}}]}]}' '{}' unmerged >/dev/null; eq "check unmerged RED: a branch policy is set" "$?" 1
check_no_secrets '{"total_count":0,"secrets":[]}' >/dev/null; eq "no secrets: zero passes" "$?" 0
check_no_secrets '{"total_count":1}' >/dev/null; eq "no secrets RED: one secret" "$?" 1
check_no_secrets '{"message":"Not Found"}' >/dev/null; eq "no secrets RED: an unreadable answer is not zero" "$?" 1

# The real script, --dry-run: no gh call (a gh that fails the test if it runs), the three bodies print.
B=$(mktemp -d "${TMPDIR:-/tmp}/conf-env-test.XXXXXX") && trap 'rm -rf "$B"' EXIT
printf '#!/bin/sh\necho "gh was called" >&2\nexit 99\n' > "$B/gh" && chmod +x "$B/gh"
out=$(PATH="$B:$PATH" bash "$ROOT/deploy/conformance/environments.sh" --dry-run 2>&1); rc=$?
eq "dry-run: exit 0 and no gh call" "$rc:$(printf '%s' "$out" | grep -c 'gh was called')" "0:0"
eq "dry-run: prints the unmerged reviewers body" "$(printf '%s' "$out" | grep -c '"prevent_self_review": true')" 1
# The real run against a fake gh that answers from canned JSON (no network). PUT and POST bodies are logged.
cat > "$B/gh" <<'GH'
#!/bin/bash
echo "$*" >> "$FAKE_LOG"
case "$*" in
  "api users/skyphusion --jq .id") echo 11 ;;
  "api users/skyphusion-mackaye --jq .id") echo 22 ;;
  "api repos/x/y --jq .id") echo 7 ;;
  "api repos/x/y/environments/conformance-unmerged") cat "$FAKE_UNMERGED" ;;
  "api repos/x/y/environments/conformance-unmerged/deployment-branch-policies") echo 'gh: Not Found (HTTP 404)' >&2; exit 1 ;;   # GitHub answers 404 here when the environment has no branch policy (measured 2026-12-16)
  "api repos/x/y/environments/"*"/deployment-branch-policies") cat "$FAKE_POLICIES" ;;
  "api repos/x/y/environments/"*) echo '{"can_admins_bypass":false,"deployment_branch_policy":{"protected_branches":false,"custom_branch_policies":true},"protection_rules":[]}' ;;
  "api repositories/7/environments/conformance-unmerged/secrets") echo '{"total_count":0,"secrets":[]}' ;;
  *) cat >/dev/null 2>&1 </dev/null; true ;;
esac
GH
chmod +x "$B/gh"
export FAKE_LOG="$B/log"
echo '{"total_count":1,"branch_policies":[{"id":5,"name":"main","type":"branch"}]}' > "$B/pol-good"
echo '{"total_count":2,"branch_policies":[{"id":5,"name":"main","type":"branch"},{"id":6,"name":"*","type":"branch"}]}' > "$B/pol-bad"
echo '{"can_admins_bypass":false,"protection_rules":[{"type":"required_reviewers","prevent_self_review":true,"reviewers":[{"reviewer":{"login":"skyphusion"}},{"reviewer":{"login":"skyphusion-mackaye"}}]}]}' > "$B/unmerged-good"
echo '{"can_admins_bypass":false,"protection_rules":[]}' > "$B/unmerged-bad"
FAKE_POLICIES="$B/pol-good" FAKE_UNMERGED="$B/unmerged-good" PATH="$B:$PATH" REPO=x/y bash "$ROOT/deploy/conformance/environments.sh" >"$B/out" 2>&1; rc=$?
eq "real run, state as wanted: exit 0, three OK lines" "$rc:$(grep -c '^OK ' "$B/out")" "0:3"
eq "real run: a PUT for each of the three environments" "$(grep -c 'api -X PUT repos/x/y/environments/' "$B/log")" 3
FAKE_POLICIES="$B/pol-bad" FAKE_UNMERGED="$B/unmerged-good" PATH="$B:$PATH" REPO=x/y bash "$ROOT/deploy/conformance/environments.sh" >"$B/out" 2>&1; rc=$?
eq "real run RED: a stray branch policy that the read-back still shows exits 1" "$rc" 1
FAKE_POLICIES="$B/pol-good" FAKE_UNMERGED="$B/unmerged-bad" PATH="$B:$PATH" REPO=x/y bash "$ROOT/deploy/conformance/environments.sh" >"$B/out" 2>&1; rc=$?
eq "real run RED: missing reviewers on unmerged exits 1" "$rc" 1
[ "$fails" = 0 ] && echo "conformance environments test: all passed" || { echo "conformance environments test: $fails failed"; exit 1; }
