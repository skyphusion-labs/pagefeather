#!/bin/bash
# Mutation run of deploy/provision/site-check.mjs (pagefeather#1723): each guard is broken in a COPY, the copy is proved to
# differ from the original (the edit LOADED), and site-check-test.mjs run against it must go RED. The original is run before
# and after and must be green (restored). Exit 0 only when every mutant is killed.
#   deploy/provision/tests/site-check-mutations.sh
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
SRC=$HERE/../site-check.mjs
T=$(mktemp -d "${TMPDIR:-/tmp}/site-check-mjs-mut.XXXXXX")
trap 'rm -rf "$T"' EXIT
bad=0; n=0
node "$HERE/site-check-test.mjs" "$SRC" > "$T/before" 2>&1 || { echo "FAIL the original is not green before the mutations"; tail -3 "$T/before"; exit 1; }
echo "PASS the original is green before the mutations"
mutate() { # <name> <old> <new>
  n=$((n + 1))
  local f=$T/m$n.mjs
  python3 -I - "$SRC" "$f" "$2" "$3" << 'PY' || { echo "FAIL $1: the mutation did not apply (the text to break is not in site-check.mjs once)"; bad=$((bad + 1)); return; }
import sys
src, dst, old, new = sys.argv[1:5]
s = open(src).read()
if s.count(old) != 1:
    raise SystemExit(1)
open(dst, "w").write(s.replace(old, new))
PY
  if cmp -s "$SRC" "$f"; then echo "FAIL $1: the copy equals the original"; bad=$((bad + 1)); return; fi
  node "$HERE/site-check-test.mjs" "$f" > "$T/out.$n" 2>&1
  if [ $? != 0 ]; then echo "PASS $1: red ($(grep -c '^FAIL' "$T/out.$n") case(s))"; else echo "FAIL $1: the suite stayed GREEN on the mutant"; bad=$((bad + 1)); fi
}
mutate "token in the URL" 'await fetchImpl(origin + path, {' "await fetchImpl(origin + path + (mode === 'op' ? (path.includes('?') ? '&' : '?') + 't=' + token : ''), {"
mutate "readiness sends the operator token" "await get('guest', '/')" "await get('op', '/')"
mutate "readiness failure proceeds to the other probes" 'return { ok: false, results };' 'break;'
mutate "a request follows redirects" "method: 'GET', redirect: 'manual'" "method: 'GET', redirect: 'follow'"
mutate "a guest request carries the token" "headers: mode === 'op' ? {" "headers: true ? {"
mutate "failures other than 0 pass" "if (f !== '0') {" "if (f === 'never') {"
mutate "a missing x-d1-failures header passes" "const f = r.h.get('x-d1-failures');" "const f = r.h.get('x-d1-failures') ?? '0';"
mutate "a non-200 operator answer passes" 'if (r.status !== 200) { notOk(`operator GET ${p}`, r); continue; }' 'if (false) { notOk(`operator GET ${p}`, r); continue; }'
mutate "any second guest answer passes" "if (up === 'HIT' || up === 'UPDATING'" "if (true || up === 'UPDATING'"
mutate "UPDATING is not a pass" "|| up === 'UPDATING' ||" "|| up === 'NEVER' ||"
mutate "a MISS is not read again" "(s2 !== 'MISS' && s2 !== 'EXPIRED')" "(true)"
mutate "BYPASS is read again" "(s2 !== 'MISS' && s2 !== 'EXPIRED')" "(s2 === 'HIT')"
mutate "the re-read has no cap" "|| waitedMs >= hitWaitMs) break;" "|| false) break;"
mutate "EXPIRED is not read again" "&& s2 !== 'EXPIRED')" ")"
mutate "a wait of 0 still waits" "waitedMs >= hitWaitMs) break;" "waitedMs > hitWaitMs) break;"
mutate "a step of 0 is accepted" "|| hitStepMs < 1) throw" "|| hitStepMs < 0) throw"
mutate "table true, complete false passes" "else if (d.table && !d.inert) fail('/_ocversions: table true" "else if (d.table && !d.inert) add('WARN', '/_ocversions: table true"
mutate "triggers with no table pass" "!d.table && d.triggers?.length) fail(" "false) fail("
mutate "no table passes without the fail-safe header" "else fail('/_ocversions: OBJECT_CACHE_VERSIONS is on and the table is incomplete" "else add('WARN', '/_ocversions: OBJECT_CACHE_VERSIONS is on and the table is incomplete"
mutate "the first failure is not cut" 'clean.slice(0, 120)' 'clean'
mutate "the first failure is printed under CI" 'if (withholdFirstFailure)' 'if (false)'
mutate "any 404 counts as no-site (the header is not read)" "r.status === 404 && r.h.get('x-wfp-error') === 'no-site'" "r.status === 404"
mutate "any status counts as no-site" "r.status === 404 && r.h.get('x-wfp-error') === 'no-site'" "r.h.get('x-wfp-error') === 'no-site'"
mutate "a still-no-site result passes" "return { ok: false, pending: true, results };" "return { ok: true, pending: true, results };"
mutate "a still-no-site result is judged as FAILED" "if (ns) {
          add('PENDING'" "if (false) {
          add('PENDING'"
mutate "every failure gets the no-site bound" "(ns ? Math.max(waitMs, noSiteWaitMs) : waitMs)" "Math.max(waitMs, noSiteWaitMs)"
mutate "the no-site bound is waitMs only" "(ns ? Math.max(waitMs, noSiteWaitMs) : waitMs)" "waitMs"
mutate "the 1042 refusal is waited on (not stopped)" "if (stopOnSameAccountRefusal && isSameAccountRefusal(r)) {" "if (false) {"
mutate "any 404 without x-wfp-error counts as the refusal (the body is not read)" "&& r.text.trim() === 'error code: 1042'" ""
mutate "a 404 with our x-wfp-error and the 1042 text counts as the refusal" "r.h.get('x-wfp-error') === null && r.text.trim()" "r.text.trim()"
mutate "any status with the 1042 text counts as the refusal" "const isSameAccountRefusal = (r) => r.status === 404 && " "const isSameAccountRefusal = (r) => "
mutate "the refusal returns ok true" "return { ok: false, notChecked: true, results };" "return { ok: true, notChecked: true, results };"
mutate "the 1042 stop is on without the opt-in" "if (stopOnSameAccountRefusal && isSameAccountRefusal(r)) {" "if (isSameAccountRefusal(r)) {"
mutate "the 1042 body is matched by includes, not equals" "r.text.trim() === 'error code: 1042'" "r.text.includes('error code: 1042')"
mutate "no-site is matched by includes, not equals" "r.h.get('x-wfp-error') === 'no-site'" "(r.h.get('x-wfp-error') || '').includes('no-site')"
mutate "the retry log prints the header raw" "san(r.h.get('x-wfp-error') || 'none').slice(0, 40)" "(r.h.get('x-wfp-error') || 'none').slice(0, 40)"
mutate "the retry log header is not cut" "san(r.h.get('x-wfp-error') || 'none').slice(0, 40)" "san(r.h.get('x-wfp-error') || 'none')"
mutate "a NaN wait is accepted (the loop never ends)" "if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw" "if (typeof v !== 'number' || v < 0) throw"
mutate "a thrown check is a pass" "return { passed: false, items: [{ status: 'FAIL'" "return { passed: true, items: [{ status: 'FAIL'"
mutate "a negative wait is accepted" "|| !Number.isFinite(v) || v < 0) throw" "|| !Number.isFinite(v)) throw"
mutate "a guest request carries a cookie" "{ 'user-agent': 'pagefeather-site-check/1' },
      });" "{ 'user-agent': 'pagefeather-site-check/1', cookie: 'a=b' },
      });"
mutate "an http:// origin is accepted for any host" "if (origin.startsWith('http://') && !HTTP_OK_RE.test(origin))" "if (false)"
mutate "a product path above 200 characters is requested" "if (p.length > 200) return false;" "if (false) return false;"
mutate "a product path that starts with /_ is requested" "if (p.startsWith('/_')) return false;" "if (false) return false;"
mutate "a product path with an empty segment (//) is requested" "if (p.includes('//')) return false;" "if (false) return false;"
mutate "a product path with a . segment is requested" "if (p.split('/').includes('.')) return false;" "if (false) return false;"
mutate "a product path with a .. segment is requested" "if (p.split('/').includes('..')) return false;" "if (false) return false;"
mutate "a product path with a % is requested" "if (p.includes('%')) return false;" "if (false) return false;"
mutate "the path charset admits a backslash or a control character" "const PRODUCT_PATH_RE = /^\\/[A-Za-z0-9._~%/-]*\$/;" "const PRODUCT_PATH_RE = /^\\/[^?#]*\$/;"
mutate "reply headers are printed without a length limit" 'const REPLY_DETAIL_LIMIT = 80;' 'const REPLY_DETAIL_LIMIT = Infinity;'
mutate "the Location host is printed raw" 'const host = san(loc).replace(' 'const host = loc.replace('
mutate "cache-control is printed raw" "shortHeader(r2.h.get('cache-control') || 'absent')" "(r2.h.get('cache-control') || 'absent')"
mutate "x-d1-failures is printed raw" 'is [${shortHeader(f)}], not a number' 'is [${f}], not a number'
mutate "the first failure is printed raw" 'const clean = san(first);' 'const clean = first;'
# pagefeather#1799: the permalink mode picks the shop and product paths; the query form is exactly /?product=<slug>
mutate "plain mode keeps the hardcoded /shop/" "paths[1] = '/?post_type=product';" "paths[1] = '/shop/';"
mutate "any query permalink is requested (loose)" 'if (QUERY_PRODUCT_RE.test(h[1])) paths.push(h[1]);' 'if (true) paths.push(h[1]);'
mutate "a too-long slug is requested" '{0,199}$/;' '{0,1999}$/;'
mutate "the slug regex admits any character" '[a-z0-9][a-z0-9-]{0,199}$/;' '[^#]*$/;'
# pagefeather#4501: the wait for a new Worker that is not ready.
mutate "a not-ready answer is judged at once" "while (notReadyAnswer(r) && budget.left > 0) {" "while (false) {"
mutate "the wait has no limit" "    budget.left -= step;
" ""
mutate "each request has its own limit" "label, budget, retryMs, sleep, log });" "label, budget: { left: waitMs }, retryMs, sleep, log });"
mutate "a marked 404 or 500 is asked again" "if (MARK_HEADER_RE.test(name)) return false;" "if (MARK_HEADER_RE.test(name)) continue;"
mutate "a 500 with a body is asked again" "if (status === 500 && text !== '') return false;" ""
mutate "the REST link is no mark" "if ((h.get('link') || '').includes(WP_REST_REL)) return false;" ""
mutate "the REST 404 body is no mark" "if (status === 404 && wpNoRoute(text)) return false;" ""
mutate "any status is asked again" "if (status !== 404 && status !== 500) return false;" ""
mutate "the readiness request fails a marked 404 or 500 at once" "if (elapsed >= (ns" "if (((r.status === 404 || r.status === 500) && !notReadyAnswer(r)) || elapsed >= (ns"
node "$HERE/site-check-test.mjs" "$SRC" > "$T/after" 2>&1 && echo "PASS the original is green after the mutations (restored)" || { echo "FAIL the original is not green after the mutations"; bad=$((bad + 1)); }
echo "$n mutants, $bad problem(s)"
exit "$bad"
