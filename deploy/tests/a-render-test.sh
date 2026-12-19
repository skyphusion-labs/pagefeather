#!/usr/bin/env bash
# deploy.sh's variant-a config against the measured bench config (#666). Every #296 run used a hand-made
# config (deploy/tests/a-render/bench.toml, ids replaced), because deploy.sh rendered none of the object-cache,
# lazy-loading or overflow settings. This renders deploy.sh's config (render_conf, deploy/render-conf.sh) with
# a stub out() and no Terraform, and compares it with the bench config setting by setting (canon.py).
#
# The inputs a site chooses are given to match the bench: PLACEMENT (the database region), OBSERVABILITY=full
# (the bench logged every request), the media bucket. Nothing else is set: the measured settings must come
# from the DEFAULTS. Lines allowed in the render only: SITE_ORIGIN and HTTP_ALLOW_HOSTS, which deploy.sh
# always writes (the bench ran on the runtime defaults for both), and SITE_NAME (#1098, the deploy name).
# SITE_TITLE is the same kind of line when a run sets it. The benches do not record a blog title.
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
HERE="$ROOT/deploy/tests/a-render"
fails=0
# #721: enable_request_signal was added after the #296 benches ran. The benches stay the record; the comparison maps the
# render's flags line back to theirs (benchflags), and section 8 asserts the flag itself.
benchflags() { sed 's/^- compatibility_flags = \["nodejs_compat", "enable_request_signal"\]$/- compatibility_flags = ["nodejs_compat"]/'; }
ok() { if [ "$2" = 1 ]; then echo "  ok   $1"; else echo "  FAIL $1"; fails=$((fails+1)); fi; }
T=$(mktemp -d "${TMPDIR:-/tmp}/a-render-test.XXXXXX")
trap 'rm -rf "$T"' EXIT
APP="$ROOT/runtime"
COMPAT=$(sed -n 's/^compatibility_date = "\(.*\)"/\1/p' "$APP/wrangler.toml" | head -1)

# render <out.toml> [VAR=value ...]: deploy.sh's variant-a config for site pfa-render, in a clean environment.
render() {
  local dst=$1; shift
  # shellcheck disable=SC2016  # the script expands in the child shell, from the env -i values
  env -i PATH="$PATH" HOME="$T" ROOT="$ROOT" APP="$APP" COMPAT="$COMPAT" NAME=pfa-render VARIANT=a LOCATION=wnam \
    SITE_ORIGIN=https://pfa-render.example.workers.dev BUCKET=MEDIA_BUCKET AI=0 \
    PLACEMENT=aws:us-west-2 OBSERVABILITY=full THROWAWAY=1 "$@" bash -c '
      set -e
      . "$ROOT/deploy/a-settings.sh"; . "$ROOT/deploy/observability.sh"; . "$ROOT/deploy/render-conf.sh"
      out() { case "$1" in hyperdrive_id) echo HYPERDRIVE_ID ;; oc_kv_id) echo OC_KV_ID ;; *) echo "out: no stub for $1" >&2; return 1 ;; esac; }
      a_settings_check "$VARIANT"
      cd "$APP" && render_conf' > "$dst" 2> "$T/render.err"
}
# compare <render.toml> <bench.toml> <label>: equal settings, apart from the two render-only lines.
compare() {
  python3 -I "$HERE/canon.py" "$1" | benchflags | grep -vE '^vars (SITE_ORIGIN|HTTP_ALLOW_HOSTS|SITE_NAME|SITE_TITLE) = |^triggers crons = \[\]$' > "$T/r.canon"
  python3 -I "$HERE/canon.py" "$2" > "$T/b.canon"
  if diff -u "$T/b.canon" "$T/r.canon" > "$T/d"; then ok "$3" 1; else sed 's/^/        /' "$T/d"; ok "$3 (above: - the bench, + deploy.sh)" 0; fi
}

echo "1. the defaults render the measured site: the overflow bench without its overflow vars (#1277: the pool is off by default) plus the two #296 step 3 defaults (OCV and HPOS cache on) and the cron driver (#1165)"
render "$T/a.toml"; rc=$?
ok "render_conf ran (rc $rc)" "$([ $rc = 0 ] && echo 1 || echo 0)"; [ $rc = 0 ] || cat "$T/render.err"
# #1098: the deploy name is the title default. A chosen title is one more line. A bad one is refused.
ok "#1098 variant a renders SITE_NAME (the deploy name) and no SITE_TITLE" "$(grep -qx 'SITE_NAME = "pfa-render"' "$T/a.toml" && ! grep -q '^SITE_TITLE = ' "$T/a.toml" && echo 1 || echo 0)"
render "$T/title.toml" SITE_TITLE='North Shop'; rc=$?
ok "#1098 SITE_TITLE=North Shop renders that line (rc $rc)" "$([ $rc = 0 ] && grep -qx 'SITE_TITLE = "North Shop"' "$T/title.toml" && echo 1 || echo 0)"
render "$T/qtitle.toml" SITE_TITLE='North "Shop"'; rc=$?
want=$(python3 -I -c 'print("SITE_TITLE = \"North \\\"Shop\\\"\"")')
ok "#1098 a quote in SITE_TITLE is escaped (rc $rc)" "$([ $rc = 0 ] && grep -qxF "$want" "$T/qtitle.toml" && echo 1 || echo 0)"
render "$T/badtitle.toml" SITE_TITLE=$'a\nb'; rc=$?
ok "#1098 a SITE_TITLE with a newline is refused (rc $rc)" "$([ $rc != 0 ] && grep -q 'SITE_TITLE must be one line' "$T/render.err" && echo 1 || echo 0)"
# #296: the step 3 series measured arm C (both on) against the bench; the lead ruled them approach A's defaults.
python3 -I "$HERE/canon.py" "$T/a.toml" | benchflags | grep -vE '^vars (SITE_ORIGIN|HTTP_ALLOW_HOSTS|SITE_NAME|SITE_TITLE) = |^triggers crons = \[\]$' > "$T/d.canon"
# #1078: the KV L2 is off by default on approach A (the benches ran with it on, and stay the record): mapped here.
# #1277 (Conrad, 2026-11-21): the overflow pool is OFF by default for approach A (it was on, #1119). The default render is
# the overflow bench WITHOUT its two overflow vars: the cron driver (#1165) still binds PhpRuntime and its migration.
{ python3 -I "$HERE/canon.py" "$HERE/bench-overflow.toml" | sed 's/^vars OBJECT_CACHE_L2 = "on"$/vars OBJECT_CACHE_L2 = "off"/' | grep -vE '^vars PHP_OVERFLOW(_POOL)? = '; echo 'vars OBJECT_CACHE_VERSIONS = "on"'; echo 'vars WOO_HPOS_CACHE = "on"'; echo 'vars A_CRON = "on"'; echo 'triggers crons = ["* * * * *"]'; } | sort > "$T/bd.canon"  # #1165: the cron driver is on by default
if diff -u "$T/bd.canon" <(sort "$T/d.canon") > "$T/d1"; then ok "deploy.sh variant a equals the bench plus the two defaults" 1; else sed 's/^/        /' "$T/d1"; ok "deploy.sh variant a equals the bench plus the two defaults" 0; fi
render "$T/a0.toml" PHP_OVERFLOW=0 A_CRON=0 OBJECT_CACHE_VERSIONS=0 WOO_HPOS_CACHE=off OBJECT_CACHE_L2=1; rc=$? # #1078: the bench ran with L2 on
compare "$T/a0.toml" "$HERE/bench.toml" "with the overflow and cron opt-outs (PHP_OVERFLOW=0, A_CRON=0) and both set off, deploy.sh variant a equals the #666 bench config exactly"

echo "2. PHP_OVERFLOW=1 renders the overflow run (pool 32, the PhpRuntime binding and its migration)"
# The overflow bench predates the #296 defaults: compared with both off (test 1 covers the defaults).
render "$T/o.toml" PHP_OVERFLOW=1 A_CRON=0 OBJECT_CACHE_VERSIONS=0 WOO_HPOS_CACHE=off OBJECT_CACHE_L2=1; rc=$? # #1078: the bench ran with L2 on
ok "render_conf ran (rc $rc)" "$([ $rc = 0 ] && echo 1 || echo 0)"; [ $rc = 0 ] || cat "$T/render.err"
compare "$T/o.toml" "$HERE/bench-overflow.toml" "deploy.sh variant a with PHP_OVERFLOW=1 equals the overflow bench"

echo "3. the gate can fail: one changed setting is a difference"
python3 -I "$HERE/canon.py" "$HERE/bench.toml" > "$T/b.canon"
python3 -I "$HERE/canon.py" "$HERE/bench-overflow.toml" > "$T/bo.canon"
differs() { # differs <bench.canon> <label> [VAR=value ...]
  local b=$1 label=$2; shift 2
  render "$T/m.toml" "$@" || { ok "$label (the render ran)" 0; return; }
  python3 -I "$HERE/canon.py" "$T/m.toml" | benchflags | grep -vE '^vars (SITE_ORIGIN|HTTP_ALLOW_HOSTS|SITE_NAME|SITE_TITLE) = |^triggers crons = \[\]$' > "$T/m.canon"
  ok "$label" "$(diff -q "$b" "$T/m.canon" >/dev/null && echo 0 || echo 1)"
}
differs "$T/b.canon" "A_CLIENT=mysql2 (index-a.js) differs from the bench" A_CLIENT=mysql2
differs "$T/bo.canon" "PHP_OVERFLOW_POOL=31 differs from the overflow bench" PHP_OVERFLOW=1 PHP_OVERFLOW_POOL=31
differs "$T/b.canon" "OBSERVABILITY=1 (events only) differs from the bench (full)" OBSERVABILITY=1

echo "4. WOO_EXTRAS=off (#667) reaches the rendered [vars], and unset renders nothing"
render "$T/w.toml" WOO_EXTRAS=off; rc=$?
ok "WOO_EXTRAS=off renders vars WOO_EXTRAS = \"off\" (rc $rc)" "$([ $rc = 0 ] && python3 -I "$HERE/canon.py" "$T/w.toml" | grep -qx 'vars WOO_EXTRAS = "off"' && echo 1 || echo 0)"
ok "unset renders no WOO_EXTRAS line" "$(python3 -I "$HERE/canon.py" "$T/a.toml" | grep -q WOO_EXTRAS && echo 0 || echo 1)"

echo "4a. PACK_STORE (#3212): on and off render, unset renders nothing, the b-dosql Free default renders, the operator wins, anything else is refused"
render "$T/ps-on.toml" PACK_STORE=on; rc=$?
ok "PACK_STORE=on renders vars PACK_STORE = \"on\" (rc $rc)" "$([ $rc = 0 ] && python3 -I "$HERE/canon.py" "$T/ps-on.toml" | grep -qx 'vars PACK_STORE = "on"' && echo 1 || echo 0)"
render "$T/ps-off.toml" PACK_STORE=off; rc=$?
ok "PACK_STORE=off renders vars PACK_STORE = \"off\" (rc $rc)" "$([ $rc = 0 ] && python3 -I "$HERE/canon.py" "$T/ps-off.toml" | grep -qx 'vars PACK_STORE = "off"' && echo 1 || echo 0)"
ok "unset renders no PACK_STORE line" "$(python3 -I "$HERE/canon.py" "$T/a.toml" | grep -q PACK_STORE && echo 0 || echo 1)"
render "$T/ps-def.toml" PACK_STORE_DEFAULT=on; rc=$?
ok "the default deploy.sh derives (PACK_STORE_DEFAULT=on) renders vars PACK_STORE = \"on\" (rc $rc)" "$([ $rc = 0 ] && python3 -I "$HERE/canon.py" "$T/ps-def.toml" | grep -qx 'vars PACK_STORE = "on"' && echo 1 || echo 0)"
render "$T/ps-win.toml" PACK_STORE=off PACK_STORE_DEFAULT=on; rc=$?
ok "an operator PACK_STORE=off beats the derived default on (rc $rc)" "$([ $rc = 0 ] && python3 -I "$HERE/canon.py" "$T/ps-win.toml" | grep -qx 'vars PACK_STORE = "off"' && echo 1 || echo 0)"
for bad in 1 yes ON true bogus; do render "$T/ps-bad.toml" PACK_STORE=$bad; rc=$?; ok "PACK_STORE=$bad fails the render and names the variable (rc $rc)" "$([ $rc != 0 ] && grep -q 'PACK_STORE must be on, off or unset' "$T/render.err" && echo 1 || echo 0)"; done

echo "4b. OBJECT_CACHE_L2 (#1078): unset renders off (the approach A default), 1 renders on, anything else is refused"
render "$T/l0.toml"; ok "OBJECT_CACHE_L2 unset renders off" "$(grep -c '^OBJECT_CACHE_L2 = "off"$' "$T/l0.toml")"
render "$T/l1.toml" OBJECT_CACHE_L2=1; ok "OBJECT_CACHE_L2=1 renders on" "$(grep -c '^OBJECT_CACHE_L2 = "on"$' "$T/l1.toml")"
if render "$T/lx.toml" OBJECT_CACHE_L2=on; then ok "OBJECT_CACHE_L2=on (not 0 or 1) is refused" 0; else ok "OBJECT_CACHE_L2=on (not 0 or 1) is refused" "$(grep -c 'OBJECT_CACHE_L2 must be 0 or 1' "$T/render.err")"; fi
echo "5. OBJECT_CACHE_VERSIONS (#668, #686): unset or 1 renders it on (the #296 default); an explicit 0 renders nothing"
render "$T/v.toml" OBJECT_CACHE_VERSIONS=1; rc=$?
ok "OBJECT_CACHE_VERSIONS=1 renders vars OBJECT_CACHE_VERSIONS = \"on\" (rc $rc)" "$([ $rc = 0 ] && python3 -I "$HERE/canon.py" "$T/v.toml" | grep -qx 'vars OBJECT_CACHE_VERSIONS = "on"' && echo 1 || echo 0)"
render "$T/v0.toml" OBJECT_CACHE_VERSIONS=0; rc=$?
ok "OBJECT_CACHE_VERSIONS=0 renders none (rc $rc)" "$([ $rc = 0 ] && ! python3 -I "$HERE/canon.py" "$T/v0.toml" | grep -q OBJECT_CACHE_VERSIONS && echo 1 || echo 0)"
ok "unset renders it on (the default)" "$(python3 -I "$HERE/canon.py" "$T/a.toml" | grep -qx 'vars OBJECT_CACHE_VERSIONS = "on"' && echo 1 || echo 0)"
# #650: versions are exact only when Hyperdrive does not cache queries. deploy.sh's Terraform makes the site's config,
# so its hyperdrive resource must keep caching disabled (provisionSite checks the live config; this path cannot).
ok "the Terraform Hyperdrive config keeps caching disabled (#650)" "$(awk '/resource "cloudflare_hyperdrive_config" "wp"/{f=1} f&&/^}/{exit} f&&/caching = \{ disabled = true \}/{print 1; exit}' "$ROOT/deploy/terraform/main.tf" | grep -qx 1 && echo 1 || echo 0)"

echo "6. WOO_HPOS_CACHE (#697): unset or on renders it on (the #296 default); an explicit off renders nothing"
render "$T/h.toml" WOO_HPOS_CACHE=on; rc=$?
ok "WOO_HPOS_CACHE=on renders vars WOO_HPOS_CACHE = \"on\" (rc $rc)" "$([ $rc = 0 ] && python3 -I "$HERE/canon.py" "$T/h.toml" | grep -qx 'vars WOO_HPOS_CACHE = "on"' && echo 1 || echo 0)"
ok "unset renders it on (the default)" "$(python3 -I "$HERE/canon.py" "$T/a.toml" | grep -qx 'vars WOO_HPOS_CACHE = "on"' && echo 1 || echo 0)"
render "$T/h0.toml" WOO_HPOS_CACHE=off; rc=$?
ok "WOO_HPOS_CACHE=off renders none (rc $rc)" "$([ $rc = 0 ] && ! python3 -I "$HERE/canon.py" "$T/h0.toml" | grep -q WOO_HPOS_CACHE && echo 1 || echo 0)"

echo "7. #715 review2 2: OBJECT_START_BY_S and OBJECT_CALL_DEADLINE_S reach [vars]; unset renders nothing; a bad value fails"
render "$T/s.toml" OBJECT_START_BY_S=off OBJECT_CALL_DEADLINE_S=120; rc=$?
ok "both render (rc $rc)" "$([ $rc = 0 ] && python3 -I "$HERE/canon.py" "$T/s.toml" | grep -qx 'vars OBJECT_START_BY_S = "off"' && python3 -I "$HERE/canon.py" "$T/s.toml" | grep -qx 'vars OBJECT_CALL_DEADLINE_S = "120"' && echo 1 || echo 0)"
ok "unset renders neither" "$(python3 -I "$HERE/canon.py" "$T/a.toml" | grep -q 'OBJECT_START_BY_S\|OBJECT_CALL_DEADLINE_S' && echo 0 || echo 1)"
render "$T/bad.toml" OBJECT_START_BY_S=0; rc=$?
ok "OBJECT_START_BY_S=0 fails the render (rc $rc)" "$([ $rc != 0 ] && echo 1 || echo 0)"
ok "deploy.sh checks both before any step" "$(grep -q 'object_time_vars >/dev/null || exit 2' "$ROOT/deploy/deploy.sh" && echo 1 || echo 0)"

echo "8. #721: every render sets enable_request_signal, the specific flag (the compatibility date is unchanged)"
ok "the default render sets the flag" "$(python3 -I "$HERE/canon.py" "$T/a.toml" | grep -qx -- '- compatibility_flags = \["nodejs_compat", "enable_request_signal"\]' && echo 1 || echo 0)"
ok "the compatibility date is the bench's" "$(python3 -I "$HERE/canon.py" "$T/a.toml" | grep -qx -- "$(python3 -I "$HERE/canon.py" "$HERE/bench.toml" | grep -- '^- compatibility_date')" && echo 1 || echo 0)"

echo "9. #721: OBJECT_DISCONNECT_SHED=off reaches [vars] (deploy.sh); unset renders nothing; a bad value fails; the flag stays"
render "$T/ds.toml" OBJECT_DISCONNECT_SHED=off; rc=$?
ok "off renders it (rc $rc)" "$([ $rc = 0 ] && python3 -I "$HERE/canon.py" "$T/ds.toml" | grep -qx 'vars OBJECT_DISCONNECT_SHED = "off"' && echo 1 || echo 0)"
ok "and the flag stays on" "$(python3 -I "$HERE/canon.py" "$T/ds.toml" | grep -q enable_request_signal && echo 1 || echo 0)"
ok "unset renders none" "$(python3 -I "$HERE/canon.py" "$T/a.toml" | grep -q OBJECT_DISCONNECT_SHED && echo 0 || echo 1)"
render "$T/dsb.toml" OBJECT_DISCONNECT_SHED=0; rc=$?
ok "OBJECT_DISCONNECT_SHED=0 fails the render (rc $rc)" "$([ $rc != 0 ] && echo 1 || echo 0)"

echo "10. #714: PHP_OVERFLOW_MAX_HELD (off or 1 to 1000) and MEM_LEDGER=on reach [vars]; unset renders neither (the code default is no cap, #714)"
render "$T/mh.toml" PHP_OVERFLOW=1 PHP_OVERFLOW_MAX_HELD=off MEM_LEDGER=on; rc=$?
ok "off and the ledger render (rc $rc)" "$([ $rc = 0 ] && python3 -I "$HERE/canon.py" "$T/mh.toml" | grep -qx 'vars PHP_OVERFLOW_MAX_HELD = "off"' && python3 -I "$HERE/canon.py" "$T/mh.toml" | grep -qx 'vars MEM_LEDGER = "on"' && echo 1 || echo 0)"
render "$T/m8.toml" PHP_OVERFLOW=1 PHP_OVERFLOW_MAX_HELD=08; rc=$?
ok "PHP_OVERFLOW_MAX_HELD=08 renders 8 (base 10) (rc $rc)" "$([ $rc = 0 ] && python3 -I "$HERE/canon.py" "$T/m8.toml" | grep -qx 'vars PHP_OVERFLOW_MAX_HELD = "8"' && echo 1 || echo 0)"
render "$T/m0.toml" PHP_OVERFLOW=1; rc=$?
ok "PHP_OVERFLOW=1 alone renders neither (rc $rc)" "$([ $rc = 0 ] && ! python3 -I "$HERE/canon.py" "$T/m0.toml" | grep -qE 'PHP_OVERFLOW_MAX_HELD|MEM_LEDGER' && echo 1 || echo 0)"


# #1054: the Worker's [placement]. Measured on cf759hw (2026-11-20, same build c78301d, 10 runs each, p50): region
# aws:us-east-2 (ORD) 4.04 / 2.56 / 2.03 s on /, edit.php and the posts list; azure:westus2 (SEA, next to the
# wpref-mysql database) 0.83 / 1.36 / 0.56 s. host = <db>:3306 placed in ORD, not next to the database. So the
# default is never a silent aws:us-east-2 for an external MySQL: PLACEMENT is required there.
pl() { grep -A1 '^\[placement\]' "$1" | tail -1; }
render "$T/p1.toml" PLACEMENT= MYSQL=external MYSQL_HOST=wpref-mysql.mysql.database.azure.com; rc=$?
ok "#1054 an external MySQL with no PLACEMENT is refused, naming PLACEMENT (rc $rc)" "$([ "$rc" != 0 ] && grep -q 'PLACEMENT' "$T/render.err" && ! grep -q 'aws:us-east-2' "$T/p1.toml" 2>/dev/null && echo 1 || echo 0)"
ok "#1054   and an Azure host is told its form (azure:<the server's region>)" "$(grep -q 'azure:<' "$T/render.err" && echo 1 || echo 0)"
render "$T/p2.toml" PLACEMENT= MYSQL=vultr MYSQL_HOST=mysql-x.skyphusion.org; rc=$?
ok "#1054 MYSQL=vultr (deploy/mysql's ord box) with no PLACEMENT: region aws:us-east-2 (rc $rc)" "$([ "$rc" = 0 ] && [ "$(pl "$T/p2.toml")" = 'region = "aws:us-east-2"' ] && echo 1 || echo 0)"
render "$T/p3.toml" PLACEMENT=azure:westus2 MYSQL=external MYSQL_HOST=wpref-mysql.mysql.database.azure.com
ok "#1054 PLACEMENT=azure:westus2 renders that region" "$([ "$(pl "$T/p3.toml")" = 'region = "azure:westus2"' ] && echo 1 || echo 0)"
render "$T/p4.toml" PLACEMENT=host MYSQL=external MYSQL_HOST=db.example.org MYSQL_PORT=3307
ok "#1054 PLACEMENT=host renders host = <MYSQL_HOST>:<MYSQL_PORT>" "$([ "$(pl "$T/p4.toml")" = 'host = "db.example.org:3307"' ] && echo 1 || echo 0)"
render "$T/p5.toml" PLACEMENT=smart MYSQL=external MYSQL_HOST=db.example.org
ok "#1054 PLACEMENT=smart renders mode = smart" "$([ "$(pl "$T/p5.toml")" = 'mode = "smart"' ] && echo 1 || echo 0)"
render "$T/p6.toml" PLACEMENT=chicago MYSQL=external MYSQL_HOST=db.example.org; rc=$?
ok "#1054 an unknown PLACEMENT is refused (rc $rc)" "$([ "$rc" != 0 ] && grep -q 'PLACEMENT must be' "$T/render.err" && echo 1 || echo 0)"
ok "#1054 deploy.sh checks PLACEMENT before any step" "$(grep -q 'placement_check ) || exit 2' "$ROOT/deploy/deploy.sh" && echo 1 || echo 0)"

# #1056: MAIL_ALLOWED_TO renders the destination allowlist on the send_email binding (c1 had it; a and b-* did not).
render "$T/m1.toml" PLACEMENT=azure:westus2 MAIL_FROM=wp-test@skyphusion.org MAIL_ALLOWED_TO=mackaye@skyphusion.org
ok "#1056 MAIL_ALLOWED_TO renders allowed_destination_addresses" "$(grep -qx 'send_email = \[{ name = "EMAIL", allowed_sender_addresses = \["wp-test@skyphusion.org"\], allowed_destination_addresses = \["mackaye@skyphusion.org"\] }\]' "$T/m1.toml" && echo 1 || echo 0)"
# #1135: the runtime pre-check reads MAIL_ALLOWED_TO, rendered from the SAME list as the binding's allowlist: equal.
render "$T/m3.toml" PLACEMENT=azure:westus2 MAIL_FROM=wp-test@skyphusion.org MAIL_ALLOWED_TO=' mackaye@skyphusion.org , b@skyphusion.org '
b_list=$(grep -o 'allowed_destination_addresses = \[[^]]*\]' "$T/m3.toml" | sed 's/^allowed_destination_addresses = //' | python3 -I -c 'import json,sys; print(",".join(json.load(sys.stdin)))')
v_list=$(grep -E '^MAIL_ALLOWED_TO = ' "$T/m3.toml" | sed 's/^MAIL_ALLOWED_TO = //' | python3 -I -c 'import json,sys; print(json.load(sys.stdin))')
ok "#1135 the MAIL_ALLOWED_TO var equals the binding's allowed_destination_addresses ($v_list)" "$([ -n "$b_list" ] && [ "$b_list" = "$v_list" ] && [ "$b_list" = 'mackaye@skyphusion.org,b@skyphusion.org' ] && echo 1 || echo 0)"
ok "#1135 no MAIL_ALLOWED_TO renders no var" "$(grep -qE '^MAIL_ALLOWED_TO = ' "$T/m1.toml.none" 2>/dev/null && echo 0 || { render "$T/m4.toml" PLACEMENT=azure:westus2 MAIL_FROM=wp-test@skyphusion.org; grep -qE '^MAIL_ALLOWED_TO = ' "$T/m4.toml" && echo 0 || echo 1; })"
render "$T/m2.toml" PLACEMENT=azure:westus2 MAIL_ALLOWED_TO=mackaye@skyphusion.org; rc=$?
ok "#1056 MAIL_ALLOWED_TO with no sender is refused (rc $rc)" "$([ "$rc" != 0 ] && grep -q 'MAIL_ALLOWED_TO needs MAIL_FROM' "$T/render.err" && echo 1 || echo 0)"
ok "#1056 deploy.sh checks MAIL_ALLOWED_TO before any step" "$(grep -q 'MAIL_ALLOWED_TO="${MAIL_ALLOWED_TO:-}" node "$APP/mail-from.mjs" --binding > /dev/null || exit 2' "$ROOT/deploy/deploy.sh" && echo 1 || echo 0)"
render "$T/plugin-smtp.toml" SMTP_PLUGIN_RELAY=smtp.example.com:587 MAIL_ALLOWED_TO=receiver@example.com; rc=$?
ok "A renders the plugin SMTP relay and test recipients without a binding" "$([ "$rc" = 0 ] && grep -qx 'SMTP_PLUGIN_RELAY = "smtp.example.com:587"' "$T/plugin-smtp.toml" && grep -qx 'MAIL_ALLOWED_TO = "receiver@example.com"' "$T/plugin-smtp.toml" && ! grep -q '^send_email' "$T/plugin-smtp.toml" && echo 1 || echo 0)"
render "$T/plugin-smtp-invalid.toml" SMTP_PLUGIN_RELAY=smtp.example.com:25; rc=$?
ok "A refuses an unsupported SMTP relay port" "$([ "$rc" != 0 ] && grep -q 'SMTP_PLUGIN_RELAY' "$T/render.err" && echo 1 || echo 0)"
render "$T/plugin-smtp-demo.toml" SMTP_PLUGIN_RELAY=smtp.example.com:465 DEMO_LOCK=on; rc=$?
ok "A refuses plugin SMTP on a demo" "$([ "$rc" != 0 ] && grep -q 'SMTP_PLUGIN_RELAY.*DEMO_LOCK' "$T/render.err" && echo 1 || echo 0)"


echo "13. #1186: a deploy with the cron OFF clears the Cron Trigger: an explicit empty crons list (wrangler keeps old schedules when there is no [triggers] block)"
render "$T/c0.toml" A_CRON=0; rc=$?
ok "A_CRON=0 renders [triggers] crons = [] (rc $rc)" "$([ $rc = 0 ] && grep -qx 'crons = \[\]' "$T/c0.toml" && grep -qx '\[triggers\]' "$T/c0.toml" && ! grep -q '\* \* \* \* \*' "$T/c0.toml" && echo 1 || echo 0)"
render "$T/c1.toml"; rc=$?
ok "the default (cron on) renders the minute schedule, not an empty list (rc $rc)" "$([ $rc = 0 ] && grep -qx 'crons = \["\* \* \* \* \*"\]' "$T/c1.toml" && ! grep -qx 'crons = \[\]' "$T/c1.toml" && echo 1 || echo 0)"
render "$T/cd.toml" VARIANT=b-dosql; rc=$?
ok "a DO tier (b-dosql, no approach A cron) renders crons = [] too, so a site moved off approach A loses its schedule (rc $rc)" "$([ $rc = 0 ] && grep -qx 'crons = \[\]' "$T/cd.toml" && echo 1 || echo 0)"
# #1022: the recycle line and memory reuse render on the DO tiers through render_conf itself; unset renders neither.
for v in b-dosql b-do; do
	render "$T/m-$v.toml" VARIANT=$v PHP_MEMORY_REUSE=on RECYCLE_WASM_MIB=96; rc=$?
	ok "#1022 $v with PHP_MEMORY_REUSE=on RECYCLE_WASM_MIB=96 renders both [vars] lines (rc $rc)" "$([ $rc = 0 ] && python3 -I "$HERE/canon.py" "$T/m-$v.toml" | grep -qx 'vars RECYCLE_WASM_MIB = "96"' && python3 -I "$HERE/canon.py" "$T/m-$v.toml" | grep -qx 'vars PHP_MEMORY_REUSE = "on"' && echo 1 || echo 0)"
	render "$T/m0-$v.toml" VARIANT=$v; rc=$?
	ok "#1022 $v unset renders neither (the defaults unchanged) (rc $rc)" "$([ $rc = 0 ] && ! grep -qE '^(RECYCLE_WASM_MIB|PHP_MEMORY_REUSE|BOOT_GATE) = ' "$T/m0-$v.toml" && echo 1 || echo 0)"
done
# #1526: a kind a site update with HTTP_ALLOW_HOSTS and CRON_INTERVAL_MS unset must not write them empty.
r1526() { env -i PATH="$PATH" HOME="$T" ACCOUNT_ID=x MYSQL_HOST=h.example MYSQL_DATABASE=d MYSQL_USER=u MYSQL_PASSWORD=p PLACEMENT=azure:westus2 WFP_NAMESPACE=wp-wfp ROOT="$ROOT" MODE="$1" bash -c '
  cd "$ROOT"; . deploy/wfp/lib.sh >/dev/null 2>&1; out() { echo stub; }
  f() { local -x HTTP_ALLOW_HOSTS="${HTTP_ALLOW_HOSTS:-}" CRON_INTERVAL_MS="${CRON_INTERVAL_MS:-}"; local http_allow_mode=$MODE; render_user_a pfa1526 https://pfa1526.example.workers.dev; }
  f' 2>/dev/null; }
r1526 unset > "$T/u1526.toml"
ok "#1526 http_allow_mode=unset keeps the default allow-list, not an empty one" "$(grep -qx 'HTTP_ALLOW_HOSTS = ".wordpress.org,.woocommerce.com,.gravatar.com"' "$T/u1526.toml" && echo 1 || echo 0)"
ok "#1526 an empty CRON_INTERVAL_MS writes no CRON_INTERVAL_MS line" "$(grep -q '^CRON_INTERVAL_MS' "$T/u1526.toml" && echo 0 || echo 1)"
r1526 set > "$T/s1526.toml"
ok "#1526 http_allow_mode=set with an empty list still denies every host" "$(grep -qx 'HTTP_ALLOW_HOSTS = ""' "$T/s1526.toml" && echo 1 || echo 0)"
# #1548: kind a must refuse settings its render cannot write.
for setting in 'PHP_INI={"opcache.pagefeather_lazy_unit":"hot"}' 'REMOTE_HOLD_KIB=8192'; do
  name=${setting%%=*}
  env "$setting" bash -c '
    cd "$1" || exit
    . deploy/wfp/lib.sh
    out() { echo stub; }
    SITE_KIND=a ACCOUNT_ID=x PLACEMENT=azure:westus2 render_user pfa1548 https://pfa1548.example.workers.dev
  ' bash "$ROOT" > "$T/1548.toml" 2> "$T/1548.err"; rc=$?
  ok "kind a refuses $name before it renders" "$([ "$rc" != 0 ] && ! [ -s "$T/1548.toml" ] && grep -Fq "$name" "$T/1548.err" && echo 1 || echo 0)"
done
echo "#1319: RENDER_WFP=1, deploy/wfp's kind a site: deploy.sh's variant a lines from the same render, minus four"
# The ONE source (lib.sh render_user_a calls render_conf): the WfP render must equal deploy.sh's, setting by setting,
# except the name (site-<name>), workers_dev (none in a namespace), [triggers] (a Cron Trigger never fires on a
# namespace script, #1310) and [observability] (deploy/wfp appends its own). Any other difference is drift.
render "$T/dep.toml" A_CRON=1; rc1=$?
render "$T/wfp.toml" A_CRON=1 RENDER_WFP=1 RENDER_SCRIPT=site-pfa-render NAMESPACE=wp-wfp; rc2=$?
python3 -I "$HERE/canon.py" "$T/dep.toml" | grep -vE '^- (name|workers_dev) = |^triggers |^observability' > "$T/dep.c"
python3 -I "$HERE/canon.py" "$T/wfp.toml" | grep -vE '^- name = |^vars CRON_SELF_TICK = "on"$' > "$T/wfp.c"
ok "#1319 both render (rc $rc1, $rc2)" "$([ $rc1 = 0 ] && [ $rc2 = 0 ] && echo 1 || echo 0)"
if diff -u "$T/dep.c" "$T/wfp.c" > "$T/wd"; then ok "#1319 the WfP render is deploy.sh's, minus name, workers_dev, [triggers] and [observability]" 1
else sed 's/^/        /' "$T/wd"; ok "#1319 the WfP render is deploy.sh's minus the four (above: - deploy.sh, + deploy/wfp)" 0; fi
ok "#1319 the WfP render names the namespace script site-pfa-render" "$(grep -qx 'name = "site-pfa-render"' "$T/wfp.toml" && echo 1 || echo 0)"
ok "#1319 the WfP render has no workers_dev, no [triggers], no [observability]" "$(! grep -qE '^(workers_dev|\[triggers\]|\[observability)' "$T/wfp.toml" && echo 1 || echo 0)"
ok "#1319 the WfP render keeps the Hyperdrive binding and the placement region" "$(grep -qx 'binding = "HYPERDRIVE"' "$T/wfp.toml" && grep -qx 'region = "aws:us-west-2"' "$T/wfp.toml" && echo 1 || echo 0)"
ok "#1310 the WfP render self-ticks the cron (CRON_SELF_TICK on, with A_CRON on and the PhpRuntime binding)" "$(grep -qx 'CRON_SELF_TICK = "on"' "$T/wfp.toml" && grep -qx 'A_CRON = "on"' "$T/wfp.toml" && grep -qx 'class_name = "PhpRuntime"' "$T/wfp.toml" && echo 1 || echo 0)"
ok "#1310 deploy.sh's render never self-ticks (it keeps its Cron Trigger)" "$(! grep -q CRON_SELF_TICK "$T/dep.toml" && echo 1 || echo 0)"
render "$T/wfp0.toml" A_CRON=0 RENDER_WFP=1 RENDER_SCRIPT=site-pfa-render; rc=$?
ok "#1310 A_CRON=0 on WfP: no self-tick either (rc $rc)" "$([ $rc = 0 ] && ! grep -q CRON_SELF_TICK "$T/wfp0.toml" && echo 1 || echo 0)"
ok "#1319 control: deploy.sh's render HAS the cron trigger the WfP render drops" "$(grep -qx '\[triggers\]' "$T/dep.toml" && grep -qx 'workers_dev = true' "$T/dep.toml" && echo 1 || echo 0)"
render "$T/w1.toml" RENDER_WFP=1 RENDER_SCRIPT=site-pfa-render VARIANT=b-dosql; rc=$?
ok "#1319 RENDER_WFP=1 refuses a variant other than a (rc $rc)" "$([ $rc != 0 ] && grep -q 'variant a only' "$T/render.err" && echo 1 || echo 0)"
render "$T/w2.toml" RENDER_WFP=1; rc=$?
ok "#1319 RENDER_WFP=1 refuses a missing RENDER_SCRIPT (rc $rc)" "$([ $rc != 0 ] && grep -q 'needs RENDER_SCRIPT' "$T/render.err" && echo 1 || echo 0)"
render "$T/w3.toml" RENDER_WFP=1 RENDER_SCRIPT=site-pfa-render CUSTOM_DOMAIN=shop.example.com; rc=$?
ok "#1319 RENDER_WFP=1 refuses CUSTOM_DOMAIN (rc $rc)" "$([ $rc != 0 ] && grep -q 'no Custom Domain' "$T/render.err" && echo 1 || echo 0)"
render "$T/w4.toml" RENDER_WFP=1 RENDER_SCRIPT=site-pfa-render PLACEMENT=; rc=$?
ok "#1319 RENDER_WFP=1 still refuses a missing PLACEMENT for an external MySQL (rc $rc)" "$([ $rc != 0 ] && echo 1 || echo 0)"
echo "#1339 (#837): approach A binds the account's purge budget like b-dosql: deploy.sh decides it for a, and render_conf writes the binding"
# budgets <toml>: every PURGE_BUDGET entry of [[durable_objects.bindings]], as name/class/script, one per line.
budgets() { python3 -I -c 'import sys, tomllib
for b in tomllib.load(open(sys.argv[1], "rb")).get("durable_objects", {}).get("bindings", []):
    if b.get("name") == "PURGE_BUDGET": print(b.get("name"), b.get("class_name"), b.get("script_name"))' "$1"; }
want='PURGE_BUDGET PurgeBudget pf-purge-budget'
for arm in "default (cron on, pool off)|" "pool on|PHP_OVERFLOW=1" "cron off|A_CRON=0"; do
	label=${arm%%|*}; set -- ${arm#*|}
	render "$T/pb1.toml" PURGE_BUDGET_BIND=1 "$@"; rc=$?
	ok "#1339 variant a, $label, PURGE_BUDGET_BIND=1: exactly one PURGE_BUDGET binding, class PurgeBudget, script pf-purge-budget (rc $rc)" "$([ $rc = 0 ] && [ "$(budgets "$T/pb1.toml")" = "$want" ] && echo 1 || echo 0)"
	render "$T/pb0.toml" "$@"; rc=$?
	ok "#1339 variant a, $label, unset: no PURGE_BUDGET binding (rc $rc)" "$([ $rc = 0 ] && [ -z "$(budgets "$T/pb0.toml")" ] && echo 1 || echo 0)"
done
set --
render "$T/pbd.toml" VARIANT=b-dosql PURGE_BUDGET_BIND=1; rc=$?
ok "#1339 b-dosql with PURGE_BUDGET_BIND=1 still binds it once (rc $rc)" "$([ $rc = 0 ] && [ "$(budgets "$T/pbd.toml")" = "$want" ] && echo 1 || echo 0)"
# deploy.sh's decision: variant a and b-dosql ask budget.sh (purge_budget_decide); every other variant deploys without it.
dline=$(grep -nE 'purge_budget_decide "deploy\.sh \$NAME"' "$ROOT/deploy/deploy.sh")
ok "#1339 deploy.sh decides the purge budget for variant a and b-dosql, and only there" "$(printf '%s\n' "$dline" | grep -qE 'case "\$VARIANT" in a\|b-dosql\) purge_budget_decide "deploy\.sh \$NAME" ;; \*\) PURGE_BUDGET_BIND=0 ;; esac' && echo 1 || echo 0)"
# #1339 with #1319: deploy/wfp's kind a site uses this same render (RENDER_WFP=1), so it carries the binding too.
render "$T/pbw1.toml" RENDER_WFP=1 RENDER_SCRIPT=site-pfa-render NAMESPACE=wp-wfp PURGE_BUDGET_BIND=1; rc=$?
ok "#1339 the WfP kind a render (RENDER_WFP=1) with PURGE_BUDGET_BIND=1: exactly one PURGE_BUDGET binding (rc $rc)" "$([ $rc = 0 ] && [ "$(budgets "$T/pbw1.toml")" = "$want" ] && echo 1 || echo 0)"
render "$T/pbw0.toml" RENDER_WFP=1 RENDER_SCRIPT=site-pfa-render NAMESPACE=wp-wfp; rc=$?
ok "#1339 the WfP kind a render, unset: no PURGE_BUDGET binding (rc $rc)" "$([ $rc = 0 ] && [ -z "$(budgets "$T/pbw0.toml")" ] && echo 1 || echo 0)"
[ "$fails" = 0 ] && echo "a-render: all checks pass" || echo "a-render: $fails failing check(s)"
exit $((fails > 0))
