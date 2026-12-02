#!/bin/bash
# Test of lib.sh site_recorded / site_vars: an existing site's recorded hostname, Custom Domain and zone
# win over the computed ones, so an update, import or remove never re-keys its site map entry or moves its
# Custom Domain to another zone. A stand-in terraform answers by STUB_MODE. No account, no network.
#   deploy/wfp/tests/recorded-host-test.sh
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin"
cat > "$T/bin/terraform" <<'SH'
#!/bin/sh
# STUB_MODE: apex (ggc.sh on its own zone), phasea (workers.dev, no domain), none (never applied),
# nozone (a Custom Domain whose state shows no zone_id), held (phasea with a recorded data hold, #515)
case "$STUB_MODE:$*" in
  apex:"output -raw hostname") printf ggc.sh ;;
  apex:"state list") printf 'cloudflare_r2_bucket.media\ncloudflare_workers_custom_domain.site[0]\ncloudflare_workers_kv.entry\n' ;;
  apex:"state show -no-color cloudflare_workers_custom_domain.site[0]") printf '    hostname    = "ggc.sh"\n    zone_id     = "8a3456a9f80165678f7fca9f7c913e0b"\n    zone_name   = "ggc.sh"\n' ;;
  listfail:"output -raw hostname") printf wp-blog.example.workers.dev ;;
  phasea:"output -raw hostname"|held:"output -raw hostname") printf wp-blog.example.workers.dev ;;
  held:"output -raw data_hold") printf 'blog/aaaaaaaaaaaa-20261114T044525Z.ndjson' ;;
  held:"state list") printf 'cloudflare_r2_bucket.media\ncloudflare_workers_kv.entry\n' ;;
  phasea:"state list") printf 'cloudflare_r2_bucket.media\ncloudflare_workers_kv.entry\n' ;;
  none:"output -raw hostname") echo "No outputs found" >&2; exit 1 ;;
  nozone:"output -raw hostname") printf shop.example.org ;;
  nozone:"state list") printf 'cloudflare_workers_custom_domain.site[0]\n' ;;
  nozone:"state show -no-color cloudflare_workers_custom_domain.site[0]") printf '    hostname = "shop.example.org"\n' ;;
  *) exit 1 ;;
esac
SH
chmod +x "$T/bin/terraform"
export PATH="$T/bin:$PATH" WFP_STATE=local
# shellcheck disable=SC1090,SC1091
. "$HERE/../lib.sh"
fails=0
check() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1: got [$2], want [$3]"; fails=$((fails + 1)); fi; }
run() { STUB_MODE=$1; export STUB_MODE; REC_VARS=(); site_vars "$2" sub kv1 && echo "${REC_VARS[*]}"; }
check "apex: the recorded hostname, Custom Domain and its own zone" "$(run apex ggc)" \
  "-var name=ggc -var hostname=ggc.sh -var kv_namespace_id=kv1 -var custom_domain=true -var zone_id=8a3456a9f80165678f7fca9f7c913e0b -var data_hold="
check "apex: WFP_CUSTOM_DOMAIN=0 does not drop the recorded domain" "$(WFP_CUSTOM_DOMAIN=0 run apex ggc)" \
  "-var name=ggc -var hostname=ggc.sh -var kv_namespace_id=kv1 -var custom_domain=true -var zone_id=8a3456a9f80165678f7fca9f7c913e0b -var data_hold="
check "phase A: the recorded workers.dev host, no domain, no zone" "$(run phasea blog)" \
  "-var name=blog -var hostname=wp-blog.example.workers.dev -var kv_namespace_id=kv1 -var custom_domain=false -var data_hold="
# #515: a recorded data hold goes to every apply, so an apply that does not mean to clear it keeps it.
check "held: the recorded data hold is passed on" "$(run held blog)" \
  "-var name=blog -var hostname=wp-blog.example.workers.dev -var kv_namespace_id=kv1 -var custom_domain=false -var data_hold=blog/aaaaaaaaaaaa-20261114T044525Z.ndjson"
check "never applied: the computed host (phase A)" "$(run none three)" \
  "-var name=three -var hostname=wp-three.sub.workers.dev -var kv_namespace_id=kv1 -var custom_domain=false -var data_hold="
STUB_MODE=nozone; export STUB_MODE
out=$(site_vars shop sub kv1 2>&1); rc=$?
check "a Custom Domain with no zone in the state stops" "$rc:$(printf '%s' "$out" | grep -c 'no zone_id')" "1:1"
# The callers use it: an update and a remove read the recorded values.
check "site update, remove, import, restore and schedule (#533) use site_vars" "$(grep -c 'site_vars "\$s" "\$SUB" "\$KV_ID"' "$HERE/../site")" "5"
check "site.sh down uses site_vars" "$(grep -c 'site_vars "\$s" "\$SUB" "\$KV_ID"' "$HERE/../site.sh")" "1"
# The update's applies (the #533 token apply, the new build, the rollback), the #515 hold, and site restore's clear.
# Since #273 site import applies nothing: its bucket key is a temporary R2 credential.
check "site update (with its #533 token apply) and restore apply the recorded vars (site import applies nothing, #273)" "$(grep -c 'REC_VARS\[@\]' "$HERE/../site")" "5"
check "site import runs no terraform apply" "$(sed -n '/^import_one() {/,/^}/p' "$HERE/../site" | grep -c 'tfr site apply')" "0"
STUB_MODE=apex; export STUB_MODE SUB=sub; site_vars ggc sub kv1
check "site_key: the recorded key after site_vars" "$(site_key ggc)" "ggc.sh"
check "site_key: another site is still computed" "$(site_key blog)" "wp-blog.sub.workers.dev"
# entry_build, entry_config_hash, entry_data_hold (#515), site_footprint and entry_by_core (#294: who wrote the entry) each read site_key.
check "entry_build, entry_config_hash, entry_data_hold, site_footprint and entry_by_core read site_key" "$(grep -c 'site_key "\$1"\|site_key "\$s"' "$HERE/../lib.sh")" "6"
check "site remove reads the recorded values before its footprint" "$(grep -c 'so the footprint checks the right entry' "$HERE/../site")" "1"
# #1590: b-dosql is KNOWN only when the state list SUCCEEDED and has no oc[0]. A failed list reads as the default kind
# but must not be known, or a kind a site could skip its Hyperdrive step on a 403 and report every part gone.
STUB_MODE=phasea; export STUB_MODE; REC_VARS=(); site_vars blog sub kv1 >/dev/null
check "#1590 a state list that succeeded with no oc[0] is a KNOWN b-dosql site" "$(site_b_known && echo known || echo not)" "known"
STUB_MODE=listfail; export STUB_MODE; REC_VARS=(); site_vars blog sub kv1 >/dev/null
check "#1590 a state list that FAILED is not known b-dosql" "$(site_b_known && echo known || echo not)" "not"
# The caller's rule (site, site.sh), then a 403 on the Hyperdrive list: the step must still FAIL closed.
unset SITE_B_KNOWN; ! site_b_known || export SITE_B_KNOWN=1
api() { printf '{}\n403'; }; api_code() { api "$@" | tail -1; }
hd_delete blog >/dev/null 2>&1; rc=$?
check "#1590 state list fails, then a 403: hd_delete FAILS closed" "$([ "$rc" != 0 ] && echo closed || echo skipped)" "closed"
STUB_MODE=phasea; export STUB_MODE; REC_VARS=(); site_vars blog sub kv1 >/dev/null
unset SITE_B_KNOWN; ! site_b_known || export SITE_B_KNOWN=1
hd_delete blog >/dev/null 2>&1; rc=$?
check "#1590 control: a read list and no oc[0], then a 403: skipped" "$([ "$rc" = 0 ] && echo skipped || echo closed)" "skipped"
echo "$fails failing case(s)"
exit $fails
