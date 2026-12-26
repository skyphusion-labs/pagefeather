#!/bin/bash
# join-test.sh [sed script]: run tests/join-probe against ../join.tf, alone, in a new folder. With a sed script, the copy
# of join.tf is changed first (join-mutations.sh). Exit 0: the probe passes. 1: a probe assertion fails. 2: not measured.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
D=$(mktemp -d "${TMPDIR:-/tmp}/azure-mysql-join.XXXXXX") || exit 2
trap 'rm -rf "$D"' EXIT
mkdir "$D/tests" && cp "$HERE/join-probe/variables.tf" "$D/" && cp "$HERE/join-probe/join.tftest.hcl" "$D/tests/" &&
	cp "$HERE/../join.tf" "$D/join.tf" || exit 2
if [ $# = 1 ]; then
	sed "$1" "$HERE/../join.tf" >"$D/join.tf" || exit 2
	if cmp -s "$HERE/../join.tf" "$D/join.tf"; then echo "join-test: the change did not load: $1"; exit 2; fi
fi
cd "$D" || exit 2
# #2085: deploy code runs init only through the helper. HOME is this script's own, as in tf-test.sh.
. "$HERE/../../lib/tf-init.sh"
mkdir "$D/home" && export HOME="$D/home" || exit 2
tf_init "$D" -input=false >/dev/null 2>&1 || exit 2
out=$(terraform test -no-color 2>&1)
rc=$?
printf '%s\n' "$out"
[ "$rc" = 0 ] && exit 0
case "$out" in *"Test assertion failed"*) exit 1 ;; esac
exit 2
