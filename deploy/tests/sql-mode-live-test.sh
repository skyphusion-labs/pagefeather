#!/bin/bash
# #4909: deploy.sh VARIANT=a reads the live Worker settings to choose HYPERDRIVE_SQL_MODE when the run gives none.
#   deploy/tests/sql-mode-live-test.sh
# A live Worker's mode is read from the version at 100% of the newest deployment: /settings can be stale (#1063).
# Offline: the real deploy.sh against a fake Cloudflare API and a stub terraform. The stub's `apply` writes the mode
# that the script holds at that point and stops the run. A refusal must reach no apply and write no tfvars file.
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd); ROOT=$(cd "$HERE/../.." && pwd)
T=$(mktemp -d "${TMPDIR:-/tmp}/sql-mode.XXXXXX")
NAME=pf4909-mode
SITES="$ROOT/deploy/terraform/sites"
APIPID=""
clean_sites() { rm -f "$SITES/$NAME".* "$SITES/$NAME.tfvars"; }
clean_sites
trap '[ -z "$APIPID" ] || kill "$APIPID" 2>/dev/null; wait 2>/dev/null; clean_sites; rm -rf "${T:?}"' EXIT
fails=0
ok() { if [ "$2" = 1 ]; then echo "  ok   $1"; else echo "  FAIL $1"; sed 's/^/       | /' "$T/out" | tail -6; fails=$((fails + 1)); fi; }

mkdir -p "$T/bin"
# The API. $T/code and $T/stale answer GET .../scripts/$NAME/settings; $T/version is the serving version; $T/percent its share;
# $T/fail-second fails the second read of the version. The plan probe is made, deleted and read back 404.
cat > "$T/fake-api.py" <<'PY'
import http.server, json, os, sys
root, name = sys.argv[2], sys.argv[3]
VID = "11111111-2222-3333-4444-555555555555"
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def send(self, code, body):
        self.send_response(code); self.send_header("content-length", str(len(body))); self.end_headers(); self.wfile.write(body)
    def note(self):
        open(os.path.join(root, "api.log"), "a").write(self.command + " " + self.path + "\n")
        self.rfile.read(int(self.headers.get("content-length") or 0))
    def do_GET(self):
        self.note()
        base = "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/" + name
        def rd(f):
            return open(os.path.join(root, f), "rb").read()
        if self.path == base + "/settings":
            return self.send(int(rd("code")), rd("stale"))
        if self.path == base + "/deployments":
            return self.send(200, json.dumps({"success": True, "result": {"deployments": [{"created_on": "2026-01-01T00:00:00Z", "versions": [{"version_id": VID, "percentage": int(rd("percent"))}]}]}}).encode())
        if self.path == base + "/versions/" + VID:
            seen = open(os.path.join(root, "api.log")).read().count("/versions/")
            if seen > 1 and os.path.exists(os.path.join(root, "fail-second")):
                return self.send(403, b"{}")
            return self.send(200, rd("version"))
        return self.send(404, b"{}")
    def do_PUT(self):
        self.note(); self.send(200, b'{"success":true}')
    do_DELETE = do_POST = do_PATCH = do_PUT
srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
open(sys.argv[1], "w").write(str(srv.server_address[1])); srv.serve_forever()
PY
python3 -I "$T/fake-api.py" "$T/api.port" "$T" "$NAME" & APIPID=$!
for _ in $(seq 1 50); do [ -s "$T/api.port" ] && break; sleep 0.1; done
API="http://127.0.0.1:$(cat "$T/api.port")"

cat > "$T/bin/terraform" <<STUB
#!/bin/sh
cmd=\$1
shift
case "\$cmd" in
  workspace) [ "\$1" != list ] || { echo '* default'; [ ! -f "$T/state" ] || echo "  $NAME"; }; exit 0 ;;
  output)
    for a in "\$@"; do name=\$a; done
    [ "\$name" = deploy_inputs ] && [ -f "$T/rec-error" ] && { echo "Error: Failed to load state: access denied" >&2; exit 1; }
    [ "\$name" = deploy_inputs ] && [ -f "$T/rec" ] && { cat "$T/rec"; exit 0; }
    [ "\$name" = deploy_inputs ] && { echo 'Error: Output "deploy_inputs" not found' >&2; exit 1; }
    exit 0 ;;
  state) [ -f "$T/state" ] && { echo 'cloudflare_hyperdrive_config.this'; exit 0; }; echo 'No state file was found!' >&2; exit 1 ;;
  plan) for a in "\$@"; do case "\$a" in -out=*) printf '%s\n' '{"resource_changes":[]}' > "\${a#-out=}" ;; esac; done; exit 0 ;;
  show) for a in "\$@"; do file=\$a; done; cat "\$file"; exit 0 ;;
  apply) if [ -n "\${HYPERDRIVE_SQL_MODE+x}" ]; then echo "set:\$HYPERDRIVE_SQL_MODE"; else echo unset; fi > "$T/mode"; echo 'Error: the test stops here' >&2; exit 1 ;;
esac
exit 0
STUB
for c in npm npx docker wrangler; do
  printf '#!/bin/sh\necho "STUB %s called: the run went past the test" >&2\nexit 97\n' "$c" > "$T/bin/$c"
done
chmod +x "$T/bin/"*

# run <settings code> <serving version body> <new|live|recorded> [VAR=value...]; STALE is the /settings body, PERCENT the share.
run() {
  local code=$1 body=$2 site=$3; shift 3
  printf '%s' "$code" > "$T/code"; printf '%s' "$body" > "$T/version"; printf '%s' "${STALE:-{\}}" > "$T/stale"; printf '%s' "${PERCENT:-100}" > "$T/percent"
  rm -f "$T/state" "$T/rec" "$T/mode" "$T/api.log"; : > "$T/api.log"; clean_sites
  [ "$site" = new ] || : > "$T/state"
  # The record of an earlier upload of this same run, as record_deploy_inputs writes it.
  [ "$site" != recorded ] || env -i PATH="$PATH" VARIANT=a LOCATION=enam MEDIA=0 WOO_ACTIVE=0 "$@" \
    bash -c '. "$1/deploy/lib/recorded-inputs.sh"; VARIANT=a; deploy_inputs_value' _ "$ROOT" > "$T/rec"
  env -i PATH="$T/bin:$PATH" HOME="${HOME:-/tmp}" TMPDIR="${TMPDIR:-/tmp}" CF_API="$API" PF_CF_API_BASE="$API" CF_RETRY_BASE_S=0 GONE_POLL_S=0.05 \
    PHP_ENGINE=npm NAME="$NAME" ACCOUNT_ID=0123456789abcdef0123456789abcdef CLOUDFLARE_API_TOKEN=fake \
    VARIANT=a LOCATION=enam MEDIA=0 WOO_ACTIVE=0 MYSQL_HOST=db.example.test MYSQL_PASSWORD=fake PLACEMENT=aws:us-east-2 REPLACE_INPUTS=1 "$@" \
    bash "$ROOT/deploy/deploy.sh" > "$T/out" 2>&1
  rc=$?
}
mode() { cat "$T/mode" 2>/dev/null || echo none; }
reads() { grep -c "^GET .*$1" "$T/api.log" || true; }
says() { grep -qF -- "$1" "$T/out"; }
stopped() { [ "$rc" = 2 ] && [ "$(mode)" = none ] && [ ! -e "$SITES/$NAME.tfvars" ]; }
refused() { stopped && says 'Nothing was changed. (#4909)'; }
# The older transport check refuses these first, with its own text.
transport() { stopped && says mysql_transport_refused && says "$1"; }
pass() { if "$@"; then echo 1; else echo 0; fi; }
# is <mode at apply> <reads of /versions/>: one read of /settings and of /deployments for a run that gets that far.
is() { [ "$(mode)" = "$1" ] && [ "$(reads '/settings$')" = 1 ] && [ "$(reads /versions/)" = "$2" ]; }
SAFE=ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION
HD='{"type":"hyperdrive","name":"HYPERDRIVE"}'
version() { printf '{"success":true,"result":{"resources":{"bindings":[%s,{"type":"plain_text","name":"OTHER_VAR","text":"pf4909-other-value"}%s]}}}' "$HD" "${1:+,$1}"; }
stale() { printf '{"success":true,"result":{"bindings":[%s]}}' "${1:-}"; }
var() { printf '{"type":"plain_text","name":"HYPERDRIVE_SQL_MODE","text":"%s"}' "$1"; }
quiet() { ! says pf4909-other-value; }
set +e

echo "404: no Worker"
run 404 '{}' new
ok "404 and no recorded inputs: a new site gets the default (rc $rc, $(mode))" "$(pass is "set:$SAFE" 0)"
ok "the default is printed" "$(pass says "new site: HYPERDRIVE_SQL_MODE=$SAFE")"
run 404 '{}' recorded
ok "404 with recorded inputs refuses (rc $rc, $(mode))" "$(pass refused)"
ok "the refusal says the database can hold data" "$(pass says 'database can hold data')"
ok "the refusal gives both ways on" "$([ "$(pass says 'the value the site had')" = 1 ] && says 'HYPERDRIVE_SQL_MODE= (empty) for none' && echo 1 || echo 0)"
run 404 '{}' live
ok "404, a state with no recorded inputs (no upload yet) is a new site (rc $rc, $(mode))" "$(pass is "set:$SAFE" 0)"
: > "$T/rec-error"
run 404 '{}' live
ok "404 and recorded inputs that cannot be read refuses (rc $rc, $(mode))" "$([ "$(pass refused)" = 1 ] && says 'cannot be read' && echo 1 || echo 0)"
rm -f "$T/rec-error"

echo "a live Worker: the serving version gives the mode, /settings only says that the Worker exists"
run 200 "$(version "$(var STRICT_TRANS_TABLES)")" live
ok "the value of the serving version is kept (rc $rc, $(mode))" "$(pass is set:STRICT_TRANS_TABLES 2)"
ok "no other binding value is printed" "$(pass quiet)"
STALE=$(stale "$(var STRICT_ALL_TABLES)") run 200 "$(version "$(var STRICT_TRANS_TABLES)")" live
ok "/settings holds an old mode, the serving version another: the serving one (rc $rc, $(mode))" "$(pass is set:STRICT_TRANS_TABLES 2)"
STALE=$(stale "$(var STRICT_ALL_TABLES)") run 200 "$(version)" live
ok "/settings holds an old mode, the serving version none: none (rc $rc, $(mode))" "$(pass is unset 2)"
STALE=$(stale) run 200 "$(version "$(var STRICT_TRANS_TABLES)")" live
ok "/settings holds none, the serving version a mode: that mode (rc $rc, $(mode))" "$(pass is set:STRICT_TRANS_TABLES 2)"
run 200 "$(version)" live
ok "a redeploy of a live site with no variable stays with none (rc $rc, $(mode))" "$(pass is unset 2)"
run 200 "$(version "$(var '')")" live
ok "an empty live value stays none (rc $rc, $(mode))" "$(pass is unset 2)"
run 200 "$(version "$(var "$SAFE")")" recorded
ok "a live site with recorded inputs keeps the live value (rc $rc, $(mode))" "$(pass is "set:$SAFE" 2)"

echo "any other answer, or a version that cannot be read"
for code in 500 403 401 301; do
  run $code '{}' live
  ok "settings HTTP $code refuses (rc $rc, $(mode))" "$(pass transport "HTTP $code")"
done
run none '{}' live CF_API=http://127.0.0.1:1
ok "no answer from the API refuses (rc $rc, $(mode))" "$(pass transport 'read failed')"
PERCENT=50 run 200 "$(version "$(var "$SAFE")")" live
ok "no single version at 100% refuses (rc $rc, $(mode))" "$(pass transport 'no single version at 100%')"
run 200 'not json' live
ok "a version body that is not JSON refuses (rc $rc, $(mode))" "$([ "$(pass transport 'invalid JSON')" = 1 ] && echo 1 || echo 0)"
: > "$T/fail-second"
run 200 "$(version "$(var "$SAFE")")" live
ok "the read of the version for the mode fails: refuses (rc $rc, $(mode))" "$([ "$(pass refused)" = 1 ] && says 'could not be read' && echo 1 || echo 0)"
rm -f "$T/fail-second"
for bindings in '{"type":"secret_text","name":"HYPERDRIVE_SQL_MODE"}' "$(var STRICT_TRANS_TABLES),$(var '')" \
  '{"type":"plain_text","name":"HYPERDRIVE_SQL_MODE","text":"A\nB"}' "$(var NOT_A_MODE)"; do
  run 200 "$(version "$bindings")" live
  ok "a serving version with ${bindings:0:60} refuses (rc $rc, $(mode))" "$([ "$(pass refused)" = 1 ] && quiet && echo 1 || echo 0)"
done

echo "the run gives the mode"
run 404 '{}' recorded HYPERDRIVE_SQL_MODE=STRICT_TRANS_TABLES
ok "an explicit mode goes on (rc $rc, $(mode))" "$(pass is set:STRICT_TRANS_TABLES 0)"
run 404 '{}' recorded HYPERDRIVE_SQL_MODE=
ok "an explicit empty mode goes on (rc $rc, $(mode))" "$(pass is set: 0)"
run 200 "$(version "$(var "$SAFE")")" live HYPERDRIVE_SQL_MODE=
ok "an explicit empty mode wins over the live value, with no read for the mode (rc $rc, $(mode))" "$(pass is set: 1)"
run 200 "$(version)" live MYSQL_HOST=aws.connect.psdb.cloud HYPERDRIVE_PROVIDER=planetscale
ok "a provider with its own mode reads nothing for the mode (rc $rc, $(mode))" "$([ "$(reads /versions/)" = 1 ] && grep -q '^set:.' "$T/mode" && echo 1 || echo 0)"

[ "$fails" = 0 ] && echo "sql-mode-live: all checks pass" || echo "sql-mode-live: $fails failing check(s)"
exit $((fails > 0))
