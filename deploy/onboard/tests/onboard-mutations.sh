#!/bin/bash
# Mutation run of the Azure and PlanetScale creation and TLS-upgrade guards (pagefeather#3111, #3112, #3119, #3121, #3122).
# The original and an unmutated copy must pass. Each edit must change the copy exactly once, and onboard-test.mjs must
# report a failed assertion for every mutant. Offline: the suite uses a fake fetch and a fake runner; nothing is made.
#   deploy/onboard/tests/onboard-mutations.sh
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../../.." && pwd)
T=$(mktemp -d "${TMPDIR:-/tmp}/onboard-mut.XXXXXX")
trap 'rm -rf "$T"' EXIT
node "$HERE/onboard-test.mjs" > "$T/before" 2>&1 || { echo "FAIL the original is not green before the mutations"; tail -3 "$T/before"; exit 1; }
echo "PASS the original is green before the mutations"
# The copy holds the package, as package.json `files` names it (copyPackage, the same list the package tests copy), and every
# tracked file the suite reads besides it: the onboard tests, and the repository files the tests open by path (.gitignore,
# tests/conformance/box-job.sh, deploy/azure-mysql with the deploy/wfp/grants_check.py it imports, tests/package/lib.mjs).
copy_source() {
  mkdir -p "$1" || return 1
  (cd "$ROOT" && git ls-files -z -- bin deploy/onboard deploy/provision deploy/release deploy/azure-mysql deploy/azion deploy/bunny \
    deploy/fastedge deploy/wasmer deploy/wfp/dispatcher deploy/wfp/outbound deploy/wfp/grants_check.py tests/package tests/conformance/box-job.sh \
    .gitignore | tar --null -T - -cf -) | (cd "$1" && tar -xf -) || return 1
  node --input-type=module -e 'const { copyPackage } = await import(process.argv[1]); copyPackage(process.argv[2], process.argv[3]);' \
    "$ROOT/tests/package/lib.mjs" "$ROOT" "$1"
}
control=$T/control
copy_source "$control" || { echo "FAIL the copy could not be made"; exit 1; }
node "$control/deploy/onboard/tests/onboard-test.mjs" > "$T/control.out" 2>&1 || {
  echo "FAIL the unmutated copy is not green"
  grep "^FAIL" "$T/control.out"
  exit 1
}
echo "PASS the unmutated copy is green before the mutations"
bad=0; n=0
mutate() { # <name> <old> <new>   (in deploy/onboard/onboard.mjs)
  n=$((n + 1))
  local d=$T/m$n f
  copy_source "$d" || { echo "FAIL $1: the copy could not be made"; bad=$((bad + 1)); return; }
  f=$d/deploy/onboard/onboard.mjs
  python3 -I - "$f" "$2" "$3" << 'PY' || { echo "FAIL $1: the mutation did not apply (the text to break is not in onboard.mjs once)"; bad=$((bad + 1)); return; }
import sys
f, old, new = sys.argv[1:4]
s = open(f).read()
if s.count(old) != 1:
    raise SystemExit(1)
open(f, "w").write(s.replace(old, new))
PY
  if cmp -s "$ROOT/deploy/onboard/onboard.mjs" "$f"; then echo "FAIL $1: the copy equals the original"; bad=$((bad + 1)); return; fi
  local status=0 failed
  node "$d/deploy/onboard/tests/onboard-test.mjs" > "$T/out.$n" 2>&1 || status=$?
  failed=$(grep -c '^FAIL ' "$T/out.$n")
  if [ "$status" = 1 ] && [ "$failed" -gt 0 ] && [ "$(tail -1 "$T/out.$n")" = "$failed failed" ]; then
    echo "PASS $1: red"
    grep '^FAIL ' "$T/out.$n" | sed 's/^FAIL /  Failed assertion: /'
  else
    echo "FAIL $1: expected a completed test run with failed assertions (exit $status)"
    tail -20 "$T/out.$n"
    bad=$((bad + 1))
  fi
}
mutate "#3111: HYPERDRIVE_ID without --tls-upgrade is not refused" \
  "if (provider === 'planetscale' && io.env.HYPERDRIVE_ID !== undefined && !io.tlsUpgrade) {" "if (false) {"
mutate "#3151: an empty Azure HYPERDRIVE_ID is read as unset" \
  "if (provider === 'azure' && io.env.HYPERDRIVE_ID === '') {" "if (false) {"
mutate "#3749: skip the Azure ID shape check before IO" \
  "if (provider === 'azure' && io.env.HYPERDRIVE_ID !== undefined && !isHyperdriveId(io.env.HYPERDRIVE_ID)) {" "if (false) {"
mutate "#3121: an empty HYPERDRIVE_ID is read as unset" \
  "if (provider === 'planetscale' && io.env.HYPERDRIVE_ID === '' && !io.tlsUpgrade) {" "if (false) {"
mutate "#3121: --name and --out take a flag as their value" \
  "if (!v || v.startsWith('--')) throw Object.assign(new Error(\`\${a} needs a value" "if (false) throw Object.assign(new Error(\`\${a} needs a value"
mutate "#3112: psCreateHost accepts a host that is not <label>.connect.psdb.cloud" \
  "if (!PS_HOST_RE.test(host)) {" "if (false) {"
mutate "#3112: the create host is not checked before the first request" \
  "derived = psDerive(name, io.env); psCreateHost(io.env); }" "derived = psDerive(name, io.env); }"
mutate "#3119: the PS_DIRECT_HOST region label is not compared with PS_REGION" \
  "if (Object.prototype.hasOwnProperty.call(PS_REGION_PLACEMENT, label) && label !== region) {" "if (false) {"
mutate "#3122: the upgrade PS_REGION is not compared with the config host label" \
  "if (env.PS_REGION && env.PS_REGION !== label) {" "if (false) {"
mutate "#3122: a config host that changed during the upgrade is not seen" \
  "if (!existing.origin || existing.origin.host !== beforeHost) throw" "if (false) throw"
mutate "#3123: psUpgradePlacement reads a label off a host that is not <label>.connect.psdb.cloud" \
  "if (typeof host !== 'string' || !PS_HOST_RE.test(host)) {" "if (false) {"
echo "$n mutants, $bad not killed"
[ "$bad" = 0 ]
