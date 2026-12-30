#!/bin/bash
# One command, before every push: a few fast checks, offline, no credentials (#1845, #2978).
#   deploy/tests/precheck.sh
# It runs only cheap checks that catch a mistake that must not be pushed: secret scan, dashes, shell and JS syntax,
# the curl -q and argv tests, doc links, result files, the ci split gate (a ci step missing from the baseline), and its own wiring test.
# Suites, mutation runs, box and render tests are slow. They run in CI only, never here.
# The check for an undefined name in the engine (ci-rest-a2, #1995) needs npm ci, and this script is offline, so it
# runs in CI only too.
# Each `check "<ci step name>" <command>` line runs the SAME script the ci step of that name runs; the command is not
# copied. tests/ci/precheck_wired.py (a ci step) fails when a name here is not a ci step or the step stops calling the
# script, so this list cannot drift from CI. It runs every check, then exits 1 if any failed, naming each one.
# A missing tool is a failure, never a skip. Runs under macOS /bin/bash 3.2 (no process substitution, BSD userland) and
# on ubuntu. Needs git, node and python3.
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
check "No echo, printf or cat piped into grep -q under pipefail (#3405, #3401, #3386)" python3 -I tests/ci/pipe_grep_q_test.py
check "No echo, printf or cat piped into grep -q under pipefail (#3405, #3401, #3386)" python3 -I tests/ci/pipe_grep_q.py
check "The rehearsal gate judges a PR body from the event payload (#3474)" python3 -I tests/ci/rehearsal_gate_test.py --cases
check "Secret scan" bash tests/ci/secret-scan.sh
check "Docs links resolve (#1305, #1377)" python3 -I tests/ci/doc_links_test.py
check "Docs links resolve (#1305, #1377)" python3 -I tests/ci/doc_links.py .
check "Docs links resolve (#1305, #1377)" python3 -I tests/ci/doc_pins_test.py
check "Docs links resolve (#1305, #1377)" python3 -I tests/ci/doc_pins.py .
check "README conformance table matches docs/results.md (#1541)" python3 -I tests/ci/results_runs_test.py
check "README conformance table matches docs/results.md (#1541)" python3 -I tests/ci/results_runs.py .
check "The ci split gate, every part behind the one ci check (#1844)" python3 -I tests/ci/ci_split_test.py
check "The ci split gate, every part behind the one ci check (#1844)" python3 -I tests/ci/ci_balance_test.py
check "deploy/tests/precheck.sh lists only checks that are ci steps (#1845)" python3 -I tests/ci/precheck_wired.py

# A new mutant list, or a new mutation command in ci.yml, that survivors-test.mjs does not know (#4251). The whole
# file takes about a minute, so only the two cases that find this run, and only when those files differ from main.
# If git cannot tell, they run.
if base=$(git merge-base origin/main HEAD 2>/dev/null) &&
  changed=$(git diff --name-only "$base" -- tests/management .github/workflows/ci.yml &&
    git ls-files --others --exclude-standard -- tests/management) &&
  [ -z "$changed" ]; then
  echo "skip mutation lists: tests/management and ci.yml are as on main"
else
check "Controller state transfer guards, named mutants (#3592)" node --test --test-name-pattern='^(CI runs the full list of each script|state mutants: a bad anchor stops the script before a mutant runs)$' tests/management/survivors-test.mjs
fi
# The command list also reads CLI and integration files (#4299). Run on any git error.
command_inputs_unchanged() {
  local base changed
  base=$(git merge-base origin/main HEAD 2>/dev/null) &&
    changed=$(git diff --name-only "$base" -- "$@" &&
      git ls-files --others --exclude-standard -- "$@") &&
    [ -z "$changed" ]
}
if ! command_inputs_unchanged management tests/management deploy/provision tests/integration/site-add-provider.mjs tests/integration/site-add-resources.mjs; then
check "Management write routes, named mutants (#3234)" node tests/management/command-mutations.mjs --check
fi
# Check anchors without running the mutants (#4262). Include edits, staged changes
# and new files. If the base is unavailable, run the checks.
if base=$(git merge-base origin/main HEAD 2>/dev/null) &&
  changed=$(git diff --name-only "$base" -- management tests/management &&
    git ls-files --others --exclude-standard -- management tests/management) &&
  [ -z "$changed" ]; then
  echo "skip mutation anchors: management and tests/management are as on main"
else
check "Controller state transfer guards, named mutants (#3592)" node tests/management/state-mutations.mjs --check
check "Management write routes, named mutants (#3234)" node tests/management/route-mutations.mjs --check
check "Management passkeys, named mutants (#3865)" node tests/management/passkey-mutations.mjs --check
check "Management passkeys, named mutants (#3865)" node tests/management/page-mutations.mjs --check
fi

# Two guards on test files (#5058): a test that reads the engine source directly, and an engine test that no
# workflow names. Same rule: they run unless git says that these paths are as on main.
if command_inputs_unchanged runtime tests deploy .github/workflows; then
  echo "skip test file guards: runtime, tests, deploy and the workflows are as on main"
else
check "Every engine test is named in a workflow (#1010)" bash tests/ci/engine-tests-wired-test.sh
check "Engine tests read the engine source through one helper (#1994)" bash tests/ci/engine-src-guard.sh
fi

echo
echo "precheck: $nrun check(s) in $(($(date +%s) - start))s, $nfail failure(s)"
if [ "$nfail" -ne 0 ]; then
  echo "FAILED:$failed"
  exit 1
fi
echo "precheck: all fast checks passed"
echo "CI runs every other check (.github/workflows/ci.yml)."
