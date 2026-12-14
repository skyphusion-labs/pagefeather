#!/bin/bash
# The stack names of deploy/wfp are overridable (cf1209, pagefeather#2069), offline.
#   deploy/wfp/tests/stack-names-test.sh
# A run on an account that holds ANOTHER stack (a test account next to the production names) names its own outbound Worker,
# site map and state bucket: WFP_OUTBOUND, WFP_SITEMAP_TITLE, WFP_STATE_BUCKET. Unset, every name is the one it always was.
# - the rendered outbound and dispatcher configs carry the outbound name (default and override), and no placeholder is left;
# - TF_VAR_sitemap_title follows WFP_SITEMAP_TITLE, and a stale one is dropped when it is unset;
# - tfr writes the state bucket into backend_override.tf (default and override);
# - a bad name stops the caller (exit 2) before any write.
# Exits 0 only when every check holds. Needs bash and python3.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
fails=0
ok() { if [ "$2" = 1 ]; then echo "PASS $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi; }
render() {  # render <env assignments...>: prints "<outbound config name line>|<dispatcher service>|<placeholders left>"
  env -i PATH="$PATH" HOME="$HOME" "$@" bash -c '
    . "$1/../lib.sh" || exit 2
    o=$(render_outbound | sed -n "s/^name = \"\(.*\)\"$/\1/p")
    d=$(render_dispatcher site1 kvid | sed -n "s/.*service = \"\([^\"]*\)\".*/\1/p")
    left=$( { render_outbound; render_dispatcher site1 kvid; } | grep -c "@[A-Z_]*@")
    echo "$o|$d|$left"' _ "$HERE" 2>/dev/null
}
d=$(render ACCOUNT_ID=a)
ok "default: the outbound Worker is wp-wfp-outbound in its own config and in the dispatcher's, no placeholder left" "$([ "$d" = "wp-wfp-outbound|wp-wfp-outbound|0" ] && echo 1 || echo 0)"
d=$(render ACCOUNT_ID=a WFP_OUTBOUND=cf1209-wfp-outbound)
ok "WFP_OUTBOUND=cf1209-wfp-outbound renames both" "$([ "$d" = "cf1209-wfp-outbound|cf1209-wfp-outbound|0" ] && echo 1 || echo 0)"
probe() {
  env -i PATH="$PATH" HOME="$HOME" ACCOUNT_ID=a "$@" bash -c '
    . "$1/../lib.sh" || exit 2
    render_dispatcher "${WFP_PROBE#wp-}" kvid | sed -n "s/^name = //p"
  ' _ "$HERE"
}
ok "default stale-entry probe is wp-probe" "$([ "$(probe)" = '"wp-probe"' ] && echo 1 || echo 0)"
ok "dedicated stale-entry probe gets its own name" "$([ "$(probe WFP_PROBE=wp-wfp-probe-fixture)" = '"wp-wfp-probe-fixture"' ] && echo 1 || echo 0)"
probe WFP_PROBE=wp-site1 >/dev/null 2>&1
ok "a probe override cannot take a site dispatcher name" "$([ $? = 2 ] && echo 1 || echo 0)"
tv() { env -i PATH="$PATH" HOME="$HOME" "$@" bash -c '. "$1/../lib.sh" || exit 2; echo "${TF_VAR_sitemap_title:-unset}"' _ "$HERE" 2>/dev/null; }
ok "default: no TF_VAR_sitemap_title (the Terraform default wp-wfp-sites stands)" "$([ "$(tv ACCOUNT_ID=a)" = unset ] && echo 1 || echo 0)"
ok "WFP_SITEMAP_TITLE=cf1209-wfp-sites becomes TF_VAR_sitemap_title" "$([ "$(tv ACCOUNT_ID=a WFP_SITEMAP_TITLE=cf1209-wfp-sites)" = cf1209-wfp-sites ] && echo 1 || echo 0)"
ok "a stale TF_VAR_sitemap_title in the caller's environment is dropped when WFP_SITEMAP_TITLE is unset" "$([ "$(tv ACCOUNT_ID=a TF_VAR_sitemap_title=stale)" = unset ] && echo 1 || echo 0)"
ok "terraform/shared has the variable with the production title as its default" "$(grep -q 'variable "sitemap_title"' "$HERE/../terraform/shared/main.tf" && grep -q 'default     = "wp-wfp-sites"' "$HERE/../terraform/shared/main.tf" && grep -q 'title      = var.sitemap_title' "$HERE/../terraform/shared/main.tf" && echo 1 || echo 0)"
bk() {  # bk <env...>: the bucket tfr writes into backend_override.tf (terraform is a stub that does nothing); runs on a COPY, never the real tree (RV-2072 N2)
  local w c; w=$(mktemp -d); c=$w/wfp; mkdir -p "$w/bin"; cp -R "$HERE/.." "$c" 2>/dev/null; rm -f "$c/terraform/shared/backend_override.tf"
  printf '#!/bin/bash\nexit 0\n' > "$w/bin/terraform"; chmod +x "$w/bin/terraform"
  env -i PATH="$w/bin:$PATH" HOME="$HOME" "$@" WFP_STATE=r2 bash -c '. "$1/lib.sh" || exit 2; tfr_init shared' _ "$c" >/dev/null 2>&1
  sed -n 's/^ *bucket *= *"\(.*\)"$/\1/p' "$c/terraform/shared/backend_override.tf" 2>/dev/null
  rm -rf "$w"
}
stale() {  # stale <lib dir>: tfr twice on one clone, the default stack first, then the cf1209 stack; prints the bucket and the account left in the file
  local w c; w=$(mktemp -d); c=$w/wfp; mkdir -p "$w/bin"; cp -R "$1" "$c" 2>/dev/null; rm -f "$c/terraform/shared/backend_override.tf"
  printf '#!/bin/bash\nexit 0\n' > "$w/bin/terraform"; chmod +x "$w/bin/terraform"
  env -i PATH="$w/bin:$PATH" HOME="$HOME" ACCOUNT_ID=aaaa WFP_STATE=r2 bash -c '. "$1/lib.sh" || exit 2; tfr_init shared' _ "$c" >/dev/null 2>&1
  env -i PATH="$w/bin:$PATH" HOME="$HOME" ACCOUNT_ID=bbbb WFP_STATE_BUCKET=cf1209-tfstate WFP_STATE=r2 bash -c '. "$1/lib.sh" || exit 2; tfr_init shared' _ "$c" >/dev/null 2>&1
  sed -n 's/^ *bucket *= *"\(.*\)"$/\1/p; s|^.*s3 = "https://\([a-z]*\)\..*$|\1|p' "$c/terraform/shared/backend_override.tf" 2>/dev/null | tr '\n' ' '
  rm -rf "$w"
}
ok "default: the state bucket is wp-on-cf-tfstate" "$([ "$(bk ACCOUNT_ID=a)" = wp-on-cf-tfstate ] && echo 1 || echo 0)"
ok "WFP_STATE_BUCKET=cf1209-tfstate is the state bucket" "$([ "$(bk ACCOUNT_ID=a WFP_STATE_BUCKET=cf1209-tfstate)" = cf1209-tfstate ] && echo 1 || echo 0)"
ok "a stale backend_override.tf (default stack, account aaaa) is replaced by the cf1209 stack: bucket cf1209-tfstate, account bbbb (cf1209 N1)" "$([ "$(stale "$HERE/..")" = "cf1209-tfstate bbbb " ] && echo 1 || echo 0)"
mb=$(mktemp -d); cp -R "$HERE/.." "$mb/wfp" 2>/dev/null
python3 -I - "$mb/wfp/lib.sh" <<'PY'
import sys
s = open(sys.argv[1]).read()
old = '[ "$(cat "$WFP/terraform/$r/backend_override.tf" 2>/dev/null)" = "$want" ] ||'
assert s.count(old) == 1
open(sys.argv[1], "w").write(s.replace(old, '[ -f "$WFP/terraform/$r/backend_override.tf" ] ||'))
PY
ok "MUTANT the stale file is kept again (written only when absent): the old bucket stays, so the test above can go red" "$([ "$(stale "$mb/wfp")" = "wp-on-cf-tfstate aaaa " ] && echo 1 || echo 0)"
rm -rf "$mb"
for v in WFP_OUTBOUND 'WFP_SITEMAP_TITLE' WFP_STATE_BUCKET; do
  for bad in 'UPPER' 'a b' 'x' '-lead' 'trail-' 'a/b' 'q";x'; do
    env -i PATH="$PATH" HOME="$HOME" ACCOUNT_ID=a "$v=$bad" bash -c '. "$1/../lib.sh"' _ "$HERE" >/dev/null 2>&1; rc=$?
    ok "$v=[$bad] stops the caller with exit 2" "$([ "$rc" = 2 ] && echo 1 || echo 0)"
  done
done
env -i PATH="$PATH" HOME="$HOME" ACCOUNT_ID=a WFP_OUTBOUND=cf1209-wfp-outbound bash -c '. "$1/../lib.sh"' _ "$HERE" >/dev/null 2>&1
ok "positive control: a good override does not stop the caller" "$([ $? = 0 ] && echo 1 || echo 0)"
# a mutant: the check removed lets a bad name through (the test can go red)
m=$(mktemp -d); cp -R "$HERE/.." "$m/wfp" 2>/dev/null; mkdir -p "$m/wfp/tests"
python3 -I - "$m/wfp/lib.sh" <<'PY'
import sys
s = open(sys.argv[1]).read()
old = 'if [ -n "${!_n:-}" ] && ! [[ "${!_n}" =~ ^[a-z0-9][a-z0-9-]{1,50}[a-z0-9]$ ]]; then'
assert s.count(old) == 1
open(sys.argv[1], "w").write(s.replace(old, "if false; then"))
PY
env -i PATH="$PATH" HOME="$HOME" ACCOUNT_ID=a WFP_OUTBOUND=UPPER bash -c '. "$1/lib.sh"' _ "$m/wfp" >/dev/null 2>&1; rc=$?
ok "MUTANT the name check removed: a bad name gets through (rc 0), so the checks above can go red" "$([ "$rc" = 0 ] && echo 1 || echo 0)"
rm -rf "$m"
echo "$fails failing case(s)"; [ "$fails" = 0 ]
