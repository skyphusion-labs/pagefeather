#!/bin/bash
# #2180: destroy.sh removes the buckets a deploy that failed part way left behind, offline.
#   deploy/tests/destroy-partial-test.sh [another destroy.sh]
# The fi1211 stranger run: a c1 deploy stopped on a token permission after Terraform had made both buckets. The state held
# resources and NO outputs, so destroy.sh stopped at its name check and the 2 buckets stayed. Now the state itself is read.
# Stand-ins: a terraform that answers from a state file (no provider, no account), and a small API for the Worker and bucket reads.
# Cases:
#   A partial state (2 buckets named for the site, a password), destroy works, API 404: exit 0, destroy ran with teardown, workspace deleted
#   B destroy fails and the buckets read 200: exit 1, each bucket NAMED as left behind, workspace kept
#   C destroy "works" but one bucket still reads 200: exit 1, that bucket named
#   D the state holds a resource that is not a bucket, a password or the token: refused, zero destroy
#   E a bucket named for another site: refused, zero destroy
#   F a Worker named for the site exists: refused, zero destroy
#   G a state WITH outputs and another name: the old name check still refuses (the new path is not entered)
#   H some outputs (name included), buckets and a password: the partial path
#   I some outputs and a D1 database: refused, the message lists what the state holds
#   J some outputs and another name: the name is refused first
#   K some outputs and another account: refused
#   MUTANT the new branch removed: A goes red (the buckets stay and it exits 1)
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
SRC=$(cd "$HERE/.." && pwd)
DESTROY=${1:-$SRC/destroy.sh}
T=$(mktemp -d "${TMPDIR:-/tmp}/destroy-partial.XXXXXX")
APIPID=""
trap '[ -z "$APIPID" ] || kill "$APIPID" 2>/dev/null; rm -rf "${T:?}"' EXIT
mkdir -p "$T/bin" "$T/api" "$T/state"
mk_tree() { # mk_tree <dir> <destroy.sh>
  mkdir -p "$1/deploy/terraform" "$1/deploy/lib" "$1/runtime"
  cp "$2" "$1/deploy/destroy.sh"; chmod +x "$1/deploy/destroy.sh"; cp "$SRC/tf-backend.sh" "$1/deploy/"
  cp "$SRC/lib/gone-wait.sh" "$SRC/lib/site-name.sh" "$SRC/lib/tf-init.sh" "$SRC/lib/retry.sh" "$SRC/lib/cf-api.sh" "$SRC/lib/cf_retry.py" "$SRC/lib/custom-domain.sh" "$1/deploy/lib/"
  cp -R "$SRC/variants" "$1/deploy/"
}
mk_tree "$T/ok" "$DESTROY"
# The stand-in terraform. $STATE_FILE is the state JSON; "outputs" present means the apply finished.
cat > "$T/bin/terraform" <<'SH'
#!/bin/bash
echo "$*" >> "$TF_LOG"
case "$1" in
  init) exit 0 ;;
  workspace) case "$2" in select|new|delete|list) [ "$2" != list ] || printf '* default\n  %s\n' "$NAME"; exit 0 ;; esac ;;
  output) python3 -I - "$STATE_FILE" "${@: -1}" <<'PY'
import json, sys
# As Terraform 1.17.3 answers "output -raw x": a state with no outputs at all gives exit 0 and prints nothing.
o = json.load(open(sys.argv[1])).get("outputs", {})
if not o:
    sys.exit(0)
if sys.argv[2] not in o:
    print('Error: Output "%s" not found' % sys.argv[2], file=sys.stderr); sys.exit(1)
print(o[sys.argv[2]]["value"], end="")
PY
  exit $? ;;
  state) [ "$2" = pull ] && { cat "$STATE_FILE"; exit 0; } ;;
  destroy) [ "${TF_DESTROY_RC:-0}" = 0 ] || { echo "Error: R2 refused the delete (bucket not empty)" >&2; exit 1; }
    python3 -I - "$STATE_FILE" <<'PY'
import json, sys
s = json.load(open(sys.argv[1])); s["resources"] = []; json.dump(s, open(sys.argv[1], "w"))
PY
    exit 0 ;;
esac
echo "stand-in terraform: $* is not expected" >&2; exit 9
SH
chmod +x "$T/bin/terraform"
cat > "$T/fake-api.py" <<'PY'
import http.server, os, sys
root = sys.argv[2]
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        if "/workers/domains" in self.path:
            body = b'{"success":true,"result":[]}'
            self.send_response(200); self.send_header("content-length", str(len(body))); self.end_headers(); self.wfile.write(body); return
        name = self.path.split("?")[0].rstrip("/").rsplit("/", 1)[-1]
        f = os.path.join(root, name)
        code = int(open(f).read().strip()) if os.path.exists(f) else 404
        self.send_response(code); self.send_header("content-length", "2"); self.end_headers(); self.wfile.write(b"{}")
srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
open(sys.argv[1], "w").write(str(srv.server_address[1])); srv.serve_forever()
PY
python3 -I "$T/fake-api.py" "$T/api.port" "$T/api" & APIPID=$!
for _ in $(seq 1 50); do [ -s "$T/api.port" ] && break; sleep 0.1; done
export CF_API="http://127.0.0.1:$(cat "$T/api.port")" PATH="$T/bin:$PATH" CLOUDFLARE_API_TOKEN=test ACCOUNT_ID=00000000000000000000000000000000
export GONE_WAIT_S=2 GONE_POLL_S=0.2 WR=/bin/true TF_LOG="$T/tf.log"
unset DEPLOY_STATE
fails=0
check() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: got [$2], want [$3]"; fails=$((fails + 1)); fi; }
# state <file> <name> <resource rows: "type:bucketname" ...> [with-outputs | partial] [skip:<output> ...]
#   with-outputs: every output that destroy.sh needs. partial: only name, variant, account_id and location.
mkstate() { python3 -I - "$@" <<'PY'
import json, sys
f, name, args = sys.argv[1], sys.argv[2], sys.argv[3:]
rows = [r for r in args if r not in ("with-outputs", "partial")]
res = []
for r in rows:
    t, _, n = r.partition(":")
    res.append({"mode": "managed", "type": t, "name": "x", "instances": [{"attributes": {"name": n} if n else {}}]})
o = {}
if "partial" in args or "with-outputs" in args:
    o = {"name": name, "variant": "c1", "account_id": "0" * 32, "location": "enam"}
if "with-outputs" in args:
    o.update(media_bucket=name + "-media", r2_endpoint="e", replica_bucket=name + "-db", litestream_access_key_id="i", litestream_secret_access_key="made-value")
json.dump({"version": 4, "resources": res, "outputs": {k: {"value": v} for k, v in o.items()}}, open(f, "w"))
PY
}
run() { # run <tree> <name>: OUT, RC, and the terraform log
  : > "$TF_LOG"; set +e
  OUT=$(cd "$1" && NAME=$2 STATE_FILE="$T/state/$2.json" "$1/deploy/destroy.sh" 2>&1); RC=$?
  set -e
}
destroys() { grep -c '^destroy' "$TF_LOG" || true; }
BK=cloudflare_r2_bucket

mkstate "$T/state/site-a.json" site-a "$BK:site-a-db" "$BK:site-a-media" random_password:
run "$T/ok" site-a
check "A: a failed deploy (buckets, no outputs): exit 0 (rc $RC)" "$RC" "0"
check "A: ...terraform destroy ran once, with teardown=true" "$(destroys):$(grep -c 'destroy.*-var teardown=true' "$TF_LOG")" "1:1"
check "A: ...each bucket is read back gone" "$(printf '%s' "$OUT" | grep -c 'is gone (API: 404)')" "2"
check "A: ...the workspace is deleted" "$(grep -c '^workspace delete site-a' "$TF_LOG")" "1"

mkstate "$T/state/site-b.json" site-b "$BK:site-b-db" "$BK:site-b-media"
echo 200 > "$T/api/site-b-db"; echo 200 > "$T/api/site-b-media"
TF_DESTROY_RC=1 run "$T/ok" site-b
check "B: destroy fails: exit 1 (rc $RC)" "$RC" "1"
check "B: ...both buckets are NAMED as left behind" "$(printf '%s' "$OUT" | grep -c 'LEFT BEHIND: bucket site-b-\(db\|media\)')" "2"
check "B: ...the workspace is kept, and it does not say removed" "$(grep -c '^workspace delete' "$TF_LOG"):$(printf '%s' "$OUT" | grep -c 'is removed')" "0:0"
rm -f "$T/api/site-b-db" "$T/api/site-b-media"

mkstate "$T/state/site-c.json" site-c "$BK:site-c-db" "$BK:site-c-media"
echo 200 > "$T/api/site-c-media"
run "$T/ok" site-c
check "C: destroy says ok but a bucket still reads 200: exit 1, that bucket named, the other not (rc $RC)" "$RC:$(printf '%s' "$OUT" | grep -c 'LEFT BEHIND: bucket site-c-media'):$(printf '%s' "$OUT" | grep -c 'LEFT BEHIND: bucket site-c-db')" "1:1:0"
rm -f "$T/api/site-c-media"

mkstate "$T/state/site-d.json" site-d "$BK:site-d-db" cloudflare_d1_database:wp
run "$T/ok" site-d
check "D: a resource that is not a bucket, password or token: refused, zero destroy (rc $RC, destroys $(destroys))" "$RC:$(destroys):$(printf '%s' "$OUT" | grep -c 'not recognised')" "1:0:1"

mkstate "$T/state/site-e.json" site-e "$BK:other-site-db"
run "$T/ok" site-e
check "E: a bucket named for another site: refused, zero destroy (rc $RC, destroys $(destroys))" "$RC:$(destroys)" "1:0"

mkstate "$T/state/site-f.json" site-f "$BK:site-f-db" "$BK:site-f-media"
echo 200 > "$T/api/site-f"
run "$T/ok" site-f
check "F: a Worker named for the site exists: refused, zero destroy (rc $RC, destroys $(destroys))" "$RC:$(destroys):$(printf '%s' "$OUT" | grep -c 'a Worker named site-f exists')" "1:0:1"
rm -f "$T/api/site-f"

mkstate "$T/state/site-g.json" other-name "$BK:site-g-db" with-outputs
run "$T/ok" site-g
check "G: a state with outputs and another name: the old name check refuses (rc $RC, destroys $(destroys))" "$RC:$(destroys):$(printf '%s' "$OUT" | grep -c "says name='other-name': refusing")" "1:0:1"

# #5260: a failed apply can write some outputs (name included) and not others.
mkstate "$T/state/site-h.json" site-h "$BK:site-h-db" "$BK:site-h-media" random_password: partial
run "$T/ok" site-h
check "H: some outputs, name included (rc $RC): the partial path, destroy once with teardown" "$RC:$(destroys):$(grep -c 'destroy.*-var teardown=true' "$TF_LOG")" "0:1:1"

mkstate "$T/state/site-i.json" site-i "$BK:site-i-media" cloudflare_d1_database:site-i-db partial
run "$T/ok" site-i
check "I: some outputs and a D1 database: refused, zero destroy (rc $RC)" "$RC:$(destroys)" "1:0"
check "I: ...the message names the missing outputs and what the state lists" "$(printf '%s' "$OUT" | grep -c 'no output: .*media_bucket'):$(printf '%s' "$OUT" | grep -c '(site-i-media)'):$(printf '%s' "$OUT" | grep -c '(site-i-db)')" "1:1:1"

mkstate "$T/state/site-j.json" other-name "$BK:site-j-db" partial
run "$T/ok" site-j
check "J: some outputs and another name: the name is refused first (rc $RC, destroys $(destroys))" "$RC:$(destroys):$(printf '%s' "$OUT" | grep -c "says name='other-name': refusing")" "1:0:1"

mkstate "$T/state/site-k.json" site-k "$BK:site-k-db" partial
: > "$TF_LOG"; set +e; OUT=$(NAME=site-k ACCOUNT_ID=11111111111111111111111111111111 STATE_FILE="$T/state/site-k.json" "$T/ok/deploy/destroy.sh" 2>&1); RC=$?; set -e
check "K: some outputs and another account: refused, zero destroy (rc $RC, destroys $(destroys))" "$RC:$(destroys):$(printf '%s' "$OUT" | grep -c 'is not the account of site-k')" "1:0:1"

# MUTANT: the new branch removed. A must go red: exit 1, the buckets stay.
mk_tree "$T/mut" "$DESTROY"
python3 -I - "$T/mut/deploy/destroy.sh" <<'PY'
import sys
s = open(sys.argv[1]).read()
old = 'if [ -n "$ST_MISSING" ]; then'
if s.count(old) != 1:
    print("the text to mutate is not in destroy.sh"); sys.exit(1)
open(sys.argv[1], "w").write(s.replace(old, "if false; then"))
PY
mkstate "$T/state/site-a.json" site-a "$BK:site-a-db" "$BK:site-a-media" random_password:
run "$T/mut" site-a
check "MUTANT the new branch removed: the old refusal comes back, the buckets stay (rc $RC, destroys $(destroys)), so case A goes red" "$RC:$(destroys)" "1:0"

echo "$fails failing check(s)"
exit "$fails"
