#!/bin/bash
# #2235: the NAME rules of deploy.sh, destroy.sh and import.sh. Offline: a stub Cloudflare API (CF_API), a stub
# terraform, and stubs that exit 97 for every step a refusal must not reach.
#   deploy/tests/name-guard-test.sh
# 1. A first deploy (no resources in the state for NAME) reads GET .../workers/scripts/NAME: 200 refuses and names
#    the Worker, 404 goes on, anything else (500, 403, no answer) fails closed. A redeploy (the state has resources)
#    makes no such call. In every refusal there is no terraform apply, no API call but the one GET, no tfvars file.
# 2. A NAME that is not lower case letters, digits and hyphens (1 to 30) stops all three scripts before any call and
#    any file write. The pattern is the one of SITE_NAME_RE in deploy/provision/shared.mjs.
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd); ROOT=$(cd "$HERE/../.." && pwd)
T=$(mktemp -d "${TMPDIR:-/tmp}/name-guard.XXXXXX")
NAME=pf2235-guard
SITES="$ROOT/deploy/terraform/sites"
APIPID=""
clean_sites() { rm -f "$SITES/$NAME".* "$SITES/$NAME.tfvars"; }
clean_sites
trap '[ -z "$APIPID" ] || kill "$APIPID" 2>/dev/null; clean_sites; rm -rf "${T:?}"' EXIT
fails=0
ok() { if [ "$2" = 1 ]; then echo "  ok   $1"; else echo "  FAIL $1"; fails=$((fails + 1)); fi; }

mkdir -p "$T/bin" "$T/api"
# The API: GET .../workers/scripts/<name> answers the code in $T/api/<name> (default 404). Every request is logged.
cat > "$T/fake-api.py" <<'PY'
import http.server, os, sys
root, log = sys.argv[2], sys.argv[3]
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def note(self):
        open(log, "a").write(self.command + " " + self.path + "\n")
    def do_GET(self):
        self.note()
        name = self.path.split("?")[0].rstrip("/").rsplit("/", 1)[-1]
        f = os.path.join(root, name)
        code = int(open(f).read().strip()) if os.path.exists(f) else 404
        self.send_response(code); self.send_header("content-length", "2"); self.end_headers(); self.wfile.write(b"{}")
    def do_POST(self):
        self.note(); self.send_response(500); self.send_header("content-length", "0"); self.end_headers()
    do_PUT = do_PATCH = do_DELETE = do_POST
srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
open(sys.argv[1], "w").write(str(srv.server_address[1])); srv.serve_forever()
PY
: > "$T/api.log"
python3 -I "$T/fake-api.py" "$T/api.port" "$T/api" "$T/api.log" & APIPID=$!
for _ in $(seq 1 50); do [ -s "$T/api.port" ] && break; sleep 0.1; done
API="http://127.0.0.1:$(cat "$T/api.port")"

# terraform: logs every call. `state list` answers by $T/state-mode: new (no state file), has (a resource), err.
cat > "$T/bin/terraform" <<STUB
#!/bin/sh
echo "\$*" >> "$T/tf.log"
cmd=\$1
shift
case "\$cmd" in
  init) exit 0 ;;
  workspace)
    case "\$1" in list) printf '%s\n' '* default'; exit 0 ;; select) exit 0 ;; esac
    exit 1 ;;
  output)
    name=
    for a in "\$@"; do case "\$a" in -no-color|-raw) ;; *) name=\$a ;; esac; done
    if [ "\$name" = deploy_inputs ] && [ -f "$T/rec" ]; then cat "$T/rec"; exit 0; fi
    [ "\$name" = deploy_inputs ] && { echo 'Error: Output "deploy_inputs" not found' >&2; exit 1; }
    exit 0 ;;
  state)
    mode=\$(cat "$T/state-mode" 2>/dev/null || echo new)
    case "\$mode" in
      new) echo 'No state file was found!' >&2; exit 1 ;;
      empty) exit 0 ;;
      has) echo 'cloudflare_d1_database.this'; exit 0 ;;
      err) echo 'Error: Failed to load state: access denied' >&2; exit 1 ;;
    esac ;;
  plan)
    for a in "\$@"; do case "\$a" in -out=*) printf '%s\n' '{"resource_changes":[]}' > "\${a#-out=}" ;; esac; done
    exit 0 ;;
  show) file=; for a in "\$@"; do file=\$a; done; cat "\$file"; exit 0 ;;
  apply)
    file=
    for a in "\$@"; do case "\$a" in -var-file=*) file=\${a#-var-file=} ;; esac; done
    sed -n 's/^deploy_inputs  = "\\(.*\\)"\$/\\1/p' "\$file" | tr -d '\n' > "$T/rec"
    exit 0 ;;
esac
exit 0
STUB
chmod +x "$T/bin/terraform"
# Every other step is one the run must not reach: it exits 97 and says so. curl is the real one (cf_curl needs it).
for c in node npx npm docker wrangler; do
  printf '#!/bin/sh\necho "STUB %s called: the run went past the guard" >&2\nexit 97\n' "$c" > "$T/bin/$c"; chmod +x "$T/bin/$c"
done

snapshot() { (cd "$ROOT" && git status --porcelain --ignored -- deploy | sort; ls -1 "$SITES" 2>/dev/null) | cksum; }

# run_deploy <state-mode> <worker http code | none> -> $T/out, rc in $rc; resets the logs.
run_deploy() {
  printf '%s' "$1" > "$T/state-mode"
  rm -f "$T/api/$NAME" "$T/rec"; [ "$2" = none ] || printf '%s' "$2" > "$T/api/$NAME"
  : > "$T/tf.log"; : > "$T/api.log"; clean_sites
  env -i PATH="$T/bin:$PATH" HOME="${HOME:-/tmp}" TMPDIR="${TMPDIR:-/tmp}" CF_API="${3:-$API}" \
    PHP_ENGINE=npm NAME="$NAME" ACCOUNT_ID=0123456789abcdef0123456789abcdef CLOUDFLARE_API_TOKEN=fake \
    VARIANT=b-do LOCATION=enam MEDIA=0 WOO_ACTIVE=0 \
    bash "$ROOT/deploy/deploy.sh" > "$T/out" 2>&1
  rc=$?
}
applies() { grep -c '^apply ' "$T/tf.log" || true; }
creates() { grep -cE '^(POST|PUT|PATCH|DELETE) ' "$T/api.log" || true; }
gets() { grep -c '^GET ' "$T/api.log" || true; }
set +e

echo "first deploy, the Worker exists"
run_deploy new 200
ok "200 refuses: exit 2, names the Worker, says nothing was made (rc $rc)" "$([ "$rc" = 2 ] && grep -q "a Worker named $NAME is already on this account" "$T/out" && grep -q 'Nothing was made' "$T/out" && echo 1 || echo 0)"
ok "200: zero terraform apply, zero create calls, one GET, no tfvars file" "$([ "$(applies)" = 0 ] && [ "$(creates)" = 0 ] && [ "$(gets)" = 1 ] && [ ! -e "$SITES/$NAME.tfvars" ] && echo 1 || echo 0)"
run_deploy empty 200
ok "an empty state is a first deploy too: 200 refuses (rc $rc)" "$([ "$rc" = 2 ] && [ "$(applies)" = 0 ] && echo 1 || echo 0)"

echo "first deploy, the Worker is not there"
run_deploy new 404
ok "404 goes on to the Terraform apply (rc $rc)" "$([ "$(applies)" -ge 1 ] && ! grep -q 'already on this account' "$T/out" && echo 1 || echo 0)"
ok "404: the one GET, and no create call to the API from the script" "$([ "$(gets)" = 1 ] && [ "$(creates)" = 0 ] && echo 1 || echo 0)"

echo "first deploy, the answer is not a clean 404 (fails closed)"
for code in 500 403 401 301; do
  run_deploy new $code
  ok "HTTP $code fails closed: exit 1, no apply (rc $rc)" "$([ "$rc" = 1 ] && [ "$(applies)" = 0 ] && grep -q "API answered HTTP $code" "$T/out" && [ ! -e "$SITES/$NAME.tfvars" ] && echo 1 || echo 0)"
done
run_deploy new none "http://127.0.0.1:1"
ok "no answer from the API fails closed: exit 1, no apply (rc $rc)" "$([ "$rc" = 1 ] && [ "$(applies)" = 0 ] && grep -q 'cannot tell whether a Worker' "$T/out" && echo 1 || echo 0)"
run_deploy err 404
ok "an unreadable state fails closed: exit 1, no API call, no apply (rc $rc)" "$([ "$rc" = 1 ] && [ "$(applies)" = 0 ] && [ "$(gets)" = 0 ] && grep -q 'cannot read the Terraform state' "$T/out" && echo 1 || echo 0)"

echo "a redeploy of our own site"
run_deploy has 200
ok "the state has resources: no GET of the Worker, the apply runs even though the Worker exists (rc $rc)" "$([ "$(gets)" = 0 ] && [ "$(applies)" -ge 1 ] && echo 1 || echo 0)"

echo "NAME shape: all three scripts stop before any call and any file write"
touch "$T/dump.sql"
: > "$T/tf.log"; : > "$T/api.log"
before=$(snapshot)
bad() { # bad <name> <label>
  local n=$1 s out rc2
  for s in deploy destroy import; do
    out=$(env -i PATH="$T/bin:$PATH" HOME="${HOME:-/tmp}" TMPDIR="$T" CF_API="$API" PHP_ENGINE=npm NAME="$n" ACCOUNT_ID=0123456789abcdef0123456789abcdef CLOUDFLARE_API_TOKEN=fake DUMP="$T/dump.sql" VARIANT=b-dosql bash "$ROOT/deploy/$s.sh" 2>&1); rc2=$?
    ok "$s.sh refuses NAME=$2: exit 2, says not a valid site name" "$([ "$rc2" = 2 ] && grep -q 'is not a valid site name' <<<"$out" && echo 1 || echo 0)"
  done
}
bad '../x' '../x'
bad 'a/b' 'a/b'
bad 'Blog' 'upper case'
bad 'a_b' 'underscore'
bad '-a' 'leading hyphen'
bad 'a-' 'trailing hyphen'
bad 'a b' 'a space'
bad "$(printf 'a\nb')" 'a newline'
bad "$(printf '%031d' 0)" '31 characters'
ok "no terraform call, no API call, no file written or left by any of them" "$([ ! -s "$T/tf.log" ] && [ ! -s "$T/api.log" ] && [ "$(snapshot)" = "$before" ] && [ ! -e "$ROOT/deploy/x.tfvars" ] && [ -z "$(ls "$T" | grep -E 'wp-(destroy|import)')" ] && echo 1 || echo 0)"
# The rule accepts the names a site really has.
for n in a my-site a1 "$(printf '%030d' 0)"; do
  out=$(bash -c '. "$1/deploy/lib/site-name.sh"; NAME=$2 site_name_check' _ "$ROOT" "$n" 2>&1); r=$?
  ok "NAME=$n passes the rule" "$([ "$r" = 0 ] && echo 1 || echo 0)"
done
# One rule: the pattern is SITE_NAME_RE's own source.
js=$(sed -n 's#^export const SITE_NAME_RE = /\(.*\)/;#\1#p' "$ROOT/deploy/provision/shared.mjs")
sh=$(bash -c '. "$1/deploy/lib/site-name.sh"; printf %s "$SITE_NAME_PATTERN"' _ "$ROOT")
ok "site-name.sh holds the SITE_NAME_RE of deploy/provision/shared.mjs" "$([ -n "$js" ] && [ "$js" = "$sh" ] && echo 1 || echo 0)"

[ "$fails" = 0 ] && echo "name-guard: all checks pass" || echo "name-guard: $fails failing check(s)"
exit $((fails > 0))
