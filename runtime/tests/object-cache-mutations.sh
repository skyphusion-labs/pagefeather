#!/bin/bash
# Mutation runs of the persistent object cache's site namespace and options rule (pagefeather#3357, #3369; ernst TM-CC1219 N1 to N9).
# Each mutant breaks one part in a copy of the tree; the named TEST (by its title) must then be `not ok`. A red file for another
# reason (an import, a syntax error) is not a pass: the title is matched, never the exit code. A mutant whose text is not found
# exactly once is itself a failure (the edit did not load). The unmutated copy must be green first. GitHub CI runs this; a laptop
# runs only the test files.
#   bash runtime/tests/object-cache-mutations.sh
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
RT=$(cd "$HERE/.." && pwd)
ROOT=$(cd "$RT/.." && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
fails=0

# A copy of the repo layout the runtime tests import: runtime/ (node_modules, build and vendor linked) and deploy/ (the N9 test
# reads it; runtime/versions-guard.mjs imports ../deploy/provision/provider-caps.mjs).
copy() {
  rm -rf "$T/repo" && mkdir -p "$T/repo/runtime"
  for e in "$RT"/* "$RT"/.[!.]*; do
    [ -e "$e" ] || continue
    case "$(basename "$e")" in node_modules|build|vendor) ln -s "$e" "$T/repo/runtime/$(basename "$e")" ;; *) cp -R "$e" "$T/repo/runtime/" ;; esac
  done
  cp -R "$ROOT/deploy" "$T/repo/deploy"
}
# TAP on purpose: the default reporter is not TAP on every Node, and a mutant is judged by its `not ok <n> - <title>` line.
# A .php test file is run with php; its `FAIL <label>` lines are written as TAP `not ok` lines, so one match serves both.
run() {
  case "$1" in
    *.php) (cd "$T/repo/runtime" && php "$1") 2>&1 | sed 's/^FAIL /not ok 0 - /' > "$T/out"; return "${PIPESTATUS[0]}" ;;
    *) (cd "$T/repo/runtime" && node --test --test-reporter=tap "$1") > "$T/out" 2>&1 ;;
  esac
}

copy
for f in tests/object-cache-namespace.test.mjs tests/object-cache.test.mjs tests/oc-l2-writer.test.mjs tests/perf-line.test.mjs tests/pure.test.mjs tests/entrypoints.test.mjs tests/cron-area.test.mjs tests/object-cache-isolated-test.php tests/object-cache-options-versions-test.php; do
  if run "$f" && ! grep -q '^ *not ok' "$T/out"; then echo "PASS base $f: green"; else echo "FAIL base $f: red before any mutant"; grep -E '^ *not ok|Error' "$T/out" | head -5; fails=$((fails + 1)); fi
done

mutant() { # mutant <label> <file in runtime/> <test file> <words of the test title that must be not ok> <old> <new>
  copy
  python3 -I - "$T/repo/runtime/$2" "$5" "$6" <<'PY' || { echo "FAIL $1: the mutation text is not in $2 exactly once"; fails=$((fails + 1)); return; }
import sys
p, old, new = sys.argv[1:4]
s = open(p).read()
if s.count(old) != 1:
    sys.exit(1)
open(p, "w").write(s.replace(old, new))
PY
  run "$3"
  if grep -F -- "$4" "$T/out" | grep -q '^ *not ok [0-9]* - '; then
    echo "PASS $1: not ok -- $4"
  else
    echo "FAIL $1: \"$4\" is not a failing test of $3"; grep -E '^ *not ok|Error' "$T/out" | head -3; fails=$((fails + 1))
  fi
}
NS=tests/object-cache-namespace.test.mjs
PHP=tests/object-cache-isolated-test.php

# #3357: the namespace is dropped from the key (the defect itself).
mutant "the key has no namespace" index/pure.mjs $NS 'two sites on one store see none of each other' \
  "'oc:' + ns + ':' + (token" "'oc:' + (token"
# N4: the origin host is left out of the namespace.
mutant "the namespace is the name alone" index/pure.mjs $NS 'the same SITE_NAME on a different SITE_ORIGIN host shares nothing' \
  "ns = n + '@' + host;" "ns = n;"
# N1: the name comes from a request header.
mutant "the namespace comes from a header" index/object-cache.mjs $NS 'a request header cannot choose the namespace' \
  "const env0 = getEnv();" "const env0 = { ...getEnv(), SITE_NAME: (oc.ocCtx && oc.ocCtx.headers && oc.ocCtx.headers['x-site-name']) || getEnv().SITE_NAME };"
# N2: the name is not validated.
mutant "the name is not validated" index/pure.mjs $NS 'a bad or absent SITE_NAME gives zero L2 calls' \
  "typeof o === 'string' && OC_NAME_RE.test(n)) {" "typeof o === 'string') {"
# N2: the origin host is not validated.
mutant "the host is not validated" index/pure.mjs $NS 'a bad or absent SITE_ORIGIN host gives zero L2 calls' \
  "if (OC_HOST_RE.test(host)) ns = n + '@' + host;" "ns = n + '@' + host;"
# N6: no TTL ceiling.
mutant "no TTL ceiling" index/object-cache.mjs $NS 'the TTL of every persistent set is capped' \
  "Math.min(OC_L2_TTL_CEILING_S, Math.max(OC_L2_TTL_FLOOR_S, Math.floor(ttlS > 0 ? ttlS : 0)))" "Math.max(OC_L2_TTL_FLOOR_S, Math.floor(ttlS > 0 ? ttlS : 0))"
# N8: the backend value is not a closed set.
mutant "an unknown backend value is not off" index/object-cache.mjs $NS 'OBJECT_CACHE_BACKEND is a closed set' \
  "if (b !== undefined && b !== 'kv' && b !== 'redis') {" "if (false) {"
# N8: a reply that is not a string under the cap is a hit.
mutant "a Redis reply is not type checked" index/redis-object-cache.mjs $NS 'oversize reply is a miss' \
  "return typeof r === 'string' && r.length <= REDIS_MAX_REPLY_CHARS ? r : null;" "return r;"
# N8: a redirect is followed with the token.
mutant "a redirect is followed" index/redis-object-cache.mjs $NS 'the endpoint is a full match' \
  "redirect: 'manual'," "redirect: 'follow',"
# N8: the endpoint is not a full match.
mutant "the endpoint is a prefix match" index/redis-object-cache.mjs $NS 'the endpoint is a full match' \
  'REDIS_ENDPOINT_RE = /^https:\/\/[a-z0-9-]+\.upstash\.io\/?$/;' 'REDIS_ENDPOINT_RE = /^https:\/\/[a-z0-9-]+\.upstash\.io\/?/;'
# SM-22: Redis is called again after a failure in the same request.
mutant "Redis is retried after a failure" index/object-cache.mjs $NS 'after one failure no more Redis call in that request' \
  "if (oc.redisDown) return undefined;" ""
# SM-22: the failure flag outlives the request.
mutant "the failure flag is never reset" index/object-cache.mjs $NS 'after one failure no more Redis call in that request' \
  "oc.redisDown = false; oc.redisReads = 0;" "oc.redisReads = 0;"
# N8, SM-11: a Redis error message reaches the log.
mutant "the log carries the error text" index/object-cache.mjs $NS 'a failure logs a fixed code only' \
  "{ m: 'oc-redis-failed', code }" "{ m: 'oc-redis-failed', code, error: String(e && e.message) }"
# N5: the cause of L2 off is not logged.
mutant "L2 off is silent" index/object-cache.mjs $NS 'a bad or absent SITE_NAME gives zero L2 calls' \
  "if (ocNamespace(env) === null) { l2OffLog('namespace'); return none; }" "if (ocNamespace(env) === null) { return none; }"
# N3: a literal oc: key built outside the key function.
mutant "a key is built by hand" index/object-cache.mjs $NS 'no oc: key literal' \
  "return t === null ? null : ocL2Key(env, k, t);" "return t === null ? null : 'oc:' + t + encodeURIComponent(k);"
# #3851: the site token in the L2 key.
mutant "the token is not in the key" index/pure.mjs $NS 'an entry is read by the next instance until a bulk change' \
  "(token ? token + ':' : '') + " ""
mutant "a bulk change keeps the token" index/object-cache.mjs $NS 'an entry is read by the next instance until a bulk change' \
  "return oc.token ? oc.token.change() : true;" "return true;"
mutant "an L2-off start keeps the token" index/object-cache.mjs $NS 'on, write, off, change, on, read gives nothing' \
  "if (store === null) await oc.token.change();" "if (store === null) { /* kept */ }"
mutant "an unreadable token still reaches the store" index/object-cache.mjs $NS 'an unreadable token makes no store call' \
  "return t === null ? null : ocL2Key(env, k, t);" "return ocL2Key(env, k, t);"
mutant "a failed change trusts the stored token" index/object-cache.mjs $NS 'a failed token change reports false' \
  "const kept = mustMint ? undefined : await storage.get(OC_TOKEN_STORAGE_KEY);" "const kept = await storage.get(OC_TOKEN_STORAGE_KEY);"
mutant "wp-cli keeps the token after the run" index/runtime-life.mjs $NS 'wp-cli moves the token before and after' \
  "moved = await objectCacheBulkChange(oc);" "moved = true;"
# #4015: the token outlives a start without the persistent cache, or serves the other store.
mutant "OBJECT_CACHE=off keeps the token" index/object-cache.mjs $NS 'then OBJECT_CACHE=off, then on again' \
  "return ocDropInOn(env) ? ocL2Backend(env) : null;" "return ocL2Backend(env);"
mutant "a token serves the other store" index/object-cache.mjs $NS 'kv, then redis, then kv again' \
  "kept.startsWith(store + ':') ? kept.slice(store.length + 1) : ''" "kept.slice(kept.indexOf(':') + 1)"
mutant "the start does not read the token" index/object-cache.mjs $NS 'kv, then redis, then kv again' \
  "else await oc.token.get();" ""
# #4016: a failed token change is not reported.
mutant "flush answers ok for a kept token" index/object-cache.mjs $NS 'flush answers not ok' \
  "return { ok: await objectCacheBulkChange(oc) };" "await objectCacheBulkChange(oc); return { ok: true };"
mutant "flush_group answers ok for a kept token" index/object-cache.mjs $NS 'flush_group answers not ok' \
  "return { ok: oc.token ? await oc.token.change() : true };" "if (oc.token) await oc.token.change(); return { ok: true };"
mutant "PHP flush ignores the reply" php/object-cache-js.php $NS 'return false when the bridge says not ok' \
  "false === \$reply['ok'] ); // pagefeather#4016 (flush)" "false ); // pagefeather#4016 (flush)"
mutant "PHP flush_group ignores the reply" php/object-cache-js.php $NS 'return false when the bridge says not ok' \
  "false === \$reply['ok'] ); // pagefeather#4016 (flush_group)" "false ); // pagefeather#4016 (flush_group)"
mutant "the install runs with a kept token" index/php-request.mjs $NS 'does not run the installer when the first token change fails' \
  "if (!(await objectCacheBulkChange(oc))) return" "if (!(await objectCacheBulkChange(oc)) && !oc) return"
mutant "the install hides a kept token" index/php-request.mjs $NS 'says so when the token does not change after the install' \
  "status: moved ? 200 : 503" "status: 200"
# #3369: options reach the store without a version in the key (the defect itself).
mutant "unversioned options reach L2" index/pure.mjs $NS 'a late options set after an options drop' \
  "return g !== 'options' || isVersionedKey(k);" "return true;"

# pagefeather#4026: a write with no request context (an object that woke for its alarm) must reach the store.
mutant "a delete needs a request context" index/object-cache.mjs $NS 'a delete with no request context reaches the store' \
  "if (l2all) { const l2key" "if (l2all && oc.ocCtx) { const l2key"
mutant "a set needs a request context" index/object-cache.mjs $NS 'a set with no request context replaces the stored value' \
  "ocL2Allowed(op.k) ? await" "ocL2Allowed(op.k) && oc.ocCtx ? await"
mutant "an oversize set needs a request context" index/object-cache.mjs $NS 'a refused oversize set with no request context' \
  "			if (l2all) {" "			if (l2all && oc.ocCtx) {"
mutant "a failed leg's keys need a request context" index/object-cache.mjs $NS 'what a failed cron leg cached is dropped' \
  "if (l2 && t !== null)" "if (l2 && oc.ocCtx && t !== null)"
mutant "the alarm does not wait for the store" index/alarm-driver.mjs tests/entrypoints.test.mjs 'the alarm does not end while a write' \
  "await boundedWait(ocSettle(workerState.oc), SEND_TIMEOUT_MS);" ""
mutant "a cron leg keeps the last request's state" index/cron.mjs tests/cron-area.test.mjs 'the leg starts its own object-cache request state' \
  "ocReqBegin(x.oc);" ""
# pagefeather#4056: in a Worker the request does not stay open for a write that waitUntil never got.
mutant "a store write is not given to waitUntil" index/object-cache.mjs $NS 'a store write is given to the request waitUntil' \
  "try { oc.ocCtx?.waitUntil(write); } catch { /* that request is over; the write has started and is held here */ }" ""
# Every caller has its own try, so a throw only shows when it comes before the write is held.
mutant "a waitUntil that throws leaves the write unheld" index/object-cache.mjs $NS 'a waitUntil that throws leaves the store write held' \
  "held.add(write);" "oc.ocCtx?.waitUntil(write); held.add(write);"
# pagefeather#4048: a set past the write cap must not leave an older value in the store.
mutant "a capped set leaves the older value" oc-l2-writer.mjs tests/oc-l2-writer.test.mjs 'a set past the cap deletes the older value from the store' \
  'counts.capped++; return drop(k);' 'counts.capped++; return null;'
mutant "a capped set of a key the store did not hold deletes" oc-l2-writer.mjs tests/oc-l2-writer.test.mjs 'deletes nothing when the store did not hold the key' \
  '!had && missed.has(k)' 'false'
mutant "a capped set trusts the last value this isolate knows" oc-l2-writer.mjs tests/oc-l2-writer.test.mjs 'another instance wrote after this writer did' \
  '!had && missed.has(k)) return null;' '!had && (missed.has(k) || last.has(k))) return null;'
mutant "a failed PUT keeps its value as written" oc-l2-writer.mjs tests/oc-l2-writer.test.mjs 'after a failed PUT the same value is written again' \
  'if (last.get(k)?.v === v) forget(k); });' '});'
mutant "a failed PUT forgets a newer value" oc-l2-writer.mjs tests/oc-l2-writer.test.mjs 'does not forget a newer value' \
  'if (last.get(k)?.v === v) forget(k); });' 'forget(k); });'
# pagefeather#4064: the cap must not silently discard a write that waits; the older value would stay.
mutant "a waiting write past the cap is discarded" oc-l2-writer.mjs tests/oc-l2-writer.test.mjs 'the cap does not include writes that wait' \
  'if (!w.drop) return start(k, w.v, w.ttl);' 'if (!w.drop) return thisRequest < capPerRequest ? start(k, w.v, w.ttl) : undefined;'
mutant "a read keeps the older value" oc-l2-writer.mjs tests/oc-l2-writer.test.mjs 'a set of an older value after a read of another value is written' \
  'if (seen && seen.v === v) touch(k);' 'if (seen) touch(k);'
mutant "a late read after an own write is taken as stored" oc-l2-writer.mjs tests/oc-l2-writer.test.mjs 'just after an own write is not taken as stored' \
  '< 60_000) forget(k);' '< 0) forget(k);'
mutant "a second late read after an own write is taken as stored" oc-l2-writer.mjs tests/oc-l2-writer.test.mjs 'a second late read just after an own write' \
  'else if (now() - (lastPut.get(k)' 'else if (seen && now() - (lastPut.get(k)'
mutant "a read does not end a miss" oc-l2-writer.mjs tests/oc-l2-writer.test.mjs 'a value read after a miss ends the miss' \
  'missed.delete(k);
			const seen' 'const seen'
mutant "a waiting delete is counted again" oc-l2-writer.mjs tests/oc-l2-writer.test.mjs 'use the drop limit once' \
  'if (had && pending.get(k).drop) return null;' ''
mutant "a miss of an earlier request still counts" oc-l2-writer.mjs tests/oc-l2-writer.test.mjs 'a miss does not count after this writer wrote the key' \
  'missed.clear(); ' ''
mutant "a miss still counts after this writer wrote the key" oc-l2-writer.mjs tests/oc-l2-writer.test.mjs 'a miss does not count after this writer wrote the key' \
  'missed.delete(k);
		remember(k, v);' 'remember(k, v);'
mutant "a drop does not wait for the gap" oc-l2-writer.mjs tests/oc-l2-writer.test.mjs 'deletes when the gap ends' \
  'if (!had && since >= minGapMs) {' 'if (!had) {'
mutant "no drop limit" oc-l2-writer.mjs tests/oc-l2-writer.test.mjs 'past the drop limit the writer asks once' \
  'drops >= maxDrops()' 'false'
mutant "the token does not move past the drop limit" index/object-cache.mjs $NS 'with a token, a request with many capped sets' \
  'return oc.token.change();' 'return null;'
mutant "a miss is not noted" index/object-cache.mjs $NS 'a cold request that reads misses' \
  'ocL2Writer(oc, getEnv).noteMiss(l2key); // #4048' ''
mutant "a failed read is a miss" index/object-cache.mjs $NS 'a store read that failed is not a miss' \
  'catch { kv = undefined; }' 'catch { kv = null; }'
mutant "a Redis read that was not made is a miss" index/object-cache.mjs $NS 'a Redis read that was not made is not a miss' \
  'r === undefined ? undefined : ' ''
# pagefeather#4027: under x-oc-off a write drops the stored entry. These tests are PHP: the file is run, not node.
mutant "a set under x-oc-off keeps the old entry" php/object-cache-js.php $PHP 'a set under x-oc-off drops the stored entry' \
  "		\$this->drop_stored( \$key, \$group );
		return \$this->put(" "		return \$this->put("
mutant "a delete under x-oc-off keeps the old entry" php/object-cache-js.php $PHP 'a delete under x-oc-off reaches the store' \
  "if ( \$this->stores( \$group ) ) { // #4027" "if ( \$this->persistent( \$group ) ) { // #4027"
mutant "a delete under x-oc-off misses the versioned key" php/object-cache-js.php tests/object-cache-options-versions-test.php 'a delete of a versioned group under x-oc-off' \
  "\$this->version_gate( \$group, true );
		\$had" "\$this->version_gate( \$group );
		\$had"

# SM-22: the number of Redis reads in one request is not bounded (PHP sets the key count).
mutant "Redis reads have no call bound" index/object-cache.mjs $NS 'the reads of one request are bounded by a call count' \
  "(oc.redisReads || 0) >= REDIS_READS_PER_REQUEST || " ""
# SM-22: the read time of one request is not bounded (a slow Redis costs N x the timeout).
mutant "Redis reads have no time budget" index/object-cache.mjs $NS 'a slow Redis spends at most the read time budget' \
  "|| (oc.redisReadMs || 0) >= REDIS_READ_BUDGET_MS" ""
# SM-22: the read bound is not reset for the next request.
mutant "the read bound is never reset" index/object-cache.mjs $NS 'the reads of one request are bounded by a call count' \
  "oc.redisReads = 0; oc.redisReadMs = 0; }" "}"
# The failure flag gates sets and deletes too (a deleted value would stay readable elsewhere until its TTL).
mutant "the failure flag also gates sets and deletes" index/object-cache.mjs $NS 'after one failure no more Redis call in that request' \
  "let t0 = 0;" "let t0 = 0; if (oc.redisDown) return undefined;"
# SM-18: the own-key check is gone from l2Get.
mutant "l2Get has no own-key check" index/object-cache.mjs $NS 'a get whose key is not of the env at the store call never reaches the store' \
  "if (b === null || !ocOwnKey(env, key)) return null;" "if (b === null) return null;"
# SM-18: the own-key check is gone from l2Put.
mutant "l2Put has no own-key check" index/object-cache.mjs $NS 'a set whose key is not of the env at the store call never reaches the store' \
  "if (b === null || !ocOwnKey(env, key)) return;" "if (b === null) return;"
# SM-18: the own-key check is gone from l2Del.
mutant "l2Del has no own-key check" index/object-cache.mjs $NS 'a del whose key is not of the env at the store call never reaches the store' \
  "if (!ocOwnKey(env, key) || b === null) return;" "if (b === null) return;"
# The reply body is read whole before it is parsed.
mutant "the reply body is not capped" index/redis-object-cache.mjs $NS 'a reply body over the cap is cut off while it is read' \
  "JSON.parse(await readCapped(response))" "JSON.parse(await response.text())"
# N6: a fractional TTL reaches HSETEX EX and the KV put.
mutant "a fractional TTL is not floored" index/object-cache.mjs $NS 'a fractional TTL is floored' \
  "Math.floor(ttlS > 0 ? ttlS : 0)" "(ttlS > 0 ? ttlS : 0)"

# #1595: a refused oversize set keeps the old value in the isolate's memory.
mutant "a refused set keeps the old value" index/object-cache.mjs tests/object-cache.test.mjs 'an oversized replacement invalidates the old value' \
  "objectCacheDrop(op.k, oc);" ""

echo "mutants failed: $fails"
[ "$fails" -eq 0 ]
