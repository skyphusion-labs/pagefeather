#!/bin/bash
# Test of the deploy/wfp Access gate wiring (#1700): access.tf declares the audience, the team and the hostname the
# Worker needs, lib.sh access_gate_env reads them from terraform/shared and passes them only when access_enabled and
# only to the covered hostname, access_gate_vars renders them, and the two paths that render a user Worker call it.
# No account, no network, no terraform run.
#   deploy/wfp/tests/access-gate-wiring-test.sh [another lib.sh]
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
LIB=${1:-$HERE/../lib.sh}
# shellcheck disable=SC1090
. "$LIB"
fails=0
ok() { if [ "$2" = 1 ]; then echo "PASS $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi; }
AUD=$(printf 'a%.0s' $(seq 1 32))
R=https://wp-one.sub.workers.dev
# The shared workspace's outputs, as terraform output -json prints them.
OUT_ON="{\"wp_admin_access_app_aud\":{\"value\":\"$AUD\"},\"wp_admin_access_team\":{\"value\":\"myteam\"},\"wp_admin_access_hostname\":{\"value\":\"shop.example.com\"},\"kv_namespace_id\":{\"value\":\"x\"}}"
OUT_OFF='{"wp_admin_access_app_aud":{"value":null},"wp_admin_access_team":{"value":null},"wp_admin_access_hostname":{"value":null},"kv_namespace_id":{"value":"x"}}'
OUT_OLD='{"kv_namespace_id":{"value":"x"}}'
OUT_NOTEAM="{\"wp_admin_access_app_aud\":{\"value\":\"$AUD\"},\"wp_admin_access_team\":{\"value\":\"\"},\"wp_admin_access_hostname\":{\"value\":\"shop.example.com\"}}"
# gate <outputs> <host> [env...]: prints "AUD TEAM rc" as the function leaves them.
gate() {
  local out=$1 host=$2; shift 2
  ( tfr() { printf '%s' "$out"; }
    for kv in "$@"; do export "${kv?}"; done
    access_gate_env "$host" 2>/dev/null; rc=$?
    echo "${ACCESS_AUD:-} ${ACCESS_TEAM:-} $rc" )
}
[ "$(gate "$OUT_ON" shop.example.com)" = "$AUD myteam 0" ]; ok "access_enabled, the covered hostname: ACCESS_AUD and ACCESS_TEAM are passed" "$([ $? = 0 ] && echo 1 || echo 0)"
[ "$(gate "$OUT_ON" other.example.com)" = "  0" ]; ok "access_enabled, another site's hostname: nothing is passed (the application covers one hostname)" "$([ $? = 0 ] && echo 1 || echo 0)"
[ "$(gate "$OUT_OFF" shop.example.com)" = "  0" ]; ok "access_enabled false (null outputs): nothing is passed" "$([ $? = 0 ] && echo 1 || echo 0)"
[ "$(gate "$OUT_OLD" shop.example.com)" = "  0" ]; ok "a state with no access outputs: nothing is passed" "$([ $? = 0 ] && echo 1 || echo 0)"
[ "$(gate 'not json' shop.example.com)" = "  2" ]; ok "outputs that do not read (not JSON): refused (rc 2, #5244)" "$([ $? = 0 ] && echo 1 || echo 0)"
[ "$(gate '[]' shop.example.com)" = "  2" ]; ok "outputs that are not a JSON object: refused (rc 2)" "$([ $? = 0 ] && echo 1 || echo 0)"
got=$( tfr() { return 1; }; access_gate_env shop.example.com 2>&1; echo "rc $?" )
ok "a failed read of the outputs: refused (rc 2) and says the read failed" "$(printf '%s\n' "$got" | grep -qx 'rc 2' && printf '%s\n' "$got" | grep -q 'did not read' && echo 1 || echo 0)"
OUT_NOHOST="{\"wp_admin_access_app_aud\":{\"value\":\"$AUD\"},\"wp_admin_access_team\":{\"value\":\"myteam\"}}"
[ "$(gate "$OUT_NOHOST" shop.example.com)" = "  2" ]; ok "an audience with no hostname: refused (rc 2)" "$([ $? = 0 ] && echo 1 || echo 0)"
[ "$(gate "${OUT_ON/$AUD/short}" shop.example.com)" = "  2" ]; ok "a malformed audience: refused (rc 2)" "$([ $? = 0 ] && echo 1 || echo 0)"
[ "$(gate "$OUT_NOTEAM" other.example.com)" = "  2" ]; ok "values only partly there: refused for another hostname too" "$([ $? = 0 ] && echo 1 || echo 0)"
got=$( tfr() { printf '%s' "$OUT_NOTEAM"; }; access_gate_check 2>/dev/null; echo "$?" )
ok "access_gate_check (start of add and update) refuses a half-set value" "$([ "$got" = 2 ] && echo 1 || echo 0)"
got=$( tfr() { printf '%s' "$OUT_ON"; }; shared_outputs_read; tfr() { return 1; }; access_gate_env shop.example.com 2>/dev/null; echo "${ACCESS_TEAM:-} $?" )
ok "the kept answer is used: no second read" "$([ "$got" = 'myteam 0' ] && echo 1 || echo 0)"
got=$(SHARED_OUTPUTS="$OUT_ON" bash -c '. "$0"; tfr() { return 1; }; access_gate_env shop.example.com 2>/dev/null; echo "${ACCESS_TEAM:-}-$?"' "$LIB")
ok "a SHARED_OUTPUTS from the environment is not used" "$([ "$got" = '-2' ] && echo 1 || echo 0)"
got=$( export SHARED_OUTPUTS=x; tfr() { printf '%s' "$OUT_ON"; }; . "$LIB"; tfr() { printf '%s' "$OUT_ON"; }; shared_outputs_read; env | grep -c '^SHARED_OUTPUTS=' )
ok "the kept answer is never exported" "$([ "$got" = 0 ] && echo 1 || echo 0)"
[ "$(gate "$OUT_NOTEAM" shop.example.com)" = "  2" ]; ok "access_enabled with no team: refused (rc 2), never a half-set gate" "$([ $? = 0 ] && echo 1 || echo 0)"
[ "$(gate "$OUT_ON" shop.example.com ACCESS_AUD=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb ACCESS_TEAM=mine)" = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb mine 0" ]; ok "values the operator exports win" "$([ $? = 0 ] && echo 1 || echo 0)"

# access_gate_vars and the rendered user Worker.
ok "no ACCESS vars: nothing renders in [vars]" "$(env -u ACCESS_AUD -u ACCESS_TEAM bash -c '. "$0"; render_user one '"$R" "$LIB" | grep -c '^ACCESS_' | grep -qx 0 && echo 1 || echo 0)"
out=$(ACCESS_AUD=$AUD ACCESS_TEAM=myteam render_user one $R)
ok "both set: ACCESS_AUD and ACCESS_TEAM render in [vars]" "$(printf '%s\n' "$out" | sed -n '/^\[vars\]/,/^\[/p' | grep -cE "^ACCESS_AUD = \"$AUD\"\$|^ACCESS_TEAM = \"myteam\"\$" | grep -qx 2 && echo 1 || echo 0)"
ok "only ACCESS_TEAM: the render is refused" "$(env -u ACCESS_AUD ACCESS_TEAM=myteam bash -c '. "$0"; render_user one '"$R" "$LIB" >/dev/null 2>&1 && echo 0 || echo 1)"
ok "only ACCESS_AUD: the render is refused" "$(env -u ACCESS_TEAM ACCESS_AUD=$AUD bash -c '. "$0"; render_user one '"$R" "$LIB" >/dev/null 2>&1 && echo 0 || echo 1)"
ok "a quote in ACCESS_TEAM (TOML injection) is refused" "$(ACCESS_AUD=$AUD ACCESS_TEAM='a"b' render_user one $R >/dev/null 2>&1 && echo 0 || echo 1)"
ok "a short ACCESS_AUD is refused" "$(ACCESS_AUD=short ACCESS_TEAM=myteam render_user one $R >/dev/null 2>&1 && echo 0 || echo 1)"

# update --all runs every site in one shell (update_all): three sites (none, covered, none), only the covered one renders the vars.
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
: > "$T/seen"
tfr() { printf '%s' "$OUT_ON"; }
upd() { # the part of update_one_inner that matters here: access_gate_env for the site's host, then the render
  access_gate_env "$1.example.com" 2>/dev/null || return 1
  printf '%s %s\n' "$1" "$(render_user "$1" "https://$1.example.com" | grep -cE '^ACCESS_(AUD|TEAM) = ')" >> "$T/seen"
}
unset ACCESS_AUD ACCESS_TEAM ACCESS_GATE_DERIVED
update_all upd alpha shop gamma >/dev/null
ok "update --all, three sites (none, covered, none): only the covered one renders the two vars (got: $(tr '\n' ',' < "$T/seen"))" "$([ "$(tr '\n' ',' < "$T/seen")" = 'alpha 0,shop 2,gamma 0,' ] && echo 1 || echo 0)"

# Both render paths call it before render_user. site.sh up calls it after up_recorded, so that it compares the recorded
# hostname (config-hash-test.sh runs both paths and reads the uploaded config).
ok "site.sh up calls access_gate_env after up_recorded and before render_user" "$(awk '/\|\| up_recorded$/{u=NR} /access_gate_env "\$HOST"/{a=NR} /render_user "\$s" "\$ORIGIN"/{r=NR} END{exit !(u && a && r && u < a && a < r)}' "$HERE/../site.sh" && echo 1 || echo 0)"
ok "site update calls access_gate_env before render_user" "$(awk '/access_gate_env "/{a=NR} /render_user "\$s" "\$ORIGIN"/{r=NR} END{exit !(a && r && a < r)}' "$HERE/../site" && echo 1 || echo 0)"

# access.tf: the outputs, the team precondition, the bypass validation, and the destinations (wp-login.php stays).
TF="$HERE/../terraform/shared/access.tf"
ok "access.tf outputs the audience, the team and the hostname, null unless access_enabled" "$(python3 -I - "$TF" <<'PY'
import re, sys
s = open(sys.argv[1]).read()
good = 1
for name, expr in (("wp_admin_access_app_aud", "cloudflare_zero_trust_access_application.wp_admin[0].aud"), ("wp_admin_access_team", "var.access_team"), ("wp_admin_access_hostname", "var.tenant_hostname")):
    m = re.search(r'output "%s" \{\s*value\s*=\s*var\.access_enabled \? %s : null' % (name, re.escape(expr)), s)
    good &= 1 if m else 0
print(good)
PY
)"
ok "access.tf requires access_team when access_enabled (precondition)" "$(python3 -I -c 'import sys; s=open(sys.argv[1]).read(); print(1 if "can(regex(" in s and ", var.access_team))" in s and "operator_allow" in s else 0)' "$TF")"
ok "access.tf keeps wp-admin, wp-admin/* and wp-login.php as destinations of the protect app" "$(python3 -I - "$TF" <<'PY'
import re, sys
s = open(sys.argv[1]).read()
m = re.search(r'resource "cloudflare_zero_trust_access_application" "wp_admin" \{(.*?)\n\}\n', s, re.S)
b = m.group(1) if m else ""
print(1 if all(('uri = "${var.tenant_hostname}/%s"' % d) in b for d in ("wp-admin", "wp-admin/*", "wp-login.php")) else 0)
PY
)"
ok "admin_bypass_paths may hold only the two paths the Worker leaves open" "$(grep -q 'contains(\["wp-admin/admin-ajax.php", "wp-admin/admin-post.php"\], p)' "$TF" && echo 1 || echo 0)"
echo "$fails failing check(s)"
exit $fails
