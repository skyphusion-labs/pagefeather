#!/bin/bash
# #1994 (sprint sp1209, #1320): no test reads the engine source (runtime/index.js) directly.
# The engine is being split into runtime/index/*.mjs. A test that greps index.js alone goes red when
# text moves out of it, with no change in behaviour. A test reads the engine through the one helper:
# engineSrc() (runtime/tests/engine-src.mjs), engine_src() (engine-src.php) or engine-src.sh.
#   tests/ci/engine-src-guard.sh [repo root]
# It scans every test file (.mjs .js .sh .py .php under runtime/tests, tests, deploy; not node_modules,
# vendor or the helpers themselves) for a non-comment line that names the ENGINE file, not any file called
# index.js (#2032: a fixture's temp-dir index.js is not the engine). The engine is named by
#   (a) runtime/index.js, or 'runtime', 'index.js' as path segments, on a line that reads (readFile,
#       file_get_contents, grep, sed, cat, awk, open(, URL(, resolve(, join(, or the $IDX variable);
#   (b) under runtime/tests only: ../index.js, or '..', 'index.js' as segments (it resolves to the engine);
#   (c) index.js on a line with a variable that holds the runtime directory (ROOT,
#       B2, HERE, here, root, __DIR__) and a read.
# A temp dir's w/index.js, a bundle fixture's index.js and node_modules/x/index.js match none of these.
# It prints each offender and the number of files it scanned (the denominator), and exits 1 on any
# offender or on zero files scanned.
# ALLOW: files that name the engine path and are not a test reading its text, each with its reason.
set -u
ROOT=${1:-$(cd "$(dirname "$0")/../.." && pwd)}
cd "$ROOT" || exit 2
allowed() {
  case $1 in
    # the undefined-name check parses runtime/index.js and each index/*.mjs on its own (#1995); it asserts nothing on text.
    # It names ['runtime', 'index.js'] to open the file, so the guard matches it and it stays.
    tests/ci/undef/undef-check.mjs) return 0 ;;
    # a box tool reading the deployed tree's CRON_INTERVAL_MS default from runtime/index.js; not a test
    # (box-job-test.sh feeds it a fixture). It truly names the engine path, so it stays.
    tests/conformance/box-job.sh) return 0 ;;
  esac
  return 1
}
n=0 bad=0
list=$(find runtime/tests tests deploy -type f \( -name '*.mjs' -o -name '*.js' -o -name '*.sh' -o -name '*.py' -o -name '*.php' \) 2>/dev/null | LC_ALL=C sort)
files=()
for f in $list; do
  case $f in
    */node_modules/* | */vendor/* | runtime/tests/engine-src.* | tests/ci/engine-src-guard*) continue ;;
  esac
  allowed "$f" && continue
  n=$((n + 1))
  # "./" keeps awk from reading a name with "=" in it as a variable assignment.
  files+=("./$f")
done
# One awk for all the files (#5058): a process for each file was most of the time of this check.
if [ "$n" -gt 0 ]; then
  hits=$(awk '
    FNR == 1 { f = substr(FILENAME, 3); rt = (f ~ /^runtime\/tests\//) }
    function hit() { print "  DIRECT READ " f ":" FNR ": " substr($0, 1, 140) }
    /^[ \t]*(\/\/|#|\*|\/\*)/ { next }
    $0 !~ /index\.js/ { next }
    rt && $0 ~ /(\.\.\/index\.js|["'"'"']\.\.["'"'"'], *["'"'"']index\.js["'"'"'])/ { hit(); next }
    $0 !~ /(readFile|file_get_contents|grep|sed |cat |awk |open\(|URL\(|resolve\(|join\(|\$IDX|\$\{IDX\})/ { next }
    $0 ~ /runtime\/index\.js([^A-Za-z0-9_.:-]|$)|["'"'"']runtime["'"'"'], *["'"'"']index\.js["'"'"']/ { hit(); next }
    $0 ~ /(ROOT|B2|HERE|here|root|__DIR__)/ && $0 ~ /([\/"'"'"']index\.js([^A-Za-z0-9_.:-]|["'"'"']|$))/ { hit() }
  ' "${files[@]}") || { echo "  awk could not read a test file: the check measured nothing" >&2; exit 1; }
  if [ -n "$hits" ]; then
    echo "$hits"
    bad=$(($(echo "$hits" | wc -l)))
  fi
fi
echo "test files scanned: $n, direct reads of the engine source: $bad"
[ "$n" -gt 0 ] || { echo "  no test file scanned: the check measured nothing" >&2; exit 1; }
if [ "$bad" -gt 0 ]; then echo "  read the engine through engineSrc() (runtime/tests/engine-src.mjs), engine_src() (engine-src.php) or engine-src.sh (#1994)" >&2; exit 1; fi
