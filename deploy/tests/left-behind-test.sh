#!/bin/bash
# bash deploy/tests/left-behind-test.sh   (pagefeather#1883)
# deploy.sh's left_behind: a deploy that stops AFTER Terraform made the data plane says what it left and the destroy command;
# a stop before that, or a success, says nothing.
set -u
cd "$(dirname "$0")/.."
fail=0
ok() { if [ "$2" = 1 ]; then echo "ok   $1"; else echo "FAIL $1"; fail=1; fi; }
fn=$(sed -n '/^left_behind() {/,/^}/p' deploy.sh)
[ -n "$fn" ] || { echo "FAIL left_behind not found in deploy.sh"; exit 1; }
run() { # made rc -> stderr text
  bash -c "NAME=if-site VARIANT=b-dosql ACCOUNT_ID=acct; PF_DATA_PLANE_MADE=$1; $fn; left_behind $2" 2>&1 >/dev/null
}
out=$(run 1 1)
ok "a failed stop after the data plane names the site and the destroy command" $(printf '%s' "$out" | grep -q 'AFTER Terraform made the data plane for if-site' && printf '%s' "$out" | grep -q 'NAME=if-site ./deploy/destroy.sh' && echo 1 || echo 0)
ok "a failed stop BEFORE the data plane is silent" $([ -z "$(run 0 1)" ] && echo 1 || echo 0)
ok "a success is silent" $([ -z "$(run 1 0)" ] && echo 1 || echo 0)
ok "deploy.sh sets the flag right after the apply and installs the exit trap" $(grep -A4 'apply_with_retry "\$TF"' deploy.sh | grep -q 'PF_DATA_PLANE_MADE=1' && grep -q "trap 'left_behind \$?' EXIT" deploy.sh && echo 1 || echo 0)
exit $fail
