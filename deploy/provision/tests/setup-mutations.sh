#!/bin/bash
# Mutation run of deploy/provision/setup.mjs (pagefeather#2005): each refusal and each ordering guard is broken in a COPY, the
# copy is proved to differ from the original (the edit LOADED, and the text to break occurs exactly once), and setup-test.mjs run
# against it must go RED (non-zero). The original is run before and must be green. Exit 0 only when every mutant is killed.
#   bash deploy/provision/tests/setup-mutations.sh
# The copies sit next to setup.mjs (its imports and its ../wfp sources resolve from there) and are removed on exit.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
PROV=$(cd "$HERE/.." && pwd)
SRC=$PROV/setup.mjs
T=$(mktemp -d "${TMPDIR:-/tmp}/setup-mut.XXXXXX")
trap 'rm -rf "$T"; rm -f "$PROV"/.setup-mut-*.mjs' EXIT
bad=0; n=0
node "$HERE/setup-test.mjs" "$SRC" > "$T/before" 2>&1 || { echo "FAIL the original is not green before the mutations"; tail -3 "$T/before"; exit 1; }
echo "PASS the original is green before the mutations ($(grep -c '^PASS' "$T/before") checks)"
mutate() { # <name> <old> <new>
  n=$((n + 1))
  local f=$PROV/.setup-mut-$n.mjs
  python3 -I - "$SRC" "$f" "$2" "$3" << 'PY' || { echo "FAIL $1: the mutation did not apply (the text to break is not in setup.mjs exactly once)"; bad=$((bad + 1)); return; }
import sys
src, dst, old, new = sys.argv[1:5]
s = open(src).read()
if s.count(old) != 1:
    raise SystemExit(1)
open(dst, "w").write(s.replace(old, new))
PY
  if cmp -s "$SRC" "$f"; then echo "FAIL $1: the copy equals the original"; bad=$((bad + 1)); return; fi
  node "$HERE/setup-test.mjs" "$f" > "$T/out.$n" 2>&1
  local rc=$?
  if [ $rc != 0 ]; then echo "PASS $1: red (exit $rc, $(grep -c '^FAIL' "$T/out.$n") failing check(s))"; else echo "FAIL $1: the suite stayed GREEN on the mutant"; bad=$((bad + 1)); fi
}
mutate "the route is made before the WAF" "    if (todo.includes('custom')) {" "    if (todo.includes('route')) { await must(ctx, 'createRoute', ROUTE_PATTERN, 'POST', \`/zones/\${z}/workers/routes\`, { pattern: ROUTE_PATTERN, script: DISPATCHER }); }
    if (todo.includes('custom')) {"
mutate "the zone name is not compared" "if (res.name !== zoneName) refuse(" "if (false) refuse("
mutate "the zone's account is not compared" "if (res.account.id !== acct) refuse(" "if (false) refuse("
mutate "the fallback may be outside the zone" "if (!fallback.endsWith(" "if (false && !fallback.endsWith("
mutate "Cloudflare for SaaS off is not refused" "if (!ok) refuse(\`Cloudflare for SaaS" "if (false) refuse(\`Cloudflare for SaaS"
mutate "a zone with a Worker route is accepted" "if (p.otherRoutes && p.otherRoutes.length) used.push(" "if (false) used.push("
mutate "a zone with a proxied record is accepted" "if (prox.length) used.push(" "if (false) used.push("
mutate "a zone with a custom hostname is accepted" "const ch = reads.ch.result;" "const ch = []; reads.ch.json = null;"
mutate "an existing namespace or map is adopted" "(resumed ? state('ours') : state('foreign'" "(true ? state('ours') : state('foreign'"
mutate "an unmarked Worker is adopted" "return r.result.includes(TAG) ? state('ours') :" "return true ? state('ours') :"
mutate "an entrypoint with rules is overwritten" "if (!marked && rs.rules.length === 0) return" "if (!marked) return"
mutate "a marked ruleset with a user rule is overwritten" "if (marked && rs.rules.every((x) => x && OUR_REFS.has(x.ref)))" "if (marked)"
mutate "an unmarked fallback record is adopted" "typeof m.comment === 'string' && m.comment.startsWith(MARK_TEXT)" "true"
mutate "a record that is not AAAA 100:: is deleted" "m.content === '100::' && " ""
mutate "an existing fallback origin is adopted" "p.fo = fo.result.origin === fallback && p.record.state === 'ours' ?" "p.fo = true ?"
mutate "a route made by another tool is adopted" "if (mine.length === 1 && p.dispatcher.state === 'ours') p.route" "if (mine.length === 1) p.route"
mutate "the route match ignores the script" "const mine = routes.filter((x) => x.pattern === ROUTE_PATTERN && x.script === DISPATCHER);" "const mine = routes.filter((x) => x.pattern === ROUTE_PATTERN);"
mutate "the route match ignores the pattern" "const mine = routes.filter((x) => x.pattern === ROUTE_PATTERN && x.script === DISPATCHER);" "const mine = routes.filter((x) => x.script === DISPATCHER);"
mutate "a failed read is not a refusal" "if (s.soft || (s.allow404 && isAbsent(r))) return;" "if (true) return;"
mutate "a bare 404 is read as absent" "const isAbsent = (r) => r.status === 404 && !!r.json && Array.isArray(r.json.errors) && r.json.errors.length > 0;" "const isAbsent = (r) => r.status === 404;"
mutate "the preflight lists only the first gap" "gaps.set(s.perm, [...(gaps.get(s.perm) || []), s.what]); return;" "if (gaps.size) return; gaps.set(s.perm, [...(gaps.get(s.perm) || []), s.what]); return;"
mutate "teardown acts without --yes" "if (!yes) { out('Nothing was changed. Run again with --yes" "if (false) { out('Nothing was changed. Run again with --yes"
mutate "the script list is not judged" "found.push(...r.result.map((s) => \`script" "found.push(...[].map((s) => \`script"
mutate "the site map key list is not judged" "found.push(...r.result.map((k) => \`site" "found.push(...[].map((k) => \`site"
mutate "a failed script-list read passes" "if (!r.ok || !Array.isArray(r.result)) refuse(\`the script list" "if (false) refuse(\`the script list"
mutate "a failed key-list read passes" "if (!r.ok || !Array.isArray(r.result)) refuse(\`the site map key list" "if (false) refuse(\`the site map key list"
mutate "the sites are not read again before the deletes" "await noSites(ctx, p, kvId); // read again right before the delete" ""
mutate "a user rule is deleted with ours" "if (!OUR_REFS.has(rule.ref)) continue;" "if (false) continue;"
mutate "a ruleset that holds a user rule is deleted whole" "if (left.length === 0) {" "if (true) {"
mutate "teardown deletes the map without reading the dispatcher binding" "if (!sites || sites.namespace_id !== kvId) problems.push(" "if (false) problems.push("
mutate "setup resumes a dispatcher bound to another map" "if (!sites || sites.namespace_id !== p.kv.id) p.dispatcher =" "if (false) p.dispatcher ="
mutate "workers.dev is not read back" "if (!back.result || back.result.enabled !== false || back.result.previews_enabled !== false) throw" "if (false) throw"
mutate "workers.dev is left on" "{ enabled: false, previews_enabled: false });" "{ enabled: true, previews_enabled: true });"
mutate "the 1039 retry has no bound" "if (!refused1039 || i >= 5) throw" "if (!refused1039) throw"
mutate "a delete is not read back" "if (!isGone(r)) throw" "if (false) throw"
mutate "the outbound Worker is deleted first" "    if (has('route')) {" "    if (has('outbound')) { await rm('deleteWorker', OUTBOUND, \`/accounts/\${ctx.acct}/workers/scripts/\${OUTBOUND}\`); }
    if (has('route')) {"
mutate "the xmlrpc rule has another expression" "expression: 'http.request.uri.path eq \"/xmlrpc.php\"'," "expression: 'http.request.uri.path eq \"/xmlrpc2.php\"',"
mutate "the rate limit period is 60" "period: 10, requests_per_period: 5" "period: 60, requests_per_period: 5"
mutate "the dispatcher flag is dropped" "export const DISPATCHER_FLAGS = ['enable_request_signal'];" "export const DISPATCHER_FLAGS = [];"
mutate "the ruleset carries no mark" "const rulesetDescription = (s) => \`\${MARK_TEXT}: floor WAF, \${s.phase}\`;" "const rulesetDescription = (s) => \`floor WAF, \${s.phase}\`;"
echo "$n mutants, $bad survived"
[ "$bad" = 0 ]
