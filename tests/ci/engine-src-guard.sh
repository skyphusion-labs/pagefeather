#!/bin/bash
# #1994 (sprint sp1209, #1320): no test reads the engine source (runtime/index.js) directly.
# The engine is being split into runtime/index/*.mjs. A test that greps index.js alone goes red when
# text moves out of it, with no change in behaviour. A test reads the engine through the one helper:
# engineSrc() (runtime/tests/engine-src.mjs), engine_src() (engine-src.php) or engine-src.sh.
#   tests/ci/engine-src-guard.sh [repo root]
# It scans every test file (.mjs .js .sh .py .php under runtime/tests, tests, deploy; not node_modules,
# vendor or the helpers themselves) for a non-comment line that
#   (a) names ../index.js (under runtime/tests: the engine), or
#   (b) names the file as a path or a quoted name ('index.js', "index.js", .../index.js; not x-index.js,
#       not index-a*.js, not the words in a test title) on a line that reads: readFile, file_get_contents,
#       grep, sed, cat, awk, open(, URL(, resolve(, join(, or the $IDX variable.
# It prints each offender and the number of files it scanned (the denominator), and exits 1 on any
# offender or on zero files scanned.
# ALLOW: files that name an index.js that is NOT the engine source read, each with its reason.
set -u
ROOT=${1:-$(cd "$(dirname "$0")/../.." && pwd)}
cd "$ROOT" || exit 2
allowed() {
  case $1 in
    # a fixture bundle's own index.js, in a temp dir
    deploy/provision/tests/update-site-test.mjs | deploy/provision/tests/bind-host-test.mjs) return 0 ;;
    deploy/release/tests/bundle-manifest-test.mjs) return 0 ;;
    deploy/wfp/tests/rollback-artifact-test.py | deploy/wfp/tests/rollback-slim-test.sh) return 0 ;;
    # reads node_modules/@php-wasm/universal/index.js and a fake playwright-core, not the engine
    runtime/tests/phpwasm-exports.test.mjs | tests/conformance/browser-run.test.mjs) return 0 ;;
    # a live run: it edits the engine file itself (wrangler dev), it does not scan text. A move needs its own change.
    runtime/tests/php-source-layers-e2e.sh) return 0 ;;
    # the undefined-name check parses index.js and each index/*.mjs on their own (#1995); it does not assert on text
    tests/ci/undef/undef-check.mjs) return 0 ;;
    # a box tool reading the deployed tree's CRON_INTERVAL_MS default; not a test (box-job-test.sh feeds it a fixture)
    tests/conformance/box-job.sh) return 0 ;;
  esac
  return 1
}
n=0 bad=0
list=$(find runtime/tests tests deploy -type f \( -name '*.mjs' -o -name '*.js' -o -name '*.sh' -o -name '*.py' -o -name '*.php' \) 2>/dev/null | LC_ALL=C sort)
for f in $list; do
  case $f in
    */node_modules/* | */vendor/* | runtime/tests/engine-src.* | tests/ci/engine-src-guard*) continue ;;
  esac
  allowed "$f" && continue
  n=$((n + 1))
  rt=0
  case $f in runtime/tests/*) rt=1 ;; esac
  hits=$(awk -v rt="$rt" '
    /^[ \t]*(\/\/|#|\*|\/\*)/ { next }
    $0 !~ /(\/index\.js([^A-Za-z0-9_.:-]|$))|(["'"'"']index\.js["'"'"'])/ { next }
    $0 ~ /(readFile|file_get_contents|grep|sed |cat |awk |open\(|URL\(|resolve\(|join\(|\$IDX|\$\{IDX\})/ { print FNR ": " substr($0, 1, 140); next }
    rt == 1 && $0 ~ /\.\.\/index\.js/ { print FNR ": " substr($0, 1, 140) }
  ' "$f")
  if [ -n "$hits" ]; then
    echo "$hits" | sed "s|^|  DIRECT READ $f:|"
    bad=$((bad + $(echo "$hits" | wc -l)))
  fi
done
echo "test files scanned: $n, direct reads of the engine source: $bad"
[ "$n" -gt 0 ] || { echo "  no test file scanned: the check measured nothing" >&2; exit 1; }
if [ "$bad" -gt 0 ]; then echo "  read the engine through engineSrc() (runtime/tests/engine-src.mjs), engine_src() (engine-src.php) or engine-src.sh (#1994)" >&2; exit 1; fi
