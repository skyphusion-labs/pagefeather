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
mutate "a zone with a Worker route is accepted" "if (others.length) used.push(" "if (false) used.push("
mutate "a zone with a proxied record is accepted" "if (prox.length) used.push(" "if (false) used.push("
mutate "a zone with a custom hostname is accepted" "const ch = reads.ch.result;" "const ch = []; reads.ch.json = null;"
mutate "an existing namespace or map is adopted" "(resumed ? state('ours') : state('foreign'" "(true ? state('ours') : state('foreign'"
mutate "an unmarked Worker is adopted" "return tagsRes.result.includes(TAG) ? state('ours') :" "return true ? state('ours') :"
mutate "an entrypoint with rules is overwritten" "if (!marked && rs.rules.length === 0) return" "if (!marked) return"
mutate "a marked ruleset with a user rule is overwritten" "if (marked && rs.rules.every((x) => x && OUR_REFS.has(x.ref)))" "if (marked)"
mutate "an unmarked fallback record is adopted" "typeof m.comment === 'string' && m.comment.startsWith(MARK_TEXT)" "true"
mutate "a record that is not AAAA 100:: is deleted" "m.content === '100::' && " ""
mutate "an existing fallback origin is adopted" "p.fo = fo.result.origin === fallback && p.record.state === 'ours' ?" "p.fo = true ?"
mutate "a route made by another tool is adopted" "if (mine.length === 1 && p.dispatcher.state === 'ours') p.route" "if (mine.length === 1) p.route"
mutate "the route match ignores the script" "const mine = routes.filter((x) => x.pattern === ROUTE_PATTERN && x.script === DISPATCHER);" "const mine = routes.filter((x) => x.pattern === ROUTE_PATTERN);"
mutate "the route match ignores the pattern" "const mine = routes.filter((x) => x.pattern === ROUTE_PATTERN && x.script === DISPATCHER);" "const mine = routes.filter((x) => x.script === DISPATCHER);"
mutate "a failed read is not a refusal" "if (s.soft || (s.absent && isAbsent(r, s.absent))) return;" "if (true) return;"
mutate "any 404 is read as absent (no code check)" "r.json.errors.some((e) => codes.includes(e.code));" "r.json.errors.length > 0;"
mutate "a bare 404 is read as absent" "const isAbsent = (r, codes) => r.status === 404 && " "const isAbsent = (r, codes) => r.status === 404 || "
mutate "a Worker exists when its tags read is ok (not the list)" "const listed = Array.isArray(listRes.result) && listRes.result.some((s) => s && s.id === name);" "const listed = tagsRes.ok;"
mutate "a ruleset the list omits is absent (the reads may disagree)" "if (entryRes.ok) return state('foreign', \`the zone ruleset list does not hold" "if (false) return state('foreign', \`the zone ruleset list does not hold"
mutate "a Worker the list omits is absent (the reads may disagree)" "if (tagsRes.ok) return state('foreign', \`\${name} is not in the account Worker list" "if (false) return state('foreign', \`\${name} is not in the account Worker list"
mutate "a marked custom ruleset is done without comparing its rules" "if (!isDone(p.custom)) todo.push('custom');" "if (p.custom.state !== 'ours') todo.push('custom');"
mutate "a marked rate ruleset is done without comparing its rules" "if (!isDone(p.rate)) todo.push('rate');" "if (p.rate.state !== 'ours') todo.push('rate');"
mutate "the rule compare ignores the action" "got.action !== want.action || " ""
mutate "the rule compare ignores the expression" "got.expression !== want.expression || " ""
mutate "the rule compare ignores enabled" "|| (got.enabled !== false) !== want.enabled) return false;" ") return false;"
mutate "the rule compare ignores the rate limit" "if (want.ratelimit) return" "if (false) return"
mutate "a duplicated floor rule counts as done" "spec.rules.every((w) => rules.filter((x) => x && x.ref === w.ref).length === 1 && " "spec.rules.every((w) => "
mutate "the ruleset read back compares nothing" "(r) => rulesComplete(spec, (r.result && r.result.rules) || [])" "() => true"
mutate "a marked Worker is not read for workers.dev on a resume" "if (p[k].state === 'ours' && await ensureOff(ctx, name))" "if (false && await ensureOff(ctx, name))"
mutate "ensureOff trusts the tag, not the read" "if (r.result && r.result.enabled === false && r.result.previews_enabled === false) return false;" "return false;"
mutate "ensureOff ignores previews" "r.result.enabled === false && r.result.previews_enabled === false) return false;" "r.result.enabled === false) return false;"
mutate "the zone is not read again before the route" "      await recheckInUse(ctx, z, fallback, zoneName);" ""
mutate "a complete deployment with sites is judged in use" "if (!allOurs && p.zoneInUse.length)" "if (p.zoneInUse.length)"
mutate "teardown deletes an unbound namespace" "nsOk = p.ns.state === 'ours' && !!nsb;" "nsOk = p.ns.state === 'ours';"
mutate "teardown deletes an unbound map" "if (sites && sites.namespace_id === kvId) kvOk = true;" "kvOk = true;"
mutate "the map read back is one page" "        const back = await listKv(ctx);
        return back.ok" "        const back = await call(ctx, 'GET', \`/accounts/\${ctx.acct}/storage/kv/namespaces?per_page=100\`);
        return back.ok"
mutate "a user rule left in a marked ruleset is not said" "out(\`left: \${spec.phase} still holds" "void (\`left: \${spec.phase} still holds"
mutate "an untaggable Worker is not named" "delete \${name} by hand" "delete it"
mutate "challenge_author_enumeration has action log" "ref: 'challenge_author_enumeration', action: 'managed_challenge'," "ref: 'challenge_author_enumeration', action: 'log',"
mutate "block_xmlrpc is switched off" "ref: 'block_xmlrpc', action: 'block', enabled: true," "ref: 'block_xmlrpc', action: 'block', enabled: false,"
mutate "an empty unmarked entrypoint is refused" "if (!marked && rs.rules.length === 0) return { ...state('empty', undefined, rs), marked };" "if (!marked && rs.rules.length === 0) return { ...state('foreign', 'empty entrypoint refused', rs), marked };"

mutate "the preflight lists only the first gap" "gaps.set(s.perm, [...(gaps.get(s.perm) || []), s.what]); return;" "if (gaps.size) return; gaps.set(s.perm, [...(gaps.get(s.perm) || []), s.what]); return;"
mutate "teardown acts without --yes" "if (!yes) { out('Nothing was changed. Run again with --yes" "if (false) { out('Nothing was changed. Run again with --yes"
mutate "the script list is not judged" "found.push(...r.result.map((s) => \`script" "found.push(...[].map((s) => \`script"
mutate "the site map key list is not judged" "found.push(...r.result.map((k) => \`site" "found.push(...[].map((k) => \`site"
mutate "a failed script-list read passes" "if (!r.ok || !Array.isArray(r.result)) refuse(\`the script list" "if (false) refuse(\`the script list"
mutate "a failed key-list read passes" "if (!r.ok || !Array.isArray(r.result)) refuse(\`the site map key list" "if (false) refuse(\`the site map key list"
mutate "the sites are not read again before the deletes" "await noSites(ctx, nsOk, kvId); // read again right before the delete" ""
mutate "a user rule is deleted with ours" "if (!OUR_REFS.has(rule.ref)) continue;" "if (false) continue;"
mutate "a ruleset that holds a user rule is deleted whole" "if (left.length === 0 && same) {" "if (true) {"
mutate "setup resumes a dispatcher bound to another map" "if (!sites || sites.namespace_id !== p.kv.id) p.dispatcher =" "if (false) p.dispatcher ="
mutate "workers.dev is not read back" "(r) => !!r.result && r.result.enabled === false && r.result.previews_enabled === false)" "() => true)"
mutate "workers.dev is left on" "{ enabled: false, previews_enabled: false }, true);" "{ enabled: true, previews_enabled: true }, true);"
mutate "the 1039 retry has no bound" "if (!refused1039 || i >= 5) throw" "if (!refused1039) throw"
mutate "a delete is not read back" "async () => isGone(await call(ctx, method, path)), bound))) throw" "async () => true, bound))) throw"
mutate "the outbound Worker is deleted first" "    if (has('route')) {" "    if (has('outbound')) { await rm('deleteWorker', OUTBOUND, \`/accounts/\${ctx.acct}/workers/scripts/\${OUTBOUND}\`); }
    if (has('route')) {"
mutate "the xmlrpc rule has another expression" "expression: 'http.request.uri.path eq \"/xmlrpc.php\"'," "expression: 'http.request.uri.path eq \"/xmlrpc2.php\"',"
mutate "the rate limit period is 60" "period: 10, requests_per_period: 5" "period: 60, requests_per_period: 5"
mutate "the dispatcher flag is dropped" "export const DISPATCHER_FLAGS = ['enable_request_signal'];" "export const DISPATCHER_FLAGS = [];"
mutate "the ruleset carries no mark" "const rulesetDescription = (s) => \`\${MARK_TEXT}: floor WAF, \${s.phase}\`;" "const rulesetDescription = (s) => \`floor WAF, \${s.phase}\`;"
mutate "a list that is not an array is used" "if (s.list && !Array.isArray(r.result)) bad.push(" "if (false) bad.push("
mutate "a Worker is absent when its confirming read fails" "return isAbsent(tagsRes, ABSENT.worker) ? state('absent') :" "return true ? state('absent') :"
mutate "a ruleset is absent when its confirming read fails" "return isAbsent(entryRes, ABSENT.ruleset) ? state('absent') :" "return true ? state('absent') :"
mutate "teardown deletes the outbound anchor with a namespace left behind" "if (p.outbound.state === 'ours' && !leftBehind) steps.push(" "if (p.outbound.state === 'ours') steps.push("
mutate "teardown prints done with a namespace left behind" "if (leftBehind) { out('teardown is NOT complete:" "if (false) { out('teardown is NOT complete:"
mutate "an incomplete teardown exits 0" "The namespace or site map is still there.'); return EXIT_INCOMPLETE; }" "The namespace or site map is still there.'); return 0; }"
mutate "the ruleset container delete is not read back" "        await gone(ctx, sleep, bound, \`the \${spec.phase} ruleset\`, 'GET'" "        void (ctx, sleep, bound, \`the \${spec.phase} ruleset\`, 'GET'"
# pagefeather#2065: the bounded read-back poll and the empty marked container.
mutate "gone(): a single read, no retry" "if (!(await settle(sleep, async () => isGone(await call(ctx, method, path)), bound))) throw" "if (!(await isGone(await call(ctx, method, path)))) throw"
mutate "the floor-rules read-back: a single read, no retry" "const rulesSettled = await settle(sleep, async () => {" "const rulesSettled = await (async (_s, c) => c())(sleep, async () => {"
mutate "the site map read-back: a single read, no retry" "const kvSettled = await settle(sleep, async () => {" "const kvSettled = await (async (_s, c) => c())(sleep, async () => {"
mutate "settle() never retries" "if (waited >= boundMs) return false;" "return false;"
mutate "settle() waits ten times the bound" "if (waited >= boundMs) return false;" "if (waited >= 10 * boundMs) return false;"
mutate "settle() pauses do not grow" "Math.min(1000 * 2 ** Math.min(i, 4), 15000)" "1000"
mutate "an empty marked container that the list hides is not taken" "if (!listed && entryRes.ok && isMarked(entryRes.result) &&" "if (false && !listed && entryRes.ok && isMarked(entryRes.result) &&"
mutate "an empty ruleset with no rules field is not read as empty" "rs.rules === undefined || rs.rules === null ? [] :" "rs.rules === undefined || rs.rules === null ? null :"
mutate "an unmarked ruleset is planned for deletion" "if (p[k].marked) steps.push([k," "if (true) steps.push([k,"
mutate "a foreign rule is deleted" "if (!OUR_REFS.has(rule.ref)) continue;" ""
mutate "a container holding a rule is deleted" "if (left.length === 0 && same) { // our empty container" "if (true) { // our empty container"
mutate "the setup mark is not required" "typeof rs.description === 'string' && rs.description.startsWith(MARK_TEXT)" "true"
# pagefeather#2066: the read-back budget.
mutate "the default budget is 60 s again" "export const READBACK_DEFAULT_S = 180;" "export const READBACK_DEFAULT_S = 60;"
mutate "the pauses are capped at 8 s again" "Math.min(1000 * 2 ** Math.min(i, 4), 15000)" "Math.min(1000 * 2 ** Math.min(i, 3), 8000)"
mutate "the budget variable is ignored" "return n * 1000;" "return READBACK_BOUND_MS;"
mutate "the budget variable has no lower bound" "n >= READBACK_MIN_S && n <= READBACK_MAX_S" "n <= READBACK_MAX_S"
mutate "the budget variable has no upper bound" "n >= READBACK_MIN_S && n <= READBACK_MAX_S" "n >= READBACK_MIN_S"
mutate "the budget variable accepts a non-integer or signed text" "/^[0-9]{1,4}\$/.test(String(v)) ? Number(v) : NaN" "Number(v)"
mutate "the budget variable is read after the first API call" "a.readbackMs = readbackBoundMs(env); // setup and teardown both: refused by name before any API call" "const acct0 = await resolveAccount(env, { fetchImpl: io.fetchImpl }); a.readbackMs = readbackBoundMs(env);"
mutate "the override does not reach gone()" "async function gone(ctx, sleep, bound, what, method, path, isGone) {
  if (!(await settle(sleep, async () => isGone(await call(ctx, method, path)), bound))) throw" "async function gone(ctx, sleep, bound, what, method, path, isGone) {
  if (!(await settle(sleep, async () => isGone(await call(ctx, method, path))))) throw"
mutate "the usage text drops the budget" "PF_READBACK_S, how long each read-back" "PF_X, how long each read-back"
# pagefeather#2066 review: the container is deleted only when it is still the planned, marked, empty ruleset.
mutate "the container is deleted without the same-ruleset check" "if (left.length === 0 && same) {" "if (left.length === 0) {"
mutate "the container id is not compared" "after.result.id === rs.id && isMarked(after.result)" "isMarked(after.result)"
mutate "the container mark is not re-checked" "after.result.id === rs.id && isMarked(after.result)" "after.result.id === rs.id"
mutate "a replaced container gets the old wording" "} else if (!same) {" "} else if (false) {"
mutate "a null rule entry throws" "!left.some((x) => x && OUR_REFS.has(x.ref))" "!left.some((x) => OUR_REFS.has(x.ref))"
# pagefeather#2093: every create read-back is polled (read-after-write lag); a hard error is not lag; the mark message is true.
mutate "readAfterCreate: a single read, no poll" "const settled = await settle(ctx.sleep, async () => {" "const settled = await (async (_s, c) => c())(ctx.sleep, async () => {"
mutate "readAfterCreate retries a 403" "if (last.status === 404) return false;" "if (last.status === 404 || last.status === 403) return false;"
mutate "readAfterCreate retries every error" "if (last.status === 404) return false;" "if (!last.ok) return false;"
mutate "readAfterCreate does not retry a 404" "if (last.status === 404) return false;" "if (last.status === 404) { hard = last; return true; }"
mutate "readAfterCreate ignores the bound" "}, ctx.bound === undefined ? READBACK_BOUND_MS : ctx.bound);" "}, READBACK_BOUND_MS);"
mutate "readAfterCreate does not throw a hard error" "if (hard) throw opError(op, subject, hard);" "if (hard) return null;"
mutate "the unread mark is called unmarked (the old message)" "e.message = mark === 'absent'" "e.message = true"
mutate "the mark message keeps a stale absent on a later read" "mark = 'unknown'; // Every read must establish the mark again." "// no reset"
mutate "an absent mark never says delete by hand" "e.message = mark === 'absent'" "e.message = false"
mutate "a tag read that answered 200 without the mark is not judged absent" "mark = has(r) ? 'present' : 'absent'; return true; }" "mark = 'present'; return true; }"
mutate "setup does not read the budget variable" "a.readbackMs = readbackBoundMs(env); // setup and teardown both" "if (a.cmd === 'teardown') a.readbackMs = readbackBoundMs(env); // setup and teardown both"
mutate "the old budget name is not read" "a !== undefined ? a : b !== undefined ? b : READBACK_BOUND_MS" "a !== undefined ? a : READBACK_BOUND_MS"
mutate "the old budget name wins over the new one" "a !== undefined ? a : b !== undefined ? b : READBACK_BOUND_MS" "b !== undefined ? b : a !== undefined ? a : READBACK_BOUND_MS"
mutate "the old budget name is not judged" "const b = boundOf(env, READBACK_ENV_OLD);" "const b = env[READBACK_ENV_OLD] === undefined ? undefined : 60000;"
# pagefeather#2095: errors are not lag, both budget names are validated, and matching read-backs are required.
for status in 0 500 401 400; do
  mutate "readAfterCreate retries status $status as lag" "if (last.status === 404) return false;" "if (last.status === 404 || last.status === $status) return false;"
done
mutate "the alias is not validated when the primary budget is set" "const b = boundOf(env, READBACK_ENV_OLD);" "const b = a === undefined ? boundOf(env, READBACK_ENV_OLD) : undefined;"
mutate "the site map ID is not compared" "n.id === kvId && n.title === KV_TITLE" "n.title === KV_TITLE"
mutate "the site map title is not compared" "n.id === kvId && n.title === KV_TITLE" "n.id === kvId"
mutate "the fallback record mark is not compared" "x.proxied === true && x.comment === MARK_TEXT" "x.proxied === true"
mutate "the fallback origin is not compared" "!!r.result && r.result.origin === fallback" "!!r.result"
mutate "the route script is not compared" "Array.isArray(r.result) && r.result.some((x) => x.pattern === ROUTE_PATTERN && x.script === DISPATCHER)" "Array.isArray(r.result) && r.result.some((x) => x.pattern === ROUTE_PATTERN)"
for op in "tagWorker read" "tagWorker readback" "workersDevOff readback" "createNamespace readback" "createKV readback" "putRuleset readback" "createRecord readback" "setFallbackOrigin readback" "createRoute readback"; do
  mutate "the $op is one read, not a poll" "await readAfterCreate(ctx, '$op'" "await (async (c, o, sb, g, e) => { const r = await g(); return r.ok && e(r) ? r : null; })(ctx, '$op'"
done
echo "$n mutants, $bad survived"
[ "$bad" = 0 ]
