#!/bin/bash
# Offline Terraform checks of deploy/conformance-azure: init, validate, fmt, the structural guards (no secret, no certificate,
# exactly one federated credential), and plan-only `terraform test` runs with both providers mocked.
#   deploy/conformance-azure/tests/tf-test.sh
# No credential, no backend, no network except the provider download. Needs terraform 1.11 or later.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
cd "$HERE/.." || exit 1
. "$HERE/../../lib/tf-init.sh"
H=$(mktemp -d "${TMPDIR:-/tmp}/conformance-azure-tf-test.XXXXXX") && export HOME="$H" && trap 'rm -rf "$H"' EXIT
fails=0
ok() { if [ "$2" = 1 ]; then echo "PASS $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi; }

# guard <dir>: exit 0 when the .tf files in <dir> hold no secret or certificate resource and exactly one federated credential.
guard() {
	if grep -hE '^[[:space:]]*resource[[:space:]]+"azuread_(application_password|application_certificate|service_principal_password|service_principal_certificate|application_pre_authorized|application_federated_identity_credential)"' "$1"/*.tf >/dev/null 2>&1; then
		n=$(grep -hEc '^[[:space:]]*resource[[:space:]]+"azuread_application_federated_identity_credential"' "$1"/*.tf | awk '{s+=$1} END {print s}')
		[ "$n" = 1 ] || return 1
		! grep -hE '^[[:space:]]*resource[[:space:]]+"azuread_(application_password|application_certificate|service_principal_password|service_principal_certificate|application_flexible_federated_identity_credential)"' "$1"/*.tf >/dev/null 2>&1 || return 1
		! grep -hE '^[[:space:]]*(password|key_credential|certificate)[[:space:]]*[={]' "$1"/*.tf >/dev/null 2>&1 || return 1
		return 0
	fi
	return 1
}
guard . ; ok "guard: no secret, no certificate, one federated credential" "$([ $? = 0 ] && echo 1 || echo 0)"
# Red cases: the guard must refuse each planted defect, in a copy.
G=$(mktemp -d "$H/guard.XXXXXX")
cp ./*.tf "$G/"
printf '\nresource "azuread_application_password" "x" {\n  application_id = azuread_application.conformance.id\n}\n' >> "$G/main.tf"
guard "$G"; ok "guard RED: a planted application_password is refused" "$([ $? != 0 ] && echo 1 || echo 0)"
cp ./*.tf "$G/"
printf '\nresource "azuread_application_federated_identity_credential" "second" {\n  subject = "x"\n}\n' >> "$G/main.tf"
guard "$G"; ok "guard RED: a second federated credential is refused" "$([ $? != 0 ] && echo 1 || echo 0)"
cp ./*.tf "$G/"
printf '\nresource "azuread_application_flexible_federated_identity_credential" "f" {
}\n' >> "$G/main.tf"
guard "$G"; ok "guard RED: a flexible federated credential is refused" "$([ $? != 0 ] && echo 1 || echo 0)"
cp ./*.tf "$G/"
printf '\nresource "azuread_service_principal_certificate" "c" {\n}\n' >> "$G/main.tf"
guard "$G"; ok "guard RED: a planted certificate is refused" "$([ $? != 0 ] && echo 1 || echo 0)"

tf_init "$PWD" -input=false -backend=false >/dev/null 2>&1; ok "terraform init -backend=false" "$([ $? = 0 ] && echo 1 || echo 0)"
terraform validate -no-color >/dev/null 2>&1; ok "terraform validate" "$([ $? = 0 ] && echo 1 || echo 0)"
terraform fmt -check -recursive >/dev/null 2>&1; ok "terraform fmt -check" "$([ $? = 0 ] && echo 1 || echo 0)"
run_tests() { # <test file>
	out=$(terraform test -no-color -filter="tests/$1" 2>&1)
	rc=$?
	echo "$out" | grep -E '^(Success|Failure)!|^Error' | head -3
	n=$(echo "$out" | sed -n 's/^Success! \([0-9][0-9]*\) passed, 0 failed\.$/\1/p')
	ok "terraform test $1 (${n:-0} passed)" "$([ $rc = 0 ] && [ "${n:-0}" -gt 0 ] && echo 1 || echo 0)"
	[ $rc = 0 ] || echo "$out" | tail -30
}
run_tests shape.tftest.hcl
run_tests refusals.tftest.hcl
# Red case for the refusals file: with the empty-list refusal and the live-server refusal made always-true, the file must go RED
# (valid HCL, so it fails on the assertions and not on a syntax error).
M=$(mktemp -d "$H/mut.XXXXXX")
cp -R ./*.tf ./tests "$M/" && cp .terraform.lock.hcl "$M/"
sed -i.bak -e 's/length(var.server_ids) > 0/true/' -e 's/!can(regex("(?i)\/flexibleServers\/pf-mysql-test\$", id))/true/' "$M/variables.tf"
cmp -s variables.tf "$M/variables.tf"; ok "mutation: the planted edit changed variables.tf" "$([ $? != 0 ] && echo 1 || echo 0)"
(cd "$M" && tf_init "$PWD" -input=false -backend=false >/dev/null 2>&1; terraform test -no-color -filter=tests/refusals.tftest.hcl >/dev/null 2>&1)
ok "mutation: refusals.tftest.hcl goes RED when two refusals are cut" "$([ $? != 0 ] && echo 1 || echo 0)"
[ "$fails" = 0 ] && echo "conformance-azure terraform checks: all passed" || { echo "conformance-azure terraform checks: $fails failed"; exit 1; }
