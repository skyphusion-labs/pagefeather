#!/bin/bash
# Mutation runs of /_evict (pagefeather#3294, Part of #1572; REVIEW-3312-ERNST F2, F3). Two kinds:
#   - drain mutants break one part of evict.mjs in a copy; the named TEST of tests/evict.test.mjs (by its title) must be `not ok`;
#   - route mutants break one part of the engine text (engine-src.mjs: index.js + index/*.mjs, joined) in a copy; the named check
#     of tests/build-evict-test.mjs must print FAIL.
# A red file for another reason is not a pass: the title is matched, never the exit code. A mutant whose text is not found once is
# itself a failure (the edit did not load). The unmutated copies must be green first. GitHub CI runs this; a laptop runs only the
# test files.
#   bash runtime/tests/evict-mutations.sh
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
RT=$(cd "$HERE/.." && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
fails=0
copy() { rm -rf "$T/rt" && mkdir -p "$T/rt/tests" && cp "$RT/evict.mjs" "$T/rt/" && cp "$RT/tests/evict.test.mjs" "$T/rt/tests/"; }
run() { (cd "$T/rt" && node --test --test-reporter=tap tests/evict.test.mjs) > "$T/out" 2>&1; }
edit() { # edit <file> <old> <new>: exactly one match, or exit 1
  python3 -I - "$1" "$2" "$3" <<'PY'
import sys
p, old, new = sys.argv[1:4]
s = open(p).read()
if s.count(old) != 1:
    sys.exit(1)
open(p, "w").write(s.replace(old, new))
PY
}
copy
if run && ! grep -q '^ *not ok' "$T/out"; then echo "PASS base: drain tests green"; else echo "FAIL base: drain tests red before any mutant"; grep -E '^ *not ok|Error' "$T/out" | head -5; fails=$((fails + 1)); fi
ENGINE="$T/engine.txt"
node --input-type=module -e "import { engineSrc } from '$HERE/engine-src.mjs'; process.stdout.write(engineSrc());" > "$ENGINE"
if node "$HERE/build-evict-test.mjs" "$ENGINE" > "$T/rout" 2>&1; then echo "PASS base: route checks green"; else echo "FAIL base: route checks red before any mutant"; grep FAIL "$T/rout" | head -5; fails=$((fails + 1)); fi

mutant() { # mutant <label> <words of the test title that must be not ok> <old> <new>
  copy
  edit "$T/rt/evict.mjs" "$3" "$4" || { echo "FAIL $1: the mutation text is not in evict.mjs exactly once"; fails=$((fails + 1)); return; }
  run
  if grep -F -- "$2" "$T/out" | grep -q '^ *not ok [0-9]* - '; then
    echo "PASS $1: not ok -- $2"
  else
    echo "FAIL $1: \"$2\" is not a failing test"; grep -E '^ *not ok|Error' "$T/out" | head -3; fails=$((fails + 1))
  fi
}
rmutant() { # rmutant <label> <words of the check name that must FAIL (any part of it)> <old> <new>
  cp "$ENGINE" "$T/engine-m.txt"
  edit "$T/engine-m.txt" "$3" "$4" || { echo "FAIL $1: the mutation text is not in the engine exactly once"; fails=$((fails + 1)); return; }
  node "$HERE/build-evict-test.mjs" "$T/engine-m.txt" > "$T/rout" 2>&1
  if grep '^FAIL ' "$T/rout" | grep -qF -- "$2"; then echo "PASS $1: FAIL -- $2"; else echo "FAIL $1: \"$2\" did not fail"; grep FAIL "$T/rout" | head -3; fails=$((fails + 1)); fi
}

# F3: the old 409 hold is back (steady traffic holds the evict off for good).
mutant "the 409 hold" 'is never refused (no 409 hold)' \
  'if (draining) return' 'if ((pending | 0) > 0 || (running | 0) > 0) return { status: 409, body: { evicted: false }, start: false }; if (draining) return'
# F2: the abort does not read the counts again: it trusts the counts from the start of the drain.
mutant "stale counts at the abort" 'read again at the abort' \
  "for (;;) {
					if (mine !== gen) return; // expired or cancelled: another path reset the object
					const c = counts();" "const c0 = counts(); for (;;) {
					if (mine !== gen) return; // expired or cancelled: another path reset the object
					const c = c0;"
# F2: a wait between the idle read and the abort (a run can start in it).
mutant "a wait before the abort" 'none before the minimum delay' \
  "if ((c.pending | 0) === 0 && (c.running | 0) === 0) break;" "if ((c.pending | 0) === 0 && (c.running | 0) === 0) { await sleep(pollMs); break; }"
# A running cron leg (no queued request) is not seen.
mutant "running runs ignored" 'read again at the abort' \
  "if ((c.pending | 0) === 0 && (c.running | 0) === 0) break;" "if ((c.pending | 0) === 0) break;"
# F3: no bound: a run that never ends holds the deploy.
mutant "no bound" 'at the bound the drain aborts anyway' \
  "if (now() - t0 >= boundMs) { why = 'bound'; break; }" ''
# The 500: the abort runs in the same turn as the answer.
mutant "abort in the same turn" 'none in the same turn' \
  'await sleep(minDelayMs);' ''
# Module state outlives the abort: a drain that never clears refuses every later request of the isolate.
mutant "the drain never clears" 'clears itself before the abort' \
  'since = null; // the reset' '// the reset'
# A second evict starts a second drain (two aborts).
mutant "a second drain" 'does not start another drain' \
  'if (draining()) return null;' ''
# #3294 stacking: the opt-in drop at the answer, under a run.
mutant "drop at the answer" 'drops at the abort, never at the answer' \
  'const t0 = (since = now());' 'const t0 = (since = now()); if (drop) drop();'
# No ctx.abort: the route must say 501, not claim an evict.
mutant "no 501" 'no ctx.abort is a 501' \
  'if (!abortable) return' 'if (false) return'
# The refusal is not retryable.
mutant "no retry-after" 'retryable, uncached 503' \
  "'retry-after': '1', " ''

# F2 in the route: a request that arrives during the drain must never write, queue or run PHP.
rmutant "no refusal at arrive" 'the drain refuses a request before its first write' \
  "if (workerState.evictDrain.draining) { console.log(JSON.stringify({ m: 'evict-refused', at: 'arrive'" "if (false) { console.log(JSON.stringify({ m: 'evict-refused', at: 'arrive'"
rmutant "no refusal at the queue" 'right before the pending count' \
  "if (workerState.evictDrain.draining) { console.log(JSON.stringify({ m: 'evict-refused', at: 'queue'" "if (false) { console.log(JSON.stringify({ m: 'evict-refused', at: 'queue'"
rmutant "an await between the check and the count" 'with no await between' \
  "return drainRefusal(); }
	// #3294 F4" "return drainRefusal(); }
	await null;
	// #3294 F4"
rmutant "the route aborts itself" 'starts the drain, which aborts' \
  'if (plan.start) this.ctx.waitUntil(drain.start(' 'if (plan.start) setTimeout(() => this.ctx.abort(), 250); if (plan.start) this.ctx.waitUntil(drain.start('
rmutant "the route drops" 'never drops the runtime itself' \
  "return Response.json(plan.body, { status: plan.status, headers: { 'cache-control': 'private, no-store' } });
		} finally {
			endPackRequest" "if (plan.drop) dropRuntime();
			return Response.json(plan.body, { status: plan.status, headers: { 'cache-control': 'private, no-store' } });
		} finally {
			endPackRequest"

# REVIEW-3312-ERNST F6: the flag never expires by the clock (only the lost continuation could clear it).
mutant "the flag never expires" 'expires by the clock when its continuation is lost' \
  'if (since !== null && now() - since > staleMs)' 'if (false)'
# F6: a stale continuation is not stopped, so it aborts the object under the new drain.
mutant "a stale drain still aborts" 'a lost continuation that wakes late never aborts' \
  "					if (mine !== gen) return; // expired or cancelled: another path reset the object
" ""
# F6: cancel does nothing.
mutant "cancel is a no-op" 'cancel ends the drain at once' \
  'cancel() { if (since !== null) { since = null; gen++; } },' 'cancel() {},'
# F6: the cron version abort leaves the drain set.
rmutant "the version abort keeps the drain" 'the cron version abort cancels the drain first' \
  "					evictDrain.cancel(); // #3294 (REVIEW-3312-ERNST F6): this reset ends a drain too; its own abort must not follow
" ""
# F7: the cron gate ignores the drain.
rmutant "a cron leg starts while draining" 'no cron leg starts while the object drains' \
  '&& !(idle && idle.idle) && !evicting;' '&& !(idle && idle.idle);'
# F7: the alarm never sees the drain (the gate reads undefined, so it is never set).
rmutant "the alarm has no drain" 'the alarm context carries the drain' \
  "	evictDrain, // #3294 (REVIEW-3312-ERNST F7): no cron leg starts while the object drains for /_evict
" ""
# pagefeather#5250: a leg that waited in the PHP queue does not read the drain again at its turn.
rmutant "a waiting leg ignores the drain" 'a leg that waited reads the drain again' \
  ": workerState.evictDrain && workerState.evictDrain.draining ? 'evict-drain'" ": false ? 'evict-drain'"

if [ "$fails" -ne 0 ]; then echo "evict-mutations: $fails failure(s)"; exit 1; fi
echo "evict-mutations: all mutants red, each on its named test"
