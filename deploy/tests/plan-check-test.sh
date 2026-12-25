#!/bin/bash
# #2197: deploy.sh VARIANT=a refuses a Workers Free account before Terraform and any build.
# The real deploy.sh runs against a stub Cloudflare API on loopback (PF_CF_API_BASE; cf_curl allows loopback only) and stub
# terraform, wrangler, npm and npx that log every call and exit 97. No account, no token of value.
#   deploy/tests/plan-check-test.sh
# Scenarios: Free (100328), Paid (accepted, deleted, read back 404), Paid with a failed delete, Paid whose delete is
# answered but the Worker still reads back, another error, an answer that is not JSON, and no connection.
# Temp-file hygiene: after the Paid, signal and failure scenarios no pf-cfapi.* dir and no file holding the test token may
# stay under the run's TMPDIR, and a TERM during one cf_curl call must leave none either. The shebang of deploy/deploy.sh
# is /bin/bash, which is 3.2.57 on macOS; bash 3.2 does not run the EXIT trap of a subshell started from inside an EXIT
# trap, nor after a signal. LIMIT: CI runs bash 5 on ubuntu, so the bash 3.2 behaviour is PROVEN only by a run on a Mac with
# /bin/bash (run this file as: /bin/bash deploy/tests/plan-check-test.sh). deploy.sh and the cf_curl case run under "$BASH",
# the same bash that runs this file, never the first bash on PATH (on a Mac with Homebrew that is bash 5). Without the fix
# these cases were measured red under /bin/bash 3.2.57.
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd); ROOT=$(cd "$HERE/../.." && pwd)
T=$(mktemp -d "${TMPDIR:-/tmp}/plan-check-test.XXXXXX"); trap '[ -z "${SRV:-}" ] || kill "$SRV" 2>/dev/null; rm -rf "${T:?}"' EXIT
fails=0
ok() { if [ "$2" = 1 ]; then echo "  ok   $1"; else echo "  FAIL $1"; fails=$((fails + 1)); fi; }
mkdir -p "$T/bin"
for c in terraform wrangler npm npx; do
  printf '#!/bin/bash\necho "%s $* api_lines=$(wc -l < "%s/api.log" 2>/dev/null | tr -d " ")" >> "%s/calls"\nexit 97\n' "$c" "$T" "$T" > "$T/bin/$c"; chmod +x "$T/bin/$c"
done
# The stub API. SCEN picks the answers; every request is logged as "METHOD path". A probe name is remembered once PUT.
cat > "$T/api.py" <<'PY'
import http.server, os, sys, time
scen, log = os.environ["SCEN"], os.environ["LOG"]
state = {"made": False, "gone": False, "gets": 0}
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def send(self, code, body, ctype="application/json"):
        b = body.encode(); self.send_response(code); self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(b))); self.end_headers(); self.wfile.write(b)
    def rec(self):
        n = int(self.headers.get("Content-Length") or 0); data = self.rfile.read(n) if n else b""
        open(log, "a").write("%s %s\n" % (self.command, self.path.split("?")[0]))
        if self.command == "PUT":
            open(log + ".put", "ab").write(data)
        return data
    def do_PUT(self):
        self.rec()
        if scen == "slowput": time.sleep(3); self.send(200, '{"success":true,"errors":[],"result":{"id":"x"}}'); return
        if scen == "longcode": self.send(400, '{"success":false,"errors":[{"code":1003281,"message":"a longer code that holds the digits"}],"result":null}')
        elif scen == "free": self.send(400, '{"success":false,"errors":[{"code":100328,"message":"CPU limits are not supported for the Free plan"}],"result":null}')
        elif scen == "other": self.send(403, '{"success":false,"errors":[{"code":10000,"message":"Authentication error"}]}')
        elif scen == "html": self.send(200, "<html>proxy</html>", "text/html")
        else: state["made"] = True; self.send(200, '{"success":true,"errors":[],"result":{"id":"x"}}')
    def do_DELETE(self):
        self.rec()
        if scen == "slowdel": time.sleep(3)
        if scen == "delfail": self.send(400, '{"success":false,"errors":[{"code":10000,"message":"nope"}]}')
        else: state["gone"] = True; self.send(200, '{"success":true,"errors":[],"result":null}')
    def do_GET(self):
        self.rec()
        if state["gone"]: state["gets"] += 1
        if scen == "stuck" or not state["gone"] or (scen == "lag" and state["gets"] <= 2): self.send(200, '{"success":true,"errors":[],"result":{}}')
        else: self.send(404, '{"success":false,"errors":[{"code":10007,"message":"not found"}]}')
http.server.ThreadingHTTPServer(("127.0.0.1", int(sys.argv[1])), H).serve_forever()
PY
# Signal driver: runs argv in its own process group. For a plan probe, wait until the stub sees the
# request that should be in flight. The standalone cf_curl cases use a slow curl stub.
cat > "$T/drv.py" <<'DRV'
import os, pathlib, signal, subprocess, sys, time

sig = getattr(signal, sys.argv[1])
p = subprocess.Popen(sys.argv[2:], start_new_session=True)
method = os.environ.get("SIGNAL_METHOD")
if method:
    log = pathlib.Path(os.environ["SIGNAL_API_LOG"])
    until = time.monotonic() + 10
    while not (log.exists() and any(row.startswith(method + " ") for row in log.read_text().splitlines())):
        if p.poll() is not None or time.monotonic() >= until:
            if p.poll() is None:
                os.killpg(p.pid, signal.SIGKILL)
                p.wait()
            sys.exit("signal driver did not see " + method)
        time.sleep(0.05)
else:
    time.sleep(1)
os.killpg(p.pid, sig)
p.wait()
DRV
# deploy.sh VARIANT=a must get past every local check to the plan check: npm engine (no fetch), an external MySQL host.
run() { # run <scenario> [port override] ; sets rc, $T/out, $T/calls, $T/api.log
  local scen=$1 port=${2:-} signal_method=
  case "$scen" in slowput) signal_method=PUT ;; slowdel) signal_method=DELETE ;; esac
  rm -f "$T/calls" "$T/api.log" "$T/api.log.put"; : > "$T/out"; rm -rf "$T"/pf-cfapi.* "$T"/pf-plancheck.*
  if [ -z "$port" ]; then
    port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
    SCEN=$scen LOG="$T/api.log" python3 "$T/api.py" "$port" & SRV=$!
    for _ in 1 2 3 4 5 6 7 8 9 10; do python3 -c 'import socket,sys; socket.create_connection(("127.0.0.1",int(sys.argv[1])),1)' "$port" 2>/dev/null && break; sleep 0.3; done
  fi
  rm -f "$T/bin/od"; [ -z "${ODFAIL:-}" ] || { printf '#!/bin/bash\nexit 1\n' > "$T/bin/od"; chmod +x "$T/bin/od"; }
  ( cd "$ROOT" && SIGNAL_METHOD="$signal_method" SIGNAL_API_LOG="$T/api.log" ${SIG:+python3 "$T/drv.py" $SIG} env -i HOME="$T" PATH="$T/bin:$PATH" TMPDIR="$T" GONE_WAIT_S=${GW:-2} GONE_POLL_S=0.3 CLOUDFLARE_API_TOKEN=test-token ACCOUNT_ID=acct0000 NAME=plancheck \
      VARIANT=a ${DBENV-MYSQL=external MYSQL_HOST=db.example.com MYSQL_USER=u MYSQL_PASSWORD=p MYSQL_DATABASE=d PLACEMENT=smart} PHP_ENGINE=npm \
      PF_CF_API_BASE="http://127.0.0.1:$port" CF_RETRY_BASE_S=0 CF_RETRY_TRIES=2 ${XENV:-} \
      "$BASH" deploy/deploy.sh ) > "$T/out" 2>&1; rc=$?
  [ -z "${SIG:-}" ] || return 0 # the signalled run leaves an orphaned cleanup that still needs the stub; stopsrv ends it
  if [ -n "${SRV:-}" ]; then kill "$SRV" 2>/dev/null; wait "$SRV" 2>/dev/null; SRV=; fi
}
stopsrv() { [ -z "${SRV:-}" ] || { kill "$SRV" 2>/dev/null; wait "$SRV" 2>/dev/null; SRV=; }; }
calls() { [ -s "$T/calls" ] && cat "$T/calls" || true; }
has() { grep -q -- "$1" "$T/out" && echo 1 || echo 0; }
alog() { [ -f "$T/api.log" ] && cat "$T/api.log" || true; }
# Sets LEFT to the pf-cfapi.* and pf-plancheck.* dirs and the files holding the test token under the run's TMPDIR ($T).
LEFT=""
leftovers() { LEFT=$( { find "$T" \( -name 'pf-cfapi.*' -o -name 'pf-plancheck.*' \) 2>/dev/null; grep -rl -- test-token "$T" 2>/dev/null; } | sed "s#^$T/##" | sort -u | tr '\n' ' '); }
nolefts() { leftovers; ok "$1: no pf-cfapi dir and no file with the test token left under TMPDIR [${LEFT:-none}]" "$([ -z "$LEFT" ] && echo 1 || echo 0)"; }

run free
ok "FREE: exit 2 (rc $rc)" "$([ $rc = 2 ] && echo 1 || echo 0)"
ok "FREE: names Workers Free, code 100328 and VARIANT=b-dosql" "$([ "$(has 'this account is on Workers Free')$(has 100328)$(has 'VARIANT=b-dosql')" = 111 ] && echo 1 || echo 0)"
ok "FREE: terraform, wrangler, npm and npx were never called" "$([ -z "$(calls)" ] && echo 1 || echo 0)"
ok "FREE: one PUT, no DELETE (nothing was made, nothing to delete)" "$([ "$(alog | grep -c '^PUT')" = 1 ] && ! alog | grep -q '^DELETE' && echo 1 || echo 0)"
ok "FREE: the plan check line says Free refuses the probe, Paid makes and deletes it (#4672)" "$(grep -qx 'plan check (#2197): is this account on Workers Paid? One probe upload, pf-plancheck-[0-9a-f]\{12\}\. Workers Free refuses it; on Workers Paid it is made and deleted at once\.' "$T/out" && echo 1 || echo 0)"
ok "FREE: the probe carried limits.cpu_ms from render-conf.sh and a pf-plancheck- name" "$(grep -aq '"cpu_ms":30000' "$T/api.log.put" && alog | grep -q 'scripts/pf-plancheck-[0-9a-f]\{12\}$' && echo 1 || echo 0)"
ok "FREE: no data-plane stop message (left_behind stays silent)" "$(! grep -q 'AFTER Terraform' "$T/out" && echo 1 || echo 0)"
nolefts FREE

run paid
ok "PAID: the probe is deleted and read back 404, then the deploy goes on to Terraform (stub exit 97)" "$([ "$(alog | sed -n 1p | cut -d' ' -f1)$(alog | sed -n 2p | cut -d' ' -f1)$(alog | sed -n 3p | cut -d' ' -f1)" = PUTDELETEGET ] && calls | grep -q '^terraform' && echo 1 || echo 0)"
ok "PAID: Terraform's first call saw all 3 probe requests (PUT, DELETE, GET) already made" "$(calls | head -1 | grep -q 'api_lines=3' && echo 1 || echo 0)"
nolefts PAID

# MUST 1 (ernst RV-2206): a signal during the upload, which Cloudflare accepts and answers late, must still delete and read back
# the probe. The signal goes to the whole process group; deploy.sh dies at once and the probe subshell finishes the cleanup.
settle() { for _ in $(seq 1 40); do alog | grep -q '^GET' && return 0; sleep 0.25; done; return 1; }
for sg in TERM INT HUP QUIT; do
  SIG=SIG$sg; run slowput; SIG=; settle; sleep 0.5; stopsrv
  pth=$(alog | sed -n 's/^PUT //p' | head -1)
  nolefts "SIGNAL $sg during a slow accepted PUT"
  ok "SIGNAL $sg during a slow accepted PUT: the stub saw DELETE and GET for the same probe name" "$([ -n "$pth" ] && alog | grep -qx "DELETE $pth" && alog | grep -qx "GET $pth" && echo 1 || echo 0)"
done
# SHOULD 2: a signal DURING the cleanup (the delete is slow) must not cut it short: the GET read-back still happens.
SIG=SIGTERM; run slowdel; SIG=; settle; sleep 0.5; stopsrv
ok "SIGNAL TERM during the DELETE: the cleanup ignores it and still reads the probe back (GET)" "$(alog | grep -q '^DELETE' && alog | grep -q '^GET' && echo 1 || echo 0)"
nolefts "SIGNAL TERM during the DELETE"
# A TERM during one cf_curl call (curl is slow) must leave no pf-cfapi dir. The caller has its own EXIT trap, as plan-check.sh
# has; bash 3.2 then skips the EXIT trap of the cf_curl subshell on a signal.
mkdir -p "$T/slowbin"; printf '#!/bin/bash\nsleep 5\n' > "$T/slowbin/curl"; chmod +x "$T/slowbin/curl"
rm -rf "$T"/pf-cfapi.*
( cd "$ROOT" && python3 "$T/drv.py" SIGTERM env -i HOME="$T" PATH="$T/slowbin:$PATH" TMPDIR="$T" CLOUDFLARE_API_TOKEN=test-token \
    "$BASH" -c 'trap : EXIT; . deploy/lib/cf-api.sh; x=$(cf_curl -s https://api.cloudflare.com/client/v4/user)' ) > "$T/out" 2>&1
sleep 0.5
nolefts "SIGNAL TERM during one slow cf_curl call"
( cd "$ROOT" && python3 "$T/drv.py" SIGQUIT env -i HOME="$T" PATH="$T/slowbin:$PATH" TMPDIR="$T" CLOUDFLARE_API_TOKEN=test-token \
    "$BASH" -c 'trap : EXIT; . deploy/lib/cf-api.sh; x=$(cf_curl -s https://api.cloudflare.com/client/v4/user)' ) > "$T/out" 2>&1
sleep 0.5
nolefts "SIGNAL QUIT during one slow cf_curl call"
# The same with a TERM handler in the caller (ernst RV-2206c SHOULD 2): under bash 3.2 `trap -p` in a $( ) prints the
# caller's handler, which must not make cf_curl skip its own trap.
rm -rf "$T"/pf-cfapi.*
( cd "$ROOT" && python3 "$T/drv.py" SIGTERM env -i HOME="$T" PATH="$T/slowbin:$PATH" TMPDIR="$T" CLOUDFLARE_API_TOKEN=test-token \
    "$BASH" -c 'trap "exit 143" TERM; trap : EXIT; . deploy/lib/cf-api.sh; x=$(cf_curl -s https://api.cloudflare.com/client/v4/user)' ) > "$T/out" 2>&1
sleep 0.5
nolefts "SIGNAL TERM during one slow cf_curl call, caller has a TERM handler"
# Ctrl-C (SIGINT to the group) during `cf_curl ... || true` must still stop the caller (ernst RV-2206c MUST 1): cf_curl dies
# of the signal after its cleanup, it does not exit 130, which bash would read as handled.
( cd "$ROOT" && python3 "$T/drv.py" SIGINT env -i HOME="$T" PATH="$T/slowbin:$PATH" TMPDIR="$T" CLOUDFLARE_API_TOKEN=test-token \
    "$BASH" -c '. deploy/lib/cf-api.sh; cf_curl -s https://api.cloudflare.com/client/v4/user > /dev/null || true; echo CONTINUED' ) > "$T/out" 2>&1
sleep 0.5
ok "SIGNAL INT during cf_curl ... || true: the caller stops (no CONTINUED)" "$(! grep -q CONTINUED "$T/out" && echo 1 || echo 0)"
nolefts "SIGNAL INT during cf_curl ... || true"
# SHOULD 3: no random name (od fails) refuses before any request: a fixed path would be PUT over.
ODFAIL=1 run paid; ODFAIL=
ok "NO RANDOM NAME (od fails): refuses, rc 1, no API call (rc $rc)" "$([ $rc = 1 ] && [ "$(has 'random probe name')" = 1 ] && [ -z "$(alog)" ] && echo 1 || echo 0)"
# SHOULD 4: the code is matched exactly: 1003281 holds the digits of 100328 and is NOT Workers Free.
run longcode
ok "CODE 1003281 is not read as Workers Free: fail closed rc 1, no Free message, cleanup tried (rc $rc)" "$([ $rc = 1 ] && [ "$(has 'this account is on Workers Free')" = 0 ] && alog | grep -q '^DELETE' && echo 1 || echo 0)"
# Item 4: a read-back that answers 200 for a moment after the delete is read again, bounded, then passes.
GW=20 run lag
ok "LAG: two 200s after the delete, then 404: Paid still passes (3 or more GETs, then Terraform)" "$([ "$(alog | grep -c '^GET')" -ge 3 ] && calls | grep -q '^terraform' && echo 1 || echo 0)"
run delfail
ok "PAID, delete fails: exit 1, names the probe script, nothing else ran (rc $rc)" "$([ $rc = 1 ] && grep -q 'pf-plancheck-[0-9a-f]\{12\}' "$T/out" && grep -q 'by hand' "$T/out" && [ -z "$(calls)" ] && echo 1 || echo 0)"
nolefts "PAID, delete fails"
run stuck
ok "PAID, delete answered but the Worker still reads back: exit 1, names the probe, nothing else ran (rc $rc)" "$([ $rc = 1 ] && grep -q 'did not read back 404' "$T/out" && grep -q 'pf-plancheck-[0-9a-f]\{12\}' "$T/out" && [ -z "$(calls)" ] && echo 1 || echo 0)"
nolefts "PAID, delete stuck"
run other
ok "OTHER error (403, code 10000): fail closed, rc 1, HTTP and Cloudflare code named, nothing ran, cleanup attempted (rc $rc)" "$([ $rc = 1 ] && [ "$(has 'HTTP 403')$(has 10000)" = 11 ] && [ -z "$(calls)" ] && alog | grep -q '^DELETE' && echo 1 || echo 0)"
nolefts OTHER
run html
ok "UNREADABLE answer (200, not JSON): fail closed, rc 1, never read as Paid, nothing ran (rc $rc)" "$([ $rc = 1 ] && has unreadable | grep -q 1 && [ -z "$(calls)" ] && echo 1 || echo 0)"
dead=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')
run none "$dead"
ok "NO CONNECTION: fail closed, rc 1, nothing ran (rc $rc)" "$([ $rc = 1 ] && has 'could not tell' | grep -q 1 && [ -z "$(calls)" ] && echo 1 || echo 0)"
# Every LOCAL input refusal comes before the one network call: a missing input costs no round trip. (Free stub: if the plan
# check ran first, the refusal would be the Workers Free one and the stub log would hold a PUT.)
for case in "MYSQL_HOST=:MYSQL_HOST" "MYSQL_PASSWORD=:MYSQL_PASSWORD" "MYSQL=vultr VULTR_API_KEY=:VULTR_API_KEY" "MYSQL=vultr MYSQL_ZONE_ID= VULTR_API_KEY=k:MYSQL_ZONE_ID"; do
  XENV=${case%%:*}; want=${case##*:}; run free; XENV=
  ok "MISSING $want: exit 2, refuses with 'set $want', no API call, nothing ran (rc $rc)" "$([ $rc = 2 ] && grep -q "set $want" "$T/out" && [ -z "$(alog)" ] && [ -z "$(calls)" ] && ! grep -q 'this account is on Workers Free' "$T/out" && echo 1 || echo 0)"
done
for config in "aws wp.cluster-abc123.us-east-1.rds.amazonaws.com" "gcp 203.0.113.10"; do
  provider=${config%% *}; host=${config#* }
  XENV="HYPERDRIVE_PROVIDER=$provider MYSQL_HOST=$host MYSQL_CA_CERTIFICATE_ID=" run free
  ok "$provider needs a CA before the Paid plan probe" "$([ "$rc" = 2 ] && grep -q MYSQL_CA_CERTIFICATE_ID "$T/out" && [ -z "$(alog)" ] && echo 1 || echo 0)"
  XENV="HYPERDRIVE_PROVIDER=$provider MYSQL_HOST=$host MYSQL_CA_CERTIFICATE_ID=01234567-89ab-cdef-0123-456789abcdef" run free
  ok "$provider with a CA reaches the Paid plan probe" "$(alog | grep -q '^PUT' && grep -q 'this account is on Workers Free' "$T/out" && echo 1 || echo 0)"
done
XENV="MYSQL_HOST=wp.abc123.us-east-1.rds.amazonaws.com" run free
ok "an existing unlabelled RDS origin needs no new input" "$(alog | grep -q '^PUT' && grep -q 'this account is on Workers Free' "$T/out" && echo 1 || echo 0)"
ok "plan_check_a (the refusal) runs only for variant a: b-dosql only asks plan_state_b, which never refuses" "$(grep -q 'if \[ "\$VARIANT" = a \]; then' "$ROOT/deploy/deploy.sh" && grep -B1 -A3 'plan-check.sh' "$ROOT/deploy/deploy.sh" | grep -q 'plan_check_a' && echo 1 || echo 0)"
# #3212: VARIANT=b-dosql asks the same probe for the PACK_STORE default (deploy/lib/plan-check.sh plan_state_b). It never refuses on Free.
# The stub terraform exits 97, so a run that gets past the probe and the local checks ends at the first terraform call.
echo "PACK_STORE default (#3212): b-dosql"
bd() { XENV="VARIANT=b-dosql ${1:-}"; DBENV=; }  # b-dosql takes no MySQL input and no PLACEMENT
# Use an empty runtime so the stub npm stops the dry run before any build, even in a developer checkout.
mkdir -p "$T/dry/runtime"
ln -s "$ROOT/deploy" "$T/dry/deploy"
cp "$ROOT/runtime/engine.sh" "$ROOT/runtime/engine.lock" "$T/dry/runtime/"
bd "CODE_ONLY=1 DRY_RUN=1 SITE_ORIGIN=https://example.workers.dev"
ROOT="$T/dry" run paid; XENV=; unset DBENV
ok "B-DOSQL DRY RUN: no plan API calls before the build and Free-safe default disclosed" "$([ -z "$(alog)" ] && calls | grep -q '^npm ' && [ "$(has 'dry run: plan not probed')" = 1 ] && echo 1 || echo 0)"
bd; run free; XENV=; unset DBENV
ok "B-DOSQL FREE: default on, says Workers Free, goes on to Terraform (rc $rc)" "$([ "$(has 'PACK_STORE default: on, because the plan is Workers Free')" = 1 ] && calls | grep -q '^terraform' && ! grep -q 'Variant a needs Workers Paid' "$T/out" && echo 1 || echo 0)"
ok "B-DOSQL FREE: one probe PUT and no DELETE (nothing was made)" "$([ "$(alog | grep -c '^PUT')" = 1 ] && ! alog | grep -q '^DELETE' && echo 1 || echo 0)"
nolefts "B-DOSQL FREE"
bd; run paid; XENV=; unset DBENV
ok "B-DOSQL PAID: default off, says Workers Paid, probe deleted and read back 404 before Terraform" "$([ "$(has 'PACK_STORE default: off, because the plan is Workers Paid')" = 1 ] && [ "$(alog | sed -n 1p | cut -d' ' -f1)$(alog | sed -n 2p | cut -d' ' -f1)$(alog | sed -n 3p | cut -d' ' -f1)" = PUTDELETEGET ] && calls | grep -q '^terraform' && echo 1 || echo 0)"
nolefts "B-DOSQL PAID"
bd; run other; XENV=; unset DBENV
ok "B-DOSQL UNKNOWN (403): default on, says the plan could not be read, goes on (rc $rc)" "$([ "$(has 'PACK_STORE default: on, because the plan could not be read')" = 1 ] && calls | grep -q '^terraform' && echo 1 || echo 0)"
bd; run html; XENV=; unset DBENV
ok "B-DOSQL UNKNOWN (not JSON): default on, goes on" "$([ "$(has 'PACK_STORE default: on, because the plan could not be read')" = 1 ] && calls | grep -q '^terraform' && echo 1 || echo 0)"
bd; run delfail; XENV=; unset DBENV
ok "B-DOSQL PAID, probe delete fails: the deploy STOPS (rc $rc), names the probe, nothing ran" "$([ $rc = 1 ] && grep -q 'by hand' "$T/out" && [ -z "$(calls)" ] && ! grep -q 'PACK_STORE default' "$T/out" && echo 1 || echo 0)"
bd "PACK_STORE=off"; run free; XENV=; unset DBENV
ok "B-DOSQL PACK_STORE=off: the operator wins, no probe call at all, says so" "$([ -z "$(alog)" ] && [ "$(has 'PACK_STORE=off: set by the operator')" = 1 ] && calls | grep -q '^terraform' && echo 1 || echo 0)"
bd "PACK_STORE=on"; run paid; XENV=; unset DBENV
ok "B-DOSQL PACK_STORE=on: the operator wins on Paid, no probe call" "$([ -z "$(alog)" ] && [ "$(has 'PACK_STORE=on: set by the operator')" = 1 ] && echo 1 || echo 0)"
for v in b-dosql a; do
  XENV="VARIANT=$v PACK_STORE=bogus"; [ "$v" = a ] || DBENV=; run free; XENV=; unset DBENV
  ok "$v PACK_STORE=bogus: exit 2 naming PACK_STORE, no API call, nothing ran (rc $rc)" "$([ $rc = 2 ] && [ "$(has 'PACK_STORE must be on, off or unset, not bogus')" = 1 ] && [ -z "$(alog)" ] && [ -z "$(calls)" ] && echo 1 || echo 0)"
done
XENV="VARIANT=a PACK_STORE=on" run paid; XENV=
ok "VARIANT=a never prints a PACK_STORE default (no Durable Object; the runtime logs the no-op)" "$([ "$(has 'PACK_STORE default')" = 0 ] && echo 1 || echo 0)"
[ "$fails" = 0 ] && echo "plan-check-test: all passed" || echo "plan-check-test: $fails FAILED"
exit $((fails > 0))
