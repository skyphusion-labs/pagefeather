#!/bin/bash
# Mutation run of the pagefeather#2053 checks. Each check is broken in a COPY of deploy/provision and deploy/onboard, the copy is
# proved to differ from the original (the edit LOADED: the old text occurs once, the copy is not equal), and data-teardown-test.mjs
# run against the copy (PF_SRC) must go RED. The original is run before and must be green. Exit 0 only when every mutant is killed.
#   deploy/provision/tests/data-teardown-mutations.sh
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
DEPLOY=$(cd "$HERE/../.." && pwd)
T=$(mktemp -d "${TMPDIR:-/tmp}/data-teardown-mut.XXXXXX")
trap 'rm -rf "$T"' EXIT
node "$HERE/data-teardown-test.mjs" > "$T/before" 2>&1 || { echo "FAIL the original is not green before the mutations"; tail -3 "$T/before"; exit 1; }
echo "PASS the original is green before the mutations"
# The control: an UNMUTATED copy must be green too, or every red below would be a broken copy, not a killed check.
c=$T/control; mkdir -p "$c"; cp -R "$DEPLOY/provision" "$c/provision" && cp -R "$DEPLOY/onboard" "$c/onboard" && cp -R "$DEPLOY/release" "$c/release"
PF_SRC=$c node "$HERE/data-teardown-test.mjs" > "$T/control.out" 2>&1 || { echo "FAIL the unmutated copy is not green (the copy is broken)"; tail -3 "$T/control.out"; exit 1; }
echo "PASS the unmutated copy is green (the harness loads what it runs)"
bad=0; n=0
mutate() { # <name> <file under provision/> <old> <new>
  n=$((n + 1))
  local d=$T/m$n
  mkdir -p "$d"
  cp -R "$DEPLOY/provision" "$d/provision" && cp -R "$DEPLOY/onboard" "$d/onboard" && cp -R "$DEPLOY/release" "$d/release"
  python3 -I - "$d/provision/$2" "$3" "$4" << 'PY' || { echo "FAIL $1: the mutation did not apply (the text to break is not in $2 once)"; bad=$((bad + 1)); return; }
import sys
f, old, new = sys.argv[1:4]
s = open(f).read()
if s.count(old) != 1:
    raise SystemExit(1)
open(f, "w").write(s.replace(old, new))
PY
  if cmp -s "$DEPLOY/provision/$2" "$d/provision/$2"; then echo "FAIL $1: the copy equals the original"; bad=$((bad + 1)); return; fi
  PF_SRC=$d node "$HERE/data-teardown-test.mjs" > "$T/out.$n" 2>&1
  if [ $? != 0 ]; then echo "PASS $1: red ($(grep -c '^FAIL' "$T/out.$n") case(s) failed)"; else echo "FAIL $1: the suite stayed GREEN on the mutant"; bad=$((bad + 1)); fi
}
D=data-teardown.mjs
mutate "the feature off: remove sends no Hyperdrive DELETE and makes no PlanetScale call (main's behaviour)" cli.mjs "if (parsed.deleteData && !parsed.keepDatabase) {" "if (false) {"
mutate "--keep-database is ignored" cli.mjs "if (parsed.deleteData && !parsed.keepDatabase) {" "if (parsed.deleteData) {"
mutate "the config name must equal the site name" $D "if (cfg.name !== name) throw" "if (false) throw"
mutate "the config database must equal the site name" $D "if (o.database !== name) throw" "if (false) throw"
mutate "the config must be MySQL with a host, database and user" $D "if (o.scheme !== 'mysql' || " "if (false || "
mutate "a non-PlanetScale host is kept, not treated as PlanetScale" $D "if (!o.host.endsWith(PS_HOST_SUFFIX)) {" "if (false) {"
mutate "one Hyperdrive binding only" $D "if (hds.length > 1) throw" "if (false) throw"
mutate "the binding id must be 32 hex" $D "if (typeof id !== 'string' || !HD_ID_RE.test(id)) throw" "if (false) throw"
mutate "the Hyperdrive config must be readable" $D "if (!g.ok || !g.result || typeof g.result !== 'object') throw" "if (false) throw"
mutate "the config list must be readable" $D "if (!list.ok || !Array.isArray(list.result)) throw" "if (false) throw"
mutate "a second page of configs is a refusal" $D "ri.total_pages > 1) throw" "ri.total_pages > 1000) throw"
mutate "another config on the same database is a refusal (folded: @replica, case)" $D "foldDb(oo.database) === name &&" "oo.database === name &&"
mutate "another config on the same database is a refusal (any)" $D "if (typeof oo.database === 'string' && foldDb(oo.database) === name && typeof oo.host === 'string' && oo.host.endsWith(PS_HOST_SUFFIX)) throw" "if (false) throw"
mutate "another config whose login is a password of this database is a refusal" $D "const shared = otherUsers.find((u) => mine.has(u.user));" "const shared = undefined;"
mutate "the login compare is case folded" $D "const foldUser = (u) => String(u).toLowerCase();" "const foldUser = (u) => String(u);"
mutate "the database name fold cuts the @ suffix" $D "String(d).split('@')[0].toLowerCase()" "String(d).toLowerCase()"
mutate "another site code that binds the config is a refusal (the script list is read)" $D "for (const other of ids) {" "for (const other of []) {"
mutate "the site's own script is skipped in that scan" $D "if (other === script) continue;" ""
mutate "the password must carry the onboard name" $D "x.username === user && x.name === pwName && isLive(x)" "x.username === user && isLive(x)"
mutate "the password must be the config's user" $D "x.username === user && x.name === pwName" "x.name === pwName"
mutate "a deleted password does not count" $D "(x.deleted_at === null || x.deleted_at === undefined) && x.expired" "x.expired"
mutate "an expired password does not count" $D "&& x.expired !== true;" ";"
mutate "an unlisted login is a refusal" $D "if (!hasMark(rows, o.user, pwName)) throw" "if (false) throw"
mutate "the database must be readable (positive control at plan time)" $D "if (read.status !== 200 || !read.body) {" "if (false) {"
mutate "the organization must be a plain name" $D "if (!PS_NAME_RE.test(cred.org)) throw" "if (false) throw"
mutate "a malformed token is refused" $D "if (cred.malformed.length) throw" "if (false) throw"
mutate "no credentials: the database is kept, not called" $D "if (cred.missing.length) {" "if (false) {"
mutate "a database with no id is kept" $D "if (!base.id) return" "if (false) return"
mutate "the confirmation by name is required" $D "if (yes !== true) return" "if (false) return"
mutate "DELETE_DATABASE must equal the name" $D "return env.DELETE_DATABASE === db;" "return true;"
mutate "the site code must be gone before the Hyperdrive delete" $D "if (stillThere) {" "if (false) {"
mutate "a Hyperdrive config that still reads present is not 'gone'" $D "if (g.status === 404) hdGone = true; else if (i < 5) await sleep(wait / 2);" "hdGone = true;"
mutate "the database waits for the Hyperdrive config to be gone" $D "if (!hdGone) { keepDb(" "if (false) { keepDb("
mutate "the positive control just before the delete" $D "if (before.status !== 200) {" "if (false) {"
mutate "the same database id is required just before the delete" $D "if (!db.id || !before.body || before.body.id !== db.id) {" "if (false) {"
mutate "the login is re-read just before the delete" $D "if (!hasMark(rows, db.user, db.pwName)) {" "if (false) {"
mutate "a delete answer that is not 2xx is reported" $D "if (del.status < 200 || del.status >= 300) {" "if (false) {"
mutate "the database read-back needs a 404" $D "if (after.status === 404) {" "if (true) {"
mutate "PS_GONE_TRIES is a bounded positive integer" $D "const tries = posInt(env.PS_GONE_TRIES, 12, 100);" "const tries = Number(env.PS_GONE_TRIES === undefined ? 12 : env.PS_GONE_TRIES);"
mutate "a sent delete that is not read back says SENT" $D "it may still be deleting\`, false)" "it may still be deleting\`, true)"
mutate "a failed read-back request calls a sent delete kept" $D "else reportUnconfirmed(detail);" "else keepDb(detail);"
mutate "a failed removal drops the database already reported unknown" $D 'const out = [...(plan?.preLeft || [])];' 'const out = [];'
mutate "a shared binding on page two is missed" $D 'if (r.result.length < 100) return out;' 'return out;'
mutate "a config that is already gone reports the database of unknown state" cli.mjs "dataLeft = [...dataPlan.preLeft, ...t.leftBehind];" "dataLeft = t.leftBehind;"
mutate "what is left is printed before any read-back that can throw" cli.mjs "for (const l of leftLines(dataLeft)) out(l); // before" "// before"
mutate "a read-back that is not yet gone still reports what is left (exit 3)" cli.mjs "if (dataLeft.length) throw dataPartial(\`\${m} ALSO:\`, dataLeft);" ""
mutate "a removal that throws part way still names the config and the database" cli.mjs "if (!items.length) throw removalPartial(parsed.name, e, out);" "throw removalPartial(parsed.name, e, out);"
mutate "PlanetScale redirects are never followed" $D "redirect: 'manual'" "redirect: 'follow'"
mutate "the token goes out as id:token" $D "authorization: \`\${cred.id}:\${cred.token}\`" "authorization: cred.token"
mutate "six full namespace pages must refuse" $D "throw new Error('too many');" "return out;"
mutate "an unacknowledged delete reports the unknown outcome" $D 'deleteAttempted = true;' 'deleteAttempted = false;'
echo "$n mutants, $bad not killed"
[ "$bad" = 0 ]
