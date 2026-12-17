#!/bin/bash
# One command, before every push: main's fast repo-wide checks, offline, no credentials (#1845).
#   deploy/tests/precheck.sh
# Each `check "<ci step name>" <command>` line runs the SAME script the ci step of that name runs; the command is not
# copied. tests/ci/precheck_wired.py (a ci step) fails when a name here is not a ci step or the step stops calling the
# script, so this list cannot drift from CI. It runs every check, then exits 1 if any failed, naming each one.
# A missing tool is a failure, never a skip. Runs under macOS /bin/bash 3.2 (no process substitution, BSD userland) and
# on ubuntu. Needs git, node and python3. What it does not run: the PHP, plugin, box, doctor and wfp suites (slow, or
# they need php or terraform); CI runs those.
set -u
ROOT=$(cd "$(dirname "$0")/../.." && pwd) || exit 1
cd "$ROOT" || exit 1

failed=""
nfail=0
nrun=0

fail() {
  echo "PRECHECK FAIL: $1"
  failed="$failed
  $1"
  nfail=$((nfail + 1))
}

for tool in git node python3 bash; do
  command -v "$tool" >/dev/null 2>&1 || fail "required tool missing: $tool"
done

out=$(mktemp "${TMPDIR:-/tmp}/precheck.XXXXXX") || exit 1
trap 'rm -f "$out"' EXIT

# Quiet on success, the full output on a failure.
check() {
  name=$1
  shift
  nrun=$((nrun + 1))
  t0=$(date +%s)
  "$@" >"$out" 2>&1
  rc=$?
  if [ "$rc" -eq 0 ]; then
    echo "ok   $name ($(($(date +%s) - t0))s)"
  else
    echo "---- output of: $*"
    cat "$out"
    echo "----"
    fail "$name ($* exited $rc)"
  fi
}

start=$(date +%s)

check "Deploy and test scripts ignore the caller's curl config (curl -q)" bash deploy/tests/curl-q-test.sh
check "Deploy scripts keep the spike token and admin password out of curl's command line" bash deploy/tests/curl-argv-test.sh
check "Shell syntax" bash tests/ci/shell-syntax.sh
check "JS syntax" bash tests/ci/js-syntax.sh
check "No em or en dashes" bash tests/ci/no-em-en-dash-test.sh
check "No em or en dashes" bash tests/ci/no-em-en-dash.sh
check "Secret scan" bash tests/ci/secret-scan.sh
check "Docs links resolve (#1305, #1377)" python3 -I tests/ci/doc_links_test.py
check "Docs links resolve (#1305, #1377)" python3 -I tests/ci/doc_links.py .
check "README conformance table matches docs/results.md (#1541)" python3 -I tests/ci/readme_conformance_test.py
check "README conformance table matches docs/results.md (#1541)" python3 -I tests/ci/readme_conformance.py --check README.md docs/results.md
check "The ci split gate, every part behind the one ci check (#1844)" python3 -I tests/ci/ci_split_test.py
check "The cibox-run mutants, every box path decision proven by a planted defect (#2692, #2812)" python3 -I tests/ci/cibox_run_test.py
check "deploy/tests/precheck.sh lists only checks that are ci steps (#1845)" python3 -I tests/ci/precheck_wired.py
check "Cloudflare API calls go through one retrying helper (#2078)" python3 -I deploy/tests/cf-api-audit.py --self-test
check "Cloudflare API calls go through one retrying helper (#2078)" python3 -I deploy/tests/cf-api-audit.py
check "WfP reference tests" node deploy/provision/tests/wrangler-toml-test.mjs
check "WfP reference tests" python3 -I deploy/wfp/tests/bindings-render-test.py
check "Approach A admin fixes behind settings, the measured site's render (#666), and the D1 trace cut to A's zips (#394)" bash deploy/tests/a-render-test.sh

echo
echo "precheck: $nrun check(s) in $(($(date +%s) - start))s, $nfail failure(s)"
if [ "$nfail" -ne 0 ]; then
  echo "FAILED:$failed"
  exit 1
fi
echo "precheck: all fast checks passed"
echo "For the full CI suite, see .github/workflows/ci.yml. Run the steps that cover your changes before you push."
