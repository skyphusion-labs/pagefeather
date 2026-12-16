#!/bin/bash
# `terraform test` of the three Terraform roots whose *.tftest.hcl no other step ran (#1867): deploy/bunny/terraform,
# deploy/bunny/terraform/upstash and tests/ssh-source. Each test file mocks its providers (plan only: no credential, no
# account, no backend); the only network use is the provider download that init does.
#   bash deploy/tests/tftest-roots-test.sh
# The azure-mysql root has its own runner (deploy/azure-mysql/tests/tf-test.sh), because it passes tfvars files.
# The count of the runs that passed is read from terraform's own summary line and must be above zero for each root, so a root
# whose tests were all filtered out cannot pass as "0 passed, 0 failed".
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
. "$ROOT/deploy/lib/tf-init.sh"
H=$(mktemp -d "${TMPDIR:-/tmp}/tftest-roots.XXXXXX") && export HOME="$H" && trap 'rm -rf "$H"' EXIT
fails=0
ok() { if [ "$2" = 1 ]; then echo "PASS $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi; }
for d in deploy/bunny/terraform deploy/bunny/terraform/upstash tests/ssh-source; do
	cd "$ROOT/$d" || { ok "$d: cd" 0; continue; }
	if ! tf_init "$PWD" -input=false -backend=false >/dev/null 2>&1; then ok "$d: terraform init -backend=false" 0; continue; fi
	out=$(terraform test -no-color 2>&1)
	rc=$?
	echo "$out" | grep -E '^(Success|Failure)!|^Error' | head -3
	n=$(echo "$out" | sed -n 's/^Success! \([0-9][0-9]*\) passed, 0 failed\.$/\1/p')
	ok "$d: terraform test (${n:-0} passed)" "$([ $rc = 0 ] && [ "${n:-0}" -gt 0 ] && echo 1 || echo 0)"
	[ $rc = 0 ] || echo "$out" | tail -30
done
[ "$fails" = 0 ] && echo "terraform root tests: all passed" || { echo "terraform root tests: $fails failed"; exit 1; }
