#!/usr/bin/env bash
# PACK_STORE_DEFAULT is checked at the one function that prints it (deploy/lib/pack-store.sh pack_store_var), so no door
# can render a hostile value (pagefeather#3222, found in review of #3216). The hostile value is a quote plus a newline plus a
# second TOML line: unchecked, it became two lines at rc 0 in a kind a render of deploy/wfp.
# Doors: pack_store_var itself (refuses a bad default); render_conf (deploy.sh's variants); render_user_a (wfp kind a) and
# pack_store_wfp_var (wfp kind b), which both clear the default before they render: deploy/wfp renders only a value the operator set.
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
fails=0
ok() { if [ "$2" = 1 ]; then echo "  ok   $1"; else echo "  FAIL $1"; fails=$((fails+1)); fi; }
T=$(mktemp -d "${TMPDIR:-/tmp}/pack-store-test.XXXXXX")
trap 'rm -rf "$T"' EXIT
APP="$ROOT/runtime"
COMPAT=$(sed -n 's/^compatibility_date = "\(.*\)"/\1/p' "$APP/wrangler.toml" | head -1)
HOSTILE=$'on"\nEVIL = "1'
# hit <out>: 1 when the injected second line reached the output.
injected() { grep -q 'EVIL' "$1" && echo 1 || echo 0; }

echo "1. pack_store_var: on, off and unset render; anything else is refused and never printed"
pv() { env -i PATH="$PATH" ROOT="$ROOT" "$@" bash -c '. "$ROOT/deploy/lib/pack-store.sh"; pack_store_var'; }
ok "PACK_STORE_DEFAULT=on renders PACK_STORE = \"on\"" "$([ "$(pv PACK_STORE_DEFAULT=on 2>&1)" = 'PACK_STORE = "on"' ] && echo 1 || echo 0)"
ok "PACK_STORE_DEFAULT=off renders PACK_STORE = \"off\"" "$([ "$(pv PACK_STORE_DEFAULT=off 2>&1)" = 'PACK_STORE = "off"' ] && echo 1 || echo 0)"
ok "both unset renders nothing, rc 0" "$(o=$(pv 2>&1); rc=$?; [ $rc = 0 ] && [ -z "$o" ] && echo 1 || echo 0)"
for bad in yes ON 1 'on ' "$HOSTILE"; do
  pv PACK_STORE_DEFAULT="$bad" > "$T/o" 2> "$T/e"; rc=$?
  ok "PACK_STORE_DEFAULT=$(printf %q "$bad") is refused: rc $rc, nothing on stdout, the variable named, the value not echoed" "$([ $rc != 0 ] && [ ! -s "$T/o" ] && grep -q 'PACK_STORE_DEFAULT must be on, off or unset' "$T/e" && [ "$(injected "$T/e")" = 0 ] && echo 1 || echo 0)"
done
pv PACK_STORE=on PACK_STORE_DEFAULT="$HOSTILE" > "$T/o" 2> "$T/e"; rc=$?
ok "a good PACK_STORE does not excuse a hostile default: refused (rc $rc), nothing printed" "$([ $rc != 0 ] && [ ! -s "$T/o" ] && echo 1 || echo 0)"
ok "an operator PACK_STORE=off still beats a good default on" "$([ "$(pv PACK_STORE=off PACK_STORE_DEFAULT=on 2>&1)" = 'PACK_STORE = "off"' ] && echo 1 || echo 0)"

echo "2. render_conf (deploy.sh, and the core of wfp kind a): the hostile default fails the render, rc not 0, no second line"
for v in a b-dosql; do
  env -i PATH="$PATH" HOME="$T" ROOT="$ROOT" APP="$APP" COMPAT="$COMPAT" NAME=pfps VARIANT=$v LOCATION=wnam \
    SITE_ORIGIN=https://pfps.example.workers.dev BUCKET=MEDIA_BUCKET AI=0 PLACEMENT=aws:us-west-2 THROWAWAY=1 PACK_STORE_DEFAULT="$HOSTILE" bash -c '
      . "$ROOT/deploy/a-settings.sh"; . "$ROOT/deploy/observability.sh"; . "$ROOT/deploy/render-conf.sh"
      out() { echo STUB; }
      cd "$APP" && render_conf' > "$T/o" 2> "$T/e"; rc=$?
  ok "$v: render_conf refuses (rc $rc), no EVIL line, the variable named" "$([ $rc != 0 ] && [ "$(injected "$T/o")" = 0 ] && grep -q 'PACK_STORE_DEFAULT must be on, off or unset' "$T/e" && echo 1 || echo 0)"
done

echo "3. deploy/wfp kind a (render_user_a): deploy.sh's default is cleared first, as for kind b; only an operator PACK_STORE renders"
wa() { env -i PATH="$PATH" HOME="$T" ACCOUNT_ID=x MYSQL_HOST=h.example MYSQL_DATABASE=d MYSQL_USER=u MYSQL_PASSWORD=p PLACEMENT=azure:westus2 \
  WFP_NAMESPACE=wp-wfp ROOT="$ROOT" "$@" bash -c '
  cd "$ROOT"; . deploy/wfp/lib.sh >/dev/null 2>&1; out() { echo stub; }
  render_user_a pfps https://pfps.example.workers.dev'; }
for d in on off "$HOSTILE" yes; do
  wa PACK_STORE_DEFAULT="$d" > "$T/o" 2> "$T/e"; rc=$?
  ok "kind a: PACK_STORE_DEFAULT=$(printf %q "$d") renders no PACK_STORE line and no EVIL line (rc $rc)" "$([ $rc = 0 ] && ! grep -q 'PACK_STORE' "$T/o" && [ "$(injected "$T/o")" = 0 ] && echo 1 || echo 0)"
done
wa PACK_STORE=on PACK_STORE_DEFAULT=off > "$T/o" 2> "$T/e"; rc=$?
ok "kind a: the control, an operator PACK_STORE=on, renders PACK_STORE = \"on\" whatever the default (rc $rc): the checks above are not the harness's" "$([ $rc = 0 ] && grep -qx 'PACK_STORE = "on"' "$T/o" && echo 1 || echo 0)"
wa PACK_STORE=bogus > "$T/o" 2> "$T/e"; rc=$?
ok "kind a: a bad operator PACK_STORE is still refused (rc $rc)" "$([ $rc != 0 ] && grep -q 'PACK_STORE must be on, off or unset' "$T/e" && echo 1 || echo 0)"

echo "4. deploy/wfp kind b (pack_store_wfp_var): Workers for Platforms is Paid, the default is cleared first, nothing hostile prints"
wb() { env -i PATH="$PATH" HOME="$T" ROOT="$ROOT" "$@" bash -c 'cd "$ROOT"; . deploy/wfp/lib.sh >/dev/null 2>&1; pack_store_wfp_var'; }
wb PACK_STORE_DEFAULT="$HOSTILE" > "$T/o" 2> "$T/e"; rc=$?
ok "kind b: a hostile default prints nothing (rc $rc)" "$([ $rc = 0 ] && [ ! -s "$T/o" ] && echo 1 || echo 0)"
wb PACK_STORE=on PACK_STORE_DEFAULT="$HOSTILE" > "$T/o" 2> "$T/e"; rc=$?
ok "kind b: PACK_STORE=on with a hostile default renders only the operator's line (rc $rc)" "$([ $rc = 0 ] && [ "$(cat "$T/o")" = 'PACK_STORE = "on"' ] && echo 1 || echo 0)"

echo "5. deploy.sh resets the default itself, so the environment never reaches a deploy.sh render"
ok "deploy.sh assigns PACK_STORE_DEFAULT= before the first use" "$(awk '/^PACK_STORE_DEFAULT=$/ {a=NR} /PACK_STORE_DEFAULT=(on|\$)/ && !/^PACK_STORE_DEFAULT=$/ && !f {f=NR} END {print (a && (!f || a < f))}' "$ROOT/deploy/deploy.sh")"

[ "$fails" = 0 ] && echo "all ok" || { echo "$fails FAILED"; exit 1; }
