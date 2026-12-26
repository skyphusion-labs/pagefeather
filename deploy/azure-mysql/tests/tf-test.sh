#!/bin/bash
# Offline Terraform checks of deploy/azure-mysql: fmt, validate, and plan-only `terraform test` runs
# with both providers mocked. No credential, no backend, no network except the provider download.
#   deploy/azure-mysql/tests/tf-test.sh
# The runs pass the real tfvars files, so a change to test.tfvars, prod.tfvars or rc1212.tfvars that
# moves a name fails here. Needs terraform 1.11 or later (mock_provider needs 1.7, write-only needs 1.11).
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
cd "$HERE/.." || exit 1
# #2085: the one place that runs terraform init under deploy/ (retry, plugin cache).
. "$HERE/../../lib/tf-init.sh"
# #2634: HOME is this script's own, so the plugin cache tf_init fills ($HOME/.pagefeather) is not shared with a script that runs beside it.
H=$(mktemp -d "${TMPDIR:-/tmp}/azure-mysql-tf-test.XXXXXX") && export HOME="$H" && trap 'rm -rf "$H"' EXIT
fails=0
ok() { if [ "$2" = 1 ]; then echo "PASS $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi; }
tf_init "$PWD" -input=false -backend=false >/dev/null 2>&1; ok "terraform init -backend=false" "$([ $? = 0 ] && echo 1 || echo 0)"
python3 -I "$HERE/edge-egress-test.py"; ok "provider egress contracts" "$([ $? = 0 ] && echo 1 || echo 0)"
python3 -I "$HERE/firewall-check-test.py"; ok "the live rule read-back fails on a left-over, missing or changed rule (#4717)" "$([ $? = 0 ] && echo 1 || echo 0)"
bash "$HERE/join-test.sh" >/dev/null; ok "joined rules admit exactly the input addresses, to one address (#4717)" "$([ $? = 0 ] && echo 1 || echo 0)"
python3 -I "$HERE/firewall-order-test.py"; ok "firewall rules are created before they are destroyed" "$([ $? = 0 ] && echo 1 || echo 0)"
terraform validate -no-color >/dev/null 2>&1; ok "terraform validate" "$([ $? = 0 ] && echo 1 || echo 0)"
terraform fmt -check -recursive >/dev/null 2>&1; ok "terraform fmt -check" "$([ $? = 0 ] && echo 1 || echo 0)"
run_tests() { # <test file> <tfvars>
	out=$(terraform test -no-color -filter="tests/$1" -var-file="$2" 2>&1)
	rc=$?
	echo "$out" | grep -E '^(Success|Failure)!|^Error' | head -3
	ok "terraform test $1 with $2" "$([ $rc = 0 ] && echo 1 || echo 0)"
	[ $rc = 0 ] || echo "$out" | tail -30
}
run_tests names.tftest.hcl test.tfvars
run_tests names.tftest.hcl prod.tfvars
run_tests sprint.tftest.hcl rc1212.tfvars
for f in mr1214p-mysql-1 mr1214p-mysql-2 mr1214w-mysql-1 mr1214w-mysql-2 mr1214w-mysql-3; do run_tests mr1214.tftest.hcl $f.tfvars; done
for f in lat1221-hd lat1221-direct; do run_tests lat1221.tftest.hcl $f.tfvars; done
run_tests pfs4direct1223.tftest.hcl pfs4direct1223.tfvars
run_tests direct-join.tftest.hcl pfs4direct1223.tfvars
run_tests lat1221-window.tftest.hcl lat1221-direct.tfvars
run_tests pfs4wa1224.tftest.hcl pfs4wa1224.tfvars
[ "$fails" = 0 ] && echo "azure-mysql terraform checks: all passed" || { echo "azure-mysql terraform checks: $fails failed"; exit 1; }
