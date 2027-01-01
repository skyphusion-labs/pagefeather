#!/bin/bash
# #5088: site.sh up over a held site (#515). An up applies the site map entry and the data_hold output with no hold, so it removed
# the hold and put a build over a database that may be partial. The real site.sh and up.sh run against a stand-in terraform and a
# stand-in API (every call logged). A run that is let through ends at the first apply, which the stand-in fails.
#   deploy/wfp/tests/up-hold-test.sh
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
T=$(mktemp -d "${TMPDIR:-/tmp}/up-hold.XXXXXX")
fails=0
ok() { if [ "$2" = 1 ]; then echo "PASS $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi; }
mkdir -p "$T/bin" "$T/home" "$T/root"
cp -R "$HERE/../.." "$T/root/deploy"

# The API: the workers.dev subdomain, and the KV values. $T/entry is the site map entry of $T/entry.key (no file: every value read
# is 404); $T/entry.code forces the HTTP status of a value read. The user Worker is live when that entry records a build: the
# read of its bindings then answers 200, and else 404 with the code for a script that is not there.
cat > "$T/api.py" <<'PY'
import http.server, os, sys
T = sys.argv[1]
def read(name):
    try:
        with open(os.path.join(T, name)) as f:
            return f.read()
    except OSError:
        return None
class H(http.server.BaseHTTPRequestHandler):
    def reply(self, code, body):
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.end_headers()
        self.wfile.write(body.encode())
    def any(self):
        n = int(self.headers.get("content-length") or 0)
        if n:
            self.rfile.read(n)
        with open(os.path.join(T, "api.log"), "a") as f:
            f.write("%s %s\n" % (self.command, self.path))
        if self.path.endswith("/workers/subdomain"):
            return self.reply(200, '{"success":true,"result":{"subdomain":"sub"}}')
        if self.command == "GET" and "/values/" in self.path:
            forced, entry = read("entry.code"), read("entry")
            if forced:
                return self.reply(int(forced), '{"success":false}')
            if entry is None or not self.path.endswith("/values/" + read("entry.key").strip()):
                return self.reply(404, '{"success":false}')
            return self.reply(200, entry)
        if self.command == "GET" and "/scripts/" in self.path and self.path.endswith("/bindings"):
            if '"build":' in (read("entry") or ""):
                return self.reply(200, '{"success":true,"result":[]}')
            return self.reply(404, '{"success":false,"errors":[{"code":10007,"message":"This Worker does not exist"}]}')
        self.reply(200, '{"success":true,"result":{}}')
    do_GET = do_PUT = do_POST = do_DELETE = any
    def log_message(self, *a):
        pass
s = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
with open(os.path.join(T, "port.tmp"), "w") as f:
    f.write(str(s.server_address[1]))
os.rename(os.path.join(T, "port.tmp"), os.path.join(T, "port"))
s.serve_forever()
PY
python3 -I "$T/api.py" "$T" & pid=$!
trap 'kill $pid 2>/dev/null; wait $pid 2>/dev/null; rm -rf "$T"' EXIT
for _ in $(seq 1 50); do [ -s "$T/port" ] && break; sleep 0.1; done

# The terraform stand-in. TF_WS=yes: the workspace of site one exists. TF_HOLD: a value of the data_hold output, "" for an empty
# one, or "old" (a state from before data_hold: terraform says the output is not found) or "fail" (the state read fails).
cat > "$T/bin/terraform" <<'SH'
#!/bin/sh
echo "$*" >> "$TF_LOG"
case "$1" in
  init) ;;
  output)
    case "$*" in
      "output -raw kv_namespace_id") printf kv1 ;;
      "output -json") echo '{"kv_namespace_id":{"value":"kv1"}}' ;;
      "output -raw hostname") [ -z "${TF_HOSTNAME:-}" ] || printf '%s' "$TF_HOSTNAME" ;;
      "output -raw spike_token") printf tok ;;
      "output -raw hyperdrive_id") if [ "${TF_KIND:-}" = a ] || [ -n "${TF_HD:-}" ]; then printf 0123456789abcdef0123456789abcdef; fi ;;
      "output -raw data_hold")
        case "${TF_HOLD:-}" in
          old) echo 'Error: Output "data_hold" not found' >&2; exit 1 ;;
          fail) echo 'Error: the state backend did not answer' >&2; exit 1 ;;
          *) printf '%s' "${TF_HOLD:-}" ;;
        esac ;;
    esac ;;
  state)
    case "$2" in
      list) echo cloudflare_workers_kv.entry
            [ -z "${TF_CD:-}" ] || echo 'cloudflare_workers_custom_domain.site[0]'
            [ "${TF_KIND:-}" != a ] || echo 'cloudflare_workers_kv_namespace.oc[0]' ;;
      show) printf '    zone_id = "8a3456a9f80165678f7fca9f7c913e0b"\n' ;;
    esac ;;
  workspace)
    case "$2" in
      list) [ "${TF_LIST:-}" != fail ] || { echo "Error: workspace list failed" >&2; exit 1; }
            echo '* default'; [ "${TF_WS:-}" != yes ] || echo '  one' ;;
      select) [ "${TF_SELECT:-}" != fail ] || { echo "Error: select failed" >&2; exit 1; } ;;
    esac ;;
  apply) echo "Error: the stand-in ends the run at the apply" >&2; exit 1 ;;
esac
exit 0
SH
chmod +x "$T/bin/terraform"
# curl: the site itself is https, and no run may reach a real host. $LIVE is the build id that /_build reports (unset: no
# answer), $STORE the Store API code. Every other URL (the stand-in API) goes to the real curl.
cat > "$T/bin/curl" <<SH
#!/bin/sh
for a in "\$@"; do case "\$a" in
  https://*/_build|https://*/_cron-build) [ -n "\${LIVE:-}" ] || exit 7; printf '{"build":"%s","worker":"%s"}' "\$LIVE" "\$LIVE"; exit 0 ;;
  https://*wc/store/v1*) printf '%s' "\${STORE:-404}"; exit 0 ;;
  https://*) exit 7 ;;
esac; done
exec $(command -v curl) "\$@"
SH
chmod +x "$T/bin/curl"
mkdir -p "$T/root/runtime/build"
# staged <build id> [files] [WooCommerce files]: the staged build and its opcache.zip (default 600 files, none of WooCommerce).
# pack <build id> <pack name> <prefix> <n> [suffix]: a zip under public/_pf/<id>/ with n names <prefix><i>.bin<suffix>.
cp "$HERE/../../../runtime/opcache-check.py" "$T/root/runtime/"
mkzip() { python3 -I -c 'import sys, zipfile; z = zipfile.ZipFile(sys.argv[1], "a"); [z.writestr("%s%d.bin%s" % (sys.argv[2], i, sys.argv[4]), "x") for i in range(int(sys.argv[3]))]' "$@"; }
W=w/plugins/woocommerce/
staged() {
  local total=${2:-600} woo=${3:-0} b="$T/root/runtime/build"
  printf 'export default "%s";\n' "$1" > "$b/build-id.js"
  rm -rf "$b/public" "$b/opcache.zip"
  mkzip "$b/opcache.zip" "$W" "$woo" ""; mkzip "$b/opcache.zip" w/ "$((total - woo))" ""
}
pack() { mkdir -p "$T/root/runtime/build/public/_pf/$1"; mkzip "$T/root/runtime/build/public/_pf/$1/$2" "$3" "$4" "${5:-}"; }
staged build-P

# run <script> <args>, with TF_* from the caller. OUT is stdout+stderr, RC the exit status.
EXTRA=()
run() {
  local script=$1; shift
  : > "$T/tf.log"; : > "$T/api.log"
  OUT=$(env -i PATH="$T/bin:$PATH" HOME="$T/home" TMPDIR="${TMPDIR:-/tmp}" WFP_API="http://127.0.0.1:$(cat "$T/port")" \
    CLOUDFLARE_API_TOKEN=tok ACCOUNT_ID=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa NAMESPACE=wp-wfp CF_RETRY_BASE_S=0 PF_TF_INIT_DELAY_S=0 PF_TF_INIT_TRIES=1 \
    TF_LOG="$T/tf.log" TF_WS="${TF_WS:-}" TF_HOLD="${TF_HOLD:-}" TF_HOSTNAME="${TF_HOSTNAME:-}" TF_LIST="${TF_LIST:-}" TF_SELECT="${TF_SELECT:-}" TF_CD="${TF_CD:-}" TF_KIND="${TF_KIND:-}" TF_HD="${TF_HD:-}" \
    ${EXTRA[@]+"${EXTRA[@]}"} \
    bash "$T/root/deploy/wfp/$script" "$@" 2>&1)
  RC=$?
  [ -z "${DBG-}" ] || { echo "--- $script $* rc $RC"; printf '%s\n' "$OUT" | sed 's/^/    /' | tail -15; }
}
entry() { # entry <hostname> <json> | entry
  rm -f "$T/entry" "$T/entry.code" "$T/entry.key"
  [ $# = 0 ] || { printf '%s' "$1" > "$T/entry.key"; printf '%s' "$2" > "$T/entry"; }
}
# 1 when nothing was changed: no workspace made, no apply, no API write (the writable probe is a write too).
untouched() { ! grep -qE '^apply|workspace select -or-create|^workspace new' "$T/tf.log" && ! grep -qE '^(PUT|POST|DELETE) ' "$T/api.log" && echo 1 || echo 0; }
says() { printf '%s' "$OUT" | grep -qF -- "$1" && echo 1 || echo 0; }
# A refusal has its own message, and is not the one of the read of the live bindings.
refused() { [ "$RC" = 2 ] && [ "$(untouched)" = 1 ] && [ "$(says "$1")" = 1 ] && [ "$(says 'the live bindings of')" = 0 ] && echo 1 || echo 0; }
went_on() { grep -q '^apply' "$T/tf.log" && [ "$(says REFUSED)" = 0 ] && [ "$(says 'could not be read')" = 0 ] && echo 1 || echo 0; }

H=wp-one.sub.workers.dev
held='{"script":"site-one","data_hold":"20260101T000000Z.sql"}'
entry "$H" "$held"; TF_WS=yes TF_HOLD=20260101T000000Z.sql run site.sh up one
ok "held in the map and the state: up refuses, exit 2, nothing changed (rc $RC)" "$(refused 'REFUSED')"
ok "held: ...with the recovery steps of site update (restore, and the dbrestore line for this hostname)" "$([ "$(says 'restore it:  deploy/wfp/site restore one')" = 1 ] && [ "$(says "snapshot.py dbrestore https://$H wp-wfp-one-media 20260101T000000Z.sql")" = 1 ] && echo 1 || echo 0)"
entry "$H" "$held"; run site.sh up one
ok "held in the map only, no workspace: up refuses before it makes one (rc $RC)" "$(refused 'site map 20260101T000000Z.sql, Terraform state none')"
entry "$H" "$held"; TF_WS=yes TF_HOLD=k2 run site.sh up one
ok "two different holds: up refuses and prints a restore command with its key for each (rc $RC)" "$([ "$(refused 'site map 20260101T000000Z.sql, Terraform state k2')" = 1 ] && [ "$(says 'restore it:  deploy/wfp/site restore one 20260101T000000Z.sql ')" = 1 ] && [ "$(says 'restore it:  deploy/wfp/site restore one k2 ')" = 1 ] && echo 1 || echo 0)"
entry "$H" '{"script":"site-one"}'; TF_WS=yes TF_HOLD=k2 run site.sh up one
ok "held in the Terraform state only: up refuses (rc $RC)" "$(refused 'site map none, Terraform state k2')"
entry; TF_WS=yes TF_HOLD=k2 run site.sh up one
ok "no map entry (404) and a hold in the state: up refuses (rc $RC)" "$(refused 'Terraform state k2')"
entry one.example.com "$held"; TF_WS=yes TF_HOSTNAME=one.example.com run site.sh up one
ok "a site on its own hostname: the recorded map entry is the one read (rc $RC)" "$(refused 'site map 20260101T000000Z.sql')"
entry; printf 500 > "$T/entry.code"; TF_WS=yes run site.sh up one
ok "the map entry cannot be read (HTTP 500): up refuses (rc $RC)" "$(refused 'could not be read (the site map entry')"
entry "$H" 'not json'; run site.sh up one
ok "the map entry is not JSON: up refuses (rc $RC)" "$(refused 'could not be read (the site map entry')"
entry; TF_WS=yes TF_HOLD=fail run site.sh up one
ok "the state cannot be read: up refuses (rc $RC)" "$(refused "could not be read (the site's Terraform state)")"
entry; TF_LIST=fail run site.sh up one
ok "the workspace list cannot be read: up refuses (rc $RC)" "$(refused 'could not be read (the workspace list)')"
entry; TF_WS=yes TF_SELECT=fail run site.sh up one
ok "the workspace cannot be selected: up refuses (rc $RC)" "$(refused 'could not be selected')"
# The ups that must still work.
entry; run site.sh up one
ok "control: the first up of a new site (no workspace, no entry) goes on to the apply" "$(went_on)"
entry; TF_WS=yes run site.sh up one
ok "control: a re-run after a failed first apply (a workspace, no state, no entry) goes on" "$(went_on)"
entry "$H" '{"script":"site-one"}'; TF_WS=yes TF_HOLD=old run site.sh up one
ok "control: a state from before data_hold holds nothing" "$(went_on)"
entry "$H" '{"script":"site-one","data_hold":""}'; TF_WS=yes run site.sh up one
ok "control: an empty hold in both records holds nothing" "$(went_on)"

# #5141: up over a site that was applied before keeps the recorded hostname, Custom Domain and zone.
applied() { grep -m1 '^apply' "$T/tf.log" | grep -qF -- "$1" && echo 1 || echo 0; }
entry; TF_WS=yes TF_HOSTNAME=one.example.com TF_CD=1 run site.sh up one
ok "recorded: the apply has the recorded hostname, Custom Domain and zone (rc $RC)" "$([ "$(went_on)" = 1 ] && [ "$(applied '-var hostname=one.example.com ')" = 1 ] && [ "$(applied '-var custom_domain=true -var zone_id=8a3456a9f80165678f7fca9f7c913e0b')" = 1 ] && echo 1 || echo 0)"
# The map holds a hold only under the COMPUTED hostname: up writes the recorded key, so that entry is not overwritten.
entry "$H" "$held"; TF_WS=yes TF_HOSTNAME=one.example.com TF_CD=1 run site.sh up one
ok "recorded: a hold under the computed hostname only is not overwritten (rc $RC)" "$([ "$(went_on)" = 1 ] && [ "$(applied '-var hostname=one.example.com ')" = 1 ] && [ "$(applied "$H")" = 0 ] && echo 1 || echo 0)"
entry; TF_WS=yes run site.sh up one
ok "recorded: a workspace with no recorded hostname keeps the computed one (rc $RC)" "$(applied "-var hostname=$H ")"
EXTRA=(WFP_CUSTOM_DOMAIN=1 WFP_SUBDOMAIN=sites.example.com WFP_ZONE_ID=8a3456a9f80165678f7fca9f7c913e0b)
entry; TF_WS=yes TF_HOSTNAME=$H run site.sh up one
ok "recorded: phase A, and the run asks for a Custom Domain: refused (rc $RC)" "$(refused 'up does not move a site')"
EXTRA=()
entry; TF_WS=yes TF_HOSTNAME=$H TF_KIND=a run site.sh up one
ok "recorded: a kind a site, and the run is b-dosql: refused (rc $RC)" "$(refused 'recorded as kind a')"
EXTRA=(SITE_KIND=a SITE_HD_ID=0123456789abcdef0123456789abcdef)
entry; TF_WS=yes TF_HOSTNAME=$H run site.sh up one
ok "recorded: a b-dosql site, and the run has SITE_KIND=a: refused (rc $RC)" "$(refused 'recorded as kind b-dosql')"
EXTRA=()

# A first apply that failed records its outputs too (hostname, Hyperdrive id), with no Custom Domain and no namespace.
P=one.sites.example.com
B=(WFP_CUSTOM_DOMAIN=1 WFP_SUBDOMAIN=sites.example.com WFP_ZONE_ID=8a3456a9f80165678f7fca9f7c913e0b)
EXTRA=("${B[@]}")
entry; TF_WS=yes TF_HOSTNAME=$P run site.sh up one
ok "half-made Custom Domain: the same run again goes on with this run's values and the recorded hold (rc $RC)" "$([ "$(went_on)" = 1 ] && [ "$(applied "-var hostname=$P ")" = 1 ] && [ "$(applied '-var custom_domain=true')" = 1 ] && [ "$(applied '-var data_hold=')" = 1 ] && echo 1 || echo 0)"
entry; TF_WS=yes TF_HOSTNAME=one.other.example.com run site.sh up one
ok "half-made Custom Domain on another hostname: refused (rc $RC)" "$(refused 'its Custom Domain was not made')"
EXTRA=()
entry; TF_WS=yes TF_HOSTNAME=$P run site.sh up one
ok "half-made Custom Domain, and the run has no WFP_CUSTOM_DOMAIN: refused (rc $RC)" "$(refused 'run it again with WFP_CUSTOM_DOMAIN=1')"
entry; TF_WS=yes TF_HOSTNAME=$H TF_HD=1 run site.sh up one
ok "half-made kind a, and the run is b-dosql: refused (rc $RC)" "$(refused 'run it again with SITE_KIND=a')"
EXTRA=(SITE_KIND=a SITE_HD_ID=0123456789abcdef0123456789abcdef)
entry; TF_WS=yes TF_HOSTNAME=$H TF_HD=1 run site.sh up one
ok "half-made kind a: the run with SITE_KIND=a goes on as kind a (rc $RC)" "$([ "$(went_on)" = 1 ] && [ "$(applied '-var kind=a ')" = 1 ] && echo 1 || echo 0)"
EXTRA=("${B[@]}" SITE_KIND=a SITE_HD_ID=0123456789abcdef0123456789abcdef)
entry; TF_WS=yes TF_HOSTNAME=$P TF_HD=1 TF_CD=1 run site.sh up one
ok "half-made kind a with its Custom Domain made: the apply keeps kind a (rc $RC)" "$([ "$(went_on)" = 1 ] && [ "$(applied '-var kind=a ')" = 1 ] && echo 1 || echo 0)"
EXTRA=()

# #5208: up uploads the staged build over the site. Over a verified build it runs the inputs check of site update.
C=build-S-c1a2b3c4d
Z=0000000000000000000000000000000000000000000000000000000000000000
ent() { entry "$H" "{\"script\":\"site-one\",\"build\":\"$1\",\"config_hash\":\"$2\"}"; }
up1() { TF_WS=yes run site.sh up one; }
ent "$C" h1; staged build-P; up1
ok "#5208: a plain staged build over a verified content build: refused, nothing changed (rc $RC)" "$([ "$(refused 'made with content inputs')" = 1 ] && [ "$(says 'deploy/wfp/site update one')" = 1 ] && echo 1 || echo 0)"
ent "$C" h1; staged "$C"; up1
ok "#5208: a staged content build over it goes on (rc $RC)" "$(went_on)"
ent build-A h1; staged build-P; EXTRA=(LIVE="$C"); up1
ok "#5208: the live build has content, the recorded one does not: refused (rc $RC)" "$(refused "the live build $C was made with content inputs")"
ent "$C" h1; EXTRA=(ALLOW_PLAIN_BUILD=1); up1
ok "#5208: ALLOW_PLAIN_BUILD=1 lets the plain build over it (rc $RC)" "$(went_on)"
ent build-A "$Z"; EXTRA=(); up1
ok "#5208: the content mark refuses a plain up (rc $RC)" "$(refused 'was STARTED by an earlier update and not verified')"
ent build-A h1; EXTRA=(STORE=200); up1
ok "#5208: WooCommerce is live and the run does not prime it: refused (rc $RC)" "$(refused 'WooCommerce is active on the live site')"
ent build-A h1; EXTRA=(STORE=200 WOO_ACTIVE=1); up1
ok "#5215: ...WOO_ACTIVE=1 does not prime a staged plain build: refused (rc $RC)" "$(refused 'WooCommerce is active on the live site')"
ent build-A h1; EXTRA=(STORE=000 WOO_ACTIVE=1); up1
ok "#5215: no Store API answer, WOO_ACTIVE=1 and a staged plain build: refused (rc $RC)" "$(refused 'WOO_ACTIVE=1 says that the site is a store')"
ent build-A h1; EXTRA=(STORE=000 WOO_ACTIVE=0); up1
ok "#5208: no Store API answer and WOO_ACTIVE=0 goes on (rc $RC)" "$(went_on)"
ent build-A h1; staged build-P-wooprimed; EXTRA=(STORE=200); up1
ok "#5225: a -wooprimed id with no WooCommerce in the cache: refused, with the count and the floor (rc $RC)" "$([ "$(refused 'WooCommerce is active on the live site')" = 1 ] && [ "$(says 'holds 0 WooCommerce files (floor 500)')" = 1 ] && echo 1 || echo 0)"
ent build-A h1; staged build-P-wooprimed 0; EXTRA=(); up1
ok "#5225: a -wooprimed id with an empty cache: refused (rc $RC)" "$(refused 'holds 0 files, under the floor of 400')"
ent build-A h1; staged my-hand-id 600 600; EXTRA=(STORE=200); up1
ok "#5225: a hand-set id with a primed cache over a live store goes on (rc $RC)" "$(went_on)"
ent build-A h1; staged build-P 0; pack build-P oc-0.zip "$W" 600; EXTRA=(STORE=200); up1
ok "#5225: the primed cache in packs only goes on (rc $RC)" "$(went_on)"
ent build-A h1; staged build-P 600; pack build-Q oc-0.zip "$W" 600; EXTRA=(STORE=200); up1
ok "#5225: the packs of another build id do not count: refused (rc $RC)" "$(refused 'holds 0 WooCommerce files')"
# 450 WooCommerce scripts, their body ranges and hot profiles again, and a site pack of 600 WooCommerce files: 450, under the floor.
ent build-A h1; staged build-P 0; pack build-P oc-0.zip "$W" 450; pack build-P oc-0.zip "$W" 450 '#h'; pack build-P ocold-1.zip "$W" 450 '#c'; pack build-P oc-0.zip "$W" 450 '.hot'; pack build-P st-2.zip site/plugins/woocommerce/ 600; EXTRA=(STORE=200); up1
ok "#5225: a script is counted once, and the site packs not at all: refused (rc $RC)" "$(refused 'holds 450 WooCommerce files')"
ent build-A h1; staged build-P; printf junk > "$T/root/runtime/build/opcache.zip"; EXTRA=(); up1
ok "#5225: an unreadable cache: refused, with its own message (rc $RC)" "$(refused 'is missing or cannot be read')"
entry; staged build-P 0; TF_WS=yes run site.sh up one
ok "#5225: a new site with an empty cache: refused (rc $RC)" "$(refused 'under the floor of 400')"
staged build-P
ent build-A h1; EXTRA=(LIVE=build-A); up1
ok "#5208: a plain staged build over a verified plain one goes on (rc $RC)" "$(went_on)"
ok "#5280: ...after it read the bindings of the live Worker" "$(grep -q '^GET .*/scripts/site-one/bindings$' "$T/api.log" && echo 1 || echo 0)"
# A first apply that did not finish: the entry has a build and no hash. The README recovery is to run up again.
ent build-P ""; EXTRA=(STORE=000); up1
ok "#5208: an unfinished site with no answer from the site: up goes on (rc $RC)" "$(went_on)"
ent "$C" ""; EXTRA=(); staged "$C"; up1
ok "#5208: an unfinished content site with the same staged build goes on (rc $RC)" "$(went_on)"
ent "$C" ""; staged build-P; up1
ok "#5208: an unfinished content site with a plain staged build: refused (rc $RC)" "$(refused 'made with content inputs')"
EXTRA=()

# up.sh stops at the held site and says which. Its site loop, as written, with site.sh refusing.
awk '/^# #5088: site.sh up refuses a held site/{f=1} f{print} f&&/^done/{exit}' "$T/root/deploy/wfp/up.sh" > "$T/loop.sh"
[ -s "$T/loop.sh" ] || grep '^for s in $SITES; do "$WFP/site.sh" up' "$T/root/deploy/wfp/up.sh" > "$T/loop.sh"
printf '#!/bin/sh\necho "site $1 $2"\n[ "$2" != one ] || exit 2\n' > "$T/bin/site.sh"; chmod +x "$T/bin/site.sh"
OUT=$(SITES="one two" WFP="$T/bin" bash -c 'set -euo pipefail; . "$1"; echo "after the loop"' _ "$T/loop.sh" 2>&1); RC=$?
ok "up.sh stops at the held site with its exit status, and names it (rc $RC)" "$([ "$RC" = 2 ] && [ "$(says 'up.sh: STOPPED at site one (site.sh up exit 2')" = 1 ] && [ "$(says 'site up two')" = 0 ] && [ "$(says 'after the loop')" = 0 ] && echo 1 || echo 0)"
# #5208: measure-activation.sh stops when its re-upload fails or is refused, so it cannot report "no flip" for a run that uploaded nothing.
awk '/^# A refused or failed up uploads nothing/{f=1} f{print} f&&/^upout=/{exit}' "$T/root/deploy/wfp/measure-activation.sh" > "$T/ma.sh"
[ -s "$T/ma.sh" ] || grep '^BUILD=0 "$WFP/site.sh" up one' "$T/root/deploy/wfp/measure-activation.sh" > "$T/ma.sh"
OUT=$(WFP="$T/bin" bash -c 'set -euo pipefail; . "$1"; echo "after the up"' _ "$T/ma.sh" 2>&1); RC=$?
ok "measure-activation.sh stops at a refused re-upload (rc $RC)" "$([ "$RC" = 1 ] && [ "$(says 'no activation was measured')" = 1 ] && [ "$(says 'after the up')" = 0 ] && echo 1 || echo 0)"
echo "$fails failing check(s)"
exit "$fails"
