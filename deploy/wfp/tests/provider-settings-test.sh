#!/bin/bash
# #1721: the provider settings of a kind a site (HYPERDRIVE_SQL_MODE, OBJECT_CACHE_VERSIONS, HYPERDRIVE_PROVIDER) are
# recorded and kept by a plain `site update`; one table and one sql_mode allowlist on every door; a recorded value is
# checked before it is used and again at the line that renders it; the onboard Hyperdrive config is adopted (R1).
# Offline: no Cloudflare call, no account, no database. The API is a stub where a function calls it.
#   bash deploy/wfp/tests/provider-settings-test.sh
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd); WFP=$(cd "$HERE/.." && pwd); ROOT=$(cd "$WFP/../.." && pwd)
SS="$WFP/site_settings.py"; CAPS="$ROOT/deploy/provision/provider-caps-cli.mjs"
T=$(mktemp -d "${TMPDIR:-/tmp}/provider-settings-test.XXXXXX"); trap 'rm -rf "${T:?}"' EXIT
fails=0
ok() { if [ "$2" = 1 ]; then echo "  ok   $1"; else echo "  FAIL $1"; fails=$((fails + 1)); fi; }
PS_MODE=ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION
ID=0123456789abcdef0123456789abcdef; ID2=fedcba9876543210fedcba9876543210
CANARY=Cnry-5ecret-pw-7731

echo "1. the table and the allowlist (provider-caps.mjs, the one source)"
ok "planetscale: the mode is WP_SQL_MODE and it has no triggers" "$([ "$(node "$CAPS" mode-for planetscale)" = "mode:$PS_MODE" ] && [ "$(node "$CAPS" triggers planetscale)" = 0 ] && echo 1 || echo 0)"
ok "azure: no mode, triggers on" "$([ "$(node "$CAPS" mode-for azure)" = "mode:" ] && [ "$(node "$CAPS" triggers azure)" = 1 ] && echo 1 || echo 0)"
for p in constructor __proto__ toString PlanetScale planetscale\  '' hasOwnProperty; do
  node "$CAPS" check-provider "$p" 2>/dev/null; rc=$?
  ok "provider '$p' is refused (exit $rc), never a default" "$([ "$rc" = 2 ] && echo 1 || echo 0)"
done
ok "the PlanetScale mode passes the allowlist (the word mode-ok, not only exit 0)" "$([ "$(node "$CAPS" check-mode "$PS_MODE" 2>/dev/null)" = mode-ok ] && echo 1 || echo 0)"
ok "a list of other allowed names passes" "$([ "$(node "$CAPS" check-mode "STRICT_TRANS_TABLES,NO_ZERO_DATE" 2>/dev/null)" = mode-ok ] && echo 1 || echo 0)"
for m in NO_BACKSLASH_ESCAPES ANSI_QUOTES PIPES_AS_CONCAT ANSI IGNORE_SPACE "NO_ENGINE_SUBSTITUTION,NO_BACKSLASH_ESCAPES" "NO_ENGINE_SUBSTITUTION,ANSI_QUOTES" \
  "A'B" 'A"B' "NO_ENGINE_SUBSTITUTION NO_ZERO_DATE" "no_engine_substitution" "NO_ENGINE_SUBSTITUTION,,NO_ZERO_DATE" "NO_ENGINE_SUBSTITUTION," "NO_ZERO_DATE,NO_ZERO_DATE" $'NO_ZERO_DATE\nANSI_QUOTES' $'NO_ZERO_DATE\n'; do
  node "$CAPS" check-mode "$m" 2>/dev/null; rc=$?
  ok "mode $(printf '%q' "$m") is refused (exit $rc)" "$([ "$rc" = 2 ] && echo 1 || echo 0)"
done
# A reachable world where the OLD check passes and this one refuses: the old character class took these three.
for m in NO_BACKSLASH_ESCAPES ANSI_QUOTES PIPES_AS_CONCAT; do
  ok "the old [A-Za-z_,]* class passed $m (the gap the allowlist closes)" "$([[ "$m" =~ ^[A-Za-z_,]*$ ]] && echo 1 || echo 0)"
done

# The CLI can exit successfully without returning a decision.
mkdir -p "$T/empty-cli/deploy/provision"
printf 'process.exit(0);\n' > "$T/empty-cli/deploy/provision/provider-caps-cli.mjs"
(
  ROOT=$T/empty-cli
  . "$WFP/../lib/provider.sh"
  caps_check_mode "$PS_MODE" > "$T/empty-mode.out" 2> "$T/empty-mode.err"
); rc=$?
ok "caps_check_mode refuses a silent exit 0" "$([ "$rc" = 2 ] && [ ! -s "$T/empty-mode.out" ] && echo 1 || echo 0)"
(
  ROOT=$T/empty-cli
  . "$WFP/../lib/provider.sh"
  caps_triggers azure > "$T/empty-triggers.out" 2> "$T/empty-triggers.err"
); rc=$?
ok "caps_triggers refuses a silent exit 0" "$([ "$rc" = 2 ] && [ ! -s "$T/empty-triggers.out" ] && echo 1 || echo 0)"
python3 -I - "$SS" "$T/empty-cli/deploy/provision/provider-caps-cli.mjs" <<'PYEOF'
import runpy
import sys

valid = runpy.run_path(sys.argv[1])["valid_setting"]
valid.__globals__["PROVIDER_CAPS"] = sys.argv[2]
sys.exit(valid("HYPERDRIVE_SQL_MODE", "NO_ZERO_DATE") or valid("HYPERDRIVE_PROVIDER", "azure"))
PYEOF
rc=$?
ok "recorded provider settings refuse a silent exit 0" "$([ "$rc" = 0 ] && echo 1 || echo 0)"

echo "2. the record: a plain update keeps the provider settings; this run's value wins; DROP_SETTINGS drops one"
envrun() { env -i PATH="$PATH" "$@"; }
envrun HYPERDRIVE_PROVIDER=planetscale HYPERDRIVE_SQL_MODE="$PS_MODE" OBJECT_CACHE_VERSIONS=0 MYSQL_PASSWORD="$CANARY" python3 -I "$SS" env-json > "$T/rec.json"; rc=$?
ok "env-json records the three, exit $rc" "$(python3 -I -c 'import json,sys; s=json.load(open(sys.argv[1]))["settings"]; sys.exit(0 if s.get("HYPERDRIVE_PROVIDER")=="planetscale" and s.get("HYPERDRIVE_SQL_MODE")==sys.argv[2] and s.get("OBJECT_CACHE_VERSIONS")=="0" else 1)' "$T/rec.json" "$PS_MODE" && echo 1 || echo 0)"
ok "CANARY: the login is not in the record (names and values)" "$(grep -q "$CANARY" "$T/rec.json" && echo 0 || ! grep -q MYSQL_PASSWORD "$T/rec.json" && echo 1 || echo 0)"
merge() { envrun "$@" python3 -I "$SS" merge "$T/rec.json" > "$T/m.out" 2> "$T/m.err"; echo $? > "$T/m.rc"; }
merge
ok "a plain update (no env) exports all three from the record, exit $(cat "$T/m.rc")" "$([ "$(cat "$T/m.rc")" = 0 ] && grep -q "export HYPERDRIVE_SQL_MODE=$PS_MODE" "$T/m.out" && grep -q 'export OBJECT_CACHE_VERSIONS=0' "$T/m.out" && grep -q 'export HYPERDRIVE_PROVIDER=planetscale' "$T/m.out" && echo 1 || echo 0)"
merge HYPERDRIVE_SQL_MODE=STRICT_TRANS_TABLES
ok "this run's mode replaces the recorded one" "$([ "$(cat "$T/m.rc")" = 0 ] && grep -q 'HYPERDRIVE_SQL_MODE is set by this run (it replaces' "$T/m.err" && ! grep -q 'export HYPERDRIVE_SQL_MODE' "$T/m.out" && echo 1 || echo 0)"
merge DROP_SETTINGS=HYPERDRIVE_SQL_MODE
ok "DROP_SETTINGS=HYPERDRIVE_SQL_MODE drops it on purpose (an empty export), the others stay" "$([ "$(cat "$T/m.rc")" = 0 ] && grep -q "export HYPERDRIVE_SQL_MODE=''" "$T/m.out" && grep -q 'export OBJECT_CACHE_VERSIONS=0' "$T/m.out" && echo 1 || echo 0)"
# the round trip: merge, export, env-json again, the record is the same
out=$(envrun python3 -I "$SS" merge "$T/rec.json" 2>/dev/null)
envrun bash -c 'eval "$1"; exec python3 -I "$2" env-json' _ "$out" "$SS" > "$T/rec2.json"
ok "after a plain update the record is unchanged (keep, then record)" "$(cmp -s "$T/rec.json" "$T/rec2.json" && echo 1 || echo 0)"
# #3143: a provider change re-derives a recorded versions ON; a recorded OFF is kept; a run's own value is untouched.
envrun HYPERDRIVE_PROVIDER=azure OBJECT_CACHE_VERSIONS=1 python3 -I "$SS" env-json > "$T/az.json"
amerge() { envrun "$@" python3 -I "$SS" merge "$T/az.json" > "$T/m.out" 2> "$T/m.err"; echo $? > "$T/m.rc"; }
amerge HYPERDRIVE_PROVIDER=planetscale
ok "azure -> planetscale: the recorded OBJECT_CACHE_VERSIONS=1 is not kept, and says why" "$([ "$(cat "$T/m.rc")" = 0 ] && ! grep -q 'export OBJECT_CACHE_VERSIONS' "$T/m.out" && grep -q 'OBJECT_CACHE_VERSIONS=1 is not kept: this run sets another HYPERDRIVE_PROVIDER' "$T/m.err" && echo 1 || echo 0)"
r=$( ( set -- ; eval "$(envrun HYPERDRIVE_PROVIDER=planetscale python3 -I "$SS" merge "$T/az.json" 2>/dev/null)"; HYPERDRIVE_PROVIDER=planetscale; ROOT=$ROOT; . "$WFP/../lib/provider.sh"; provider_apply a >/dev/null 2>&1; echo "rc=$? ocv=${OBJECT_CACHE_VERSIONS:-}" ) )
ok "azure -> planetscale end to end: provider_apply derives 0, not a refusal ($r)" "$([ "$r" = "rc=0 ocv=0" ] && echo 1 || echo 0)"
amerge
ok "azure, a plain update: the recorded 1 is kept" "$([ "$(cat "$T/m.rc")" = 0 ] && grep -q 'export OBJECT_CACHE_VERSIONS=1' "$T/m.out" && echo 1 || echo 0)"
amerge HYPERDRIVE_PROVIDER=azure
ok "azure, the same provider named again: the recorded 1 is kept" "$([ "$(cat "$T/m.rc")" = 0 ] && grep -q 'export OBJECT_CACHE_VERSIONS=1' "$T/m.out" && echo 1 || echo 0)"
merge HYPERDRIVE_PROVIDER=azure
ok "planetscale -> azure: the recorded 0 is kept (off is always safe)" "$([ "$(cat "$T/m.rc")" = 0 ] && grep -q 'export OBJECT_CACHE_VERSIONS=0' "$T/m.out" && echo 1 || echo 0)"
r=$( ( eval "$(envrun HYPERDRIVE_PROVIDER=planetscale OBJECT_CACHE_VERSIONS=1 python3 -I "$SS" merge "$T/az.json" 2>/dev/null)"; HYPERDRIVE_PROVIDER=planetscale OBJECT_CACHE_VERSIONS=1; ROOT=$ROOT; . "$WFP/../lib/provider.sh"; provider_apply a >/dev/null 2>&1; echo "rc=$?" ) )
ok "planetscale with this run's own OBJECT_CACHE_VERSIONS=1 is still refused ($r)" "$([ "$r" = "rc=2" ] && echo 1 || echo 0)"

echo "3. a recorded value is input: one that fails the check stops the update and names the key"
bad() { # bad <label> <key> <json value>
  printf '{"v":1,"settings":{%s:%s},"secrets":[]}' "\"$2\"" "$3" > "$T/bad.json"
  envrun python3 -I "$SS" merge "$T/bad.json" > "$T/b.out" 2> "$T/b.err"; rc=$?
  ok "$1: refused (exit $rc), the key is named, the value is not echoed" "$([ "$rc" = 7 ] && grep -q "recorded $2 is not a valid value" "$T/b.err" && ! grep -q 'export' "$T/b.out" && echo 1 || echo 0)"
}
bad "recorded NO_BACKSLASH_ESCAPES" HYPERDRIVE_SQL_MODE '"NO_BACKSLASH_ESCAPES"'
bad "recorded ANSI_QUOTES in a list" HYPERDRIVE_SQL_MODE '"NO_ENGINE_SUBSTITUTION,ANSI_QUOTES"'
bad "recorded mode with a quote" HYPERDRIVE_SQL_MODE '"A\"B"'
bad "recorded mode with a newline" HYPERDRIVE_SQL_MODE '"NO_ZERO_DATE\nANSI_QUOTES"'
bad "recorded provider __proto__" HYPERDRIVE_PROVIDER '"__proto__"'
bad "recorded provider constructor" HYPERDRIVE_PROVIDER '"constructor"'
bad "recorded OBJECT_CACHE_VERSIONS 2" OBJECT_CACHE_VERSIONS '"2"'
bad "recorded CRON_INTERVAL_MS with a quote" CRON_INTERVAL_MS '"60000\" x"'
bad "recorded CRON_INTERVAL_MS with a newline" CRON_INTERVAL_MS '"60000\nFOO = 1"'
bad "recorded CRON_INTERVAL_MS below the floor" CRON_INTERVAL_MS '"100"'
printf '{"v":1,"settings":{"HYPERDRIVE_SQL_MODE":"NO_BACKSLASH_ESCAPES"},"secrets":[]}' > "$T/bad.json"
envrun HYPERDRIVE_SQL_MODE=NO_ZERO_DATE python3 -I "$SS" merge "$T/bad.json" > /dev/null 2>&1; rc=$?
ok "a bad recorded value does not stop a run that sets its own (the run's value is checked at its own door)" "$([ "$rc" = 0 ] && echo 1 || echo 0)"
envrun DROP_SETTINGS=HYPERDRIVE_SQL_MODE python3 -I "$SS" merge "$T/bad.json" > /dev/null 2>&1; rc=$?
ok "or one that drops it on purpose" "$([ "$rc" = 0 ] && echo 1 || echo 0)"
envrun HYPERDRIVE_SQL_MODE=NO_BACKSLASH_ESCAPES python3 -I "$SS" env-json > /dev/null 2>&1; rc=$?
ok "env-json never writes a run's bad mode into the record (exit $rc)" "$([ "$rc" = 2 ] && echo 1 || echo 0)"

echo "4. the render: a value is checked at the line that writes it (kind a and b-dosql take the same record)"
APP="$ROOT/runtime"; COMPAT=$(sed -n 's/^compatibility_date = "\(.*\)"/\1/p' "$APP/wrangler.toml" | head -1)
render() { # render <out> <variant> [VAR=value ...]
  local dst=$1 variant=$2; shift 2
  # shellcheck disable=SC2016
  env -i PATH="$PATH" HOME="$T" ROOT="$ROOT" APP="$APP" COMPAT="$COMPAT" NAME=pfa-render VARIANT="$variant" LOCATION=wnam \
    SITE_ORIGIN=https://pfa-render.example.workers.dev BUCKET=MEDIA_BUCKET AI=0 PLACEMENT=aws:us-east-1 THROWAWAY=1 "$@" bash -c '
      . "$ROOT/deploy/a-settings.sh"; . "$ROOT/deploy/observability.sh"; . "$ROOT/deploy/render-conf.sh"
      out() { case "$1" in hyperdrive_id) echo HYPERDRIVE_ID ;; oc_kv_id) echo OC_KV_ID ;; d1_name) echo D1 ;; d1_id) echo D1ID ;; *) return 1 ;; esac; }
      cd "$APP" && render_conf' > "$dst" 2> "$T/render.err"
}
render "$T/ok.toml" a HYPERDRIVE_SQL_MODE="$PS_MODE" CRON_INTERVAL_MS=120000 OBJECT_CACHE_VERSIONS=0 HYPERDRIVE_PROVIDER=planetscale; rc=$?
ok "kind a, PlanetScale: renders the mode, the cron interval, and no versions var (rc $rc)" "$([ $rc = 0 ] && grep -qx "HYPERDRIVE_SQL_MODE = \"$PS_MODE\"" "$T/ok.toml" && grep -qx 'CRON_INTERVAL_MS = "120000"' "$T/ok.toml" && ! grep -q OBJECT_CACHE_VERSIONS "$T/ok.toml" && echo 1 || echo 0)"
ok "the provider name has no line of its own in the config" "$(grep -q planetscale "$T/ok.toml" && echo 0 || echo 1)"
render "$T/def.toml" a; rc=$?
ok "no provider and no mode: the config has no mode line, and versions stay on by default (rc $rc)" "$([ $rc = 0 ] && ! grep -q '^HYPERDRIVE_SQL_MODE' "$T/def.toml" && grep -qx 'OBJECT_CACHE_VERSIONS = "on"' "$T/def.toml" && echo 1 || echo 0)"
render "$T/emp.toml" a HYPERDRIVE_SQL_MODE=; rc=$?
ok "an EMPTY mode (site update's local -x for an unset one) renders no line (rc $rc)" "$([ $rc = 0 ] && ! grep -q '^HYPERDRIVE_SQL_MODE' "$T/emp.toml" && echo 1 || echo 0)"
render_bad() { # render_bad <label> <variant> <VAR=value>
  render "$T/rb.toml" "$2" "$3"; rc=$?
  ok "$1: refused (rc $rc) and the bad value is in no config line" "$([ $rc != 0 ] && ! grep -q 'ANSI_QUOTES\|FOO = 1\|EVIL' "$T/rb.toml" && echo 1 || echo 0)"
}
render_bad "HYPERDRIVE_SQL_MODE with a quote and a newline" a HYPERDRIVE_SQL_MODE=$'NO_ZERO_DATE"\nEVIL = "1'
render_bad "HYPERDRIVE_SQL_MODE with a quote" a HYPERDRIVE_SQL_MODE='NO_ZERO_DATE"'
render_bad "HYPERDRIVE_SQL_MODE with a newline" a HYPERDRIVE_SQL_MODE=$'NO_ZERO_DATE\nFOO = 1'
render_bad "HYPERDRIVE_SQL_MODE NO_BACKSLASH_ESCAPES" a HYPERDRIVE_SQL_MODE=NO_BACKSLASH_ESCAPES
render_bad "HYPERDRIVE_SQL_MODE ANSI_QUOTES" a HYPERDRIVE_SQL_MODE=NO_ZERO_DATE,ANSI_QUOTES
render_bad "HYPERDRIVE_SQL_MODE on b-dosql" b-dosql HYPERDRIVE_SQL_MODE=NO_ZERO_DATE
render_bad "CRON_INTERVAL_MS with a quote and a newline, kind a" a CRON_INTERVAL_MS=$'60000"\nFOO = 1'
render_bad "CRON_INTERVAL_MS with a newline, kind a" a CRON_INTERVAL_MS=$'120000\nFOO = 1'
render_bad "CRON_INTERVAL_MS with a quote, b-dosql" b-dosql CRON_INTERVAL_MS='60000" #'
render_bad "CRON_INTERVAL_MS below the floor" a CRON_INTERVAL_MS=1000
render_bad "PAGE_CACHE_TTL with a quote, b-dosql" b-dosql PAGE_CACHE_TTL='60" #'
render_bad "LAZY_ARENA with a quote, b-dosql" b-dosql LAZY_ARENA='on" #'
render "$T/cb.toml" b-dosql CRON_INTERVAL_MS=0120000; rc=$?
ok "CRON_INTERVAL_MS 0120000 renders its canonical digits (rc $rc)" "$([ $rc = 0 ] && grep -qx 'CRON_INTERVAL_MS = "120000"' "$T/cb.toml" && echo 1 || echo 0)"
render "$T/pv.toml" a HYPERDRIVE_PROVIDER=planetscale OBJECT_CACHE_VERSIONS=1; rc=$?
ok "aVars (a-vars-toml.mjs) refuses versions on for planetscale (rc $rc)" "$([ $rc != 0 ] && echo 1 || echo 0)"
render "$T/pu.toml" a HYPERDRIVE_PROVIDER=__proto__; rc=$?
ok "aVars refuses an unknown provider (rc $rc)" "$([ $rc != 0 ] && echo 1 || echo 0)"
render "$T/pd.toml" a HYPERDRIVE_PROVIDER=planetscale; rc=$?
ok "aVars with the provider only: versions off (derived), no mode var of its own (render-conf writes it) (rc $rc)" "$([ $rc = 0 ] && ! grep -q OBJECT_CACHE_VERSIONS "$T/pd.toml" && echo 1 || echo 0)"

echo "5. CANARY: no login in the rendered config, the secrets JSON, the record or the hash input"
render "$T/can.toml" a HYPERDRIVE_SQL_MODE="$PS_MODE" HYPERDRIVE_PROVIDER=planetscale OBJECT_CACHE_VERSIONS=0 MYSQL_PASSWORD="$CANARY" MYSQL_USER=canary-user MYSQL_HOST=h.example MYSQL_DATABASE=d
envrun HYPERDRIVE_PROVIDER=planetscale HYPERDRIVE_SQL_MODE="$PS_MODE" OBJECT_CACHE_VERSIONS=0 MYSQL_PASSWORD="$CANARY" MYSQL_USER=canary-user python3 -I "$SS" env-json > "$T/can-rec.json"
python3 -I "$WFP/config_hash.py" "$T/can.toml" > "$T/can.hash" 2>&1 || true
ok "the canary is in none of: the config, the record, the hash output" "$(grep -q "$CANARY" "$T/can.toml" "$T/can-rec.json" "$T/can.hash" && echo 0 || echo 1)"
ok "MYSQL_PASSWORD, MYSQL_USER are not settings (no name in the record)" "$(grep -q 'MYSQL_' "$T/can-rec.json" && echo 0 || echo 1)"

echo "6. provider_apply: the table, derived once, for add, update and deploy.sh"
pa() { ( . "$ROOT/deploy/lib/provider.sh"; unset HYPERDRIVE_PROVIDER HYPERDRIVE_SQL_MODE OBJECT_CACHE_VERSIONS; for a in "${@:2}"; do export "$a"; done; provider_apply "$1" >/dev/null 2>"$T/pa.err"; rc=$?; echo "rc=$rc mode=${HYPERDRIVE_SQL_MODE:-} ocv=${OBJECT_CACHE_VERSIONS:-} prov=${HYPERDRIVE_PROVIDER:-}" ); }
export ROOT
r=$(pa a HYPERDRIVE_PROVIDER=planetscale); ok "planetscale derives the mode and OCV=0 ($r)" "$([ "$r" = "rc=0 mode=$PS_MODE ocv=0 prov=planetscale" ] && echo 1 || echo 0)"
r=$(pa a HYPERDRIVE_PROVIDER=planetscale OBJECT_CACHE_VERSIONS=1); ok "planetscale with OBJECT_CACHE_VERSIONS=1 is refused ($r)" "$(grep -q '^rc=2' <<<"$r" && echo 1 || echo 0)"
r=$(pa a HYPERDRIVE_PROVIDER=planetscale OBJECT_CACHE_VERSIONS=0 HYPERDRIVE_SQL_MODE=STRICT_TRANS_TABLES); ok "a mode the run sets is kept ($r)" "$([ "$r" = "rc=0 mode=STRICT_TRANS_TABLES ocv=0 prov=planetscale" ] && echo 1 || echo 0)"
r=$(pa a HYPERDRIVE_PROVIDER=azure); ok "azure: no mode, OCV untouched ($r)" "$([ "$r" = "rc=0 mode= ocv= prov=azure" ] && echo 1 || echo 0)"
r=$(pa a HYPERDRIVE_PROVIDER=__proto__); ok "an unknown provider is refused ($r)" "$(grep -q '^rc=2' <<<"$r" && echo 1 || echo 0)"
r=$(pa a HYPERDRIVE_SQL_MODE=NO_BACKSLASH_ESCAPES); ok "a bad mode with no provider is refused ($r)" "$(grep -q '^rc=2' <<<"$r" && echo 1 || echo 0)"
r=$(pa b-dosql HYPERDRIVE_PROVIDER=planetscale); ok "b-dosql refuses the provider ($r)" "$(grep -q '^rc=2' <<<"$r" && echo 1 || echo 0)"
r=$(pa b-dosql); ok "b-dosql with none of them is untouched ($r)" "$([ "$r" = "rc=0 mode= ocv= prov=" ] && echo 1 || echo 0)"

echo "7. the dropcheck and the rollback"
printf 'name = "x"\n[vars]\nSITE_ORIGIN = "x"\n' > "$T/c-nomode.toml"; printf 'name = "x"\n[vars]\nSITE_ORIGIN = "x"\nHYPERDRIVE_SQL_MODE = "%s"\n' "$PS_MODE" > "$T/c-mode.toml"
printf '{"result":[{"type":"plain_text","name":"HYPERDRIVE_SQL_MODE","text":"%s"}]}' "$PS_MODE" > "$T/live.json"; echo '[]' > "$T/sec.json"
envrun python3 -I "$SS" dropcheck "$T/c-nomode.toml" "$T/live.json" "$T/sec.json" 2> "$T/dc.err"; rc=$?
ok "an update that would drop a live HYPERDRIVE_SQL_MODE is refused (exit $rc)" "$([ "$rc" = 6 ] && grep -q HYPERDRIVE_SQL_MODE "$T/dc.err" && echo 1 || echo 0)"
envrun DROP_SETTINGS=HYPERDRIVE_SQL_MODE python3 -I "$SS" dropcheck "$T/c-nomode.toml" "$T/live.json" "$T/sec.json" 2>/dev/null; rc=$?
ok "unless DROP_SETTINGS names it (exit $rc)" "$([ "$rc" = 0 ] && echo 1 || echo 0)"
envrun python3 -I "$SS" dropcheck "$T/c-mode.toml" "$T/live.json" "$T/sec.json" 2>/dev/null; rc=$?
ok "an update that keeps it passes (exit $rc)" "$([ "$rc" = 0 ] && echo 1 || echo 0)"
# rollback: the update rendered a different mode; the record holds the PlanetScale one
printf 'name = "x"\n[vars]\nSITE_ORIGIN = "x"\nHYPERDRIVE_SQL_MODE = "NO_ZERO_DATE"\nOBJECT_CACHE_VERSIONS = "on"\n' > "$T/rb-in.toml"
printf '{"v":1,"settings":{"HYPERDRIVE_SQL_MODE":"%s","OBJECT_CACHE_VERSIONS":"0","HYPERDRIVE_PROVIDER":"planetscale"},"secrets":[]}' "$PS_MODE" > "$T/rb-rec.json"
envrun HYPERDRIVE_SQL_MODE=NO_ZERO_DATE python3 -I "$SS" rollback-conf "$T/rb-in.toml" "$T/rb-rec.json" "$T/rb-out.toml" 2> "$T/rb.err"; rc=$?
ok "rollback puts the recorded mode back and versions off, names nothing LEFT (exit $rc)" "$([ "$rc" = 0 ] && grep -qx "HYPERDRIVE_SQL_MODE = \"$PS_MODE\"" "$T/rb-out.toml" && ! grep -q OBJECT_CACHE_VERSIONS "$T/rb-out.toml" && ! grep -q 'ROLLBACK LEFT' "$T/rb.err" && echo 1 || echo 0)"
printf 'name = "x"\n[vars]\nSITE_ORIGIN = "x"\n' > "$T/rb-in2.toml"
envrun python3 -I "$SS" rollback-conf "$T/rb-in2.toml" "$T/rb-rec.json" "$T/rb-out2.toml" 2> "$T/rb2.err"; rc=$?
ok "a mode the config has no line for is NAMED in ROLLBACK LEFT, exit 4 (exit $rc)" "$([ "$rc" = 4 ] && grep -q 'ROLLBACK LEFT.*HYPERDRIVE_SQL_MODE' "$T/rb2.err" && echo 1 || echo 0)"
printf '{"v":1,"settings":{"HYPERDRIVE_SQL_MODE":"NO_BACKSLASH_ESCAPES"},"secrets":[]}' > "$T/rb-bad.json"
envrun HYPERDRIVE_SQL_MODE=NO_ZERO_DATE python3 -I "$SS" rollback-conf "$T/rb-in.toml" "$T/rb-bad.json" "$T/rb-out3.toml" 2> "$T/rb3.err"; rc=$?
ok "a bad recorded mode is never written back into the config; it is named (exit $rc)" "$([ "$rc" = 4 ] && ! grep -q NO_BACKSLASH_ESCAPES "$T/rb-out3.toml" && grep -q 'HYPERDRIVE_SQL_MODE' "$T/rb3.err" && echo 1 || echo 0)"

echo "8. R1: the onboard file is PARSED (adopt_env.py), never sourced"
AE="$WFP/adopt_env.py"
good() { printf 'HYPERDRIVE_ID=%s\nSQL_MODE=%s\nPROVIDER=planetscale\n' "$ID" "$PS_MODE" > "$1"; chmod 600 "$1"; }
good "$T/o.env"
r=$(envrun python3 -I "$AE" "$T/o.env" 2>/dev/null); rc=$?
ok "a good file: the id, the mode and the provider (exit $rc)" "$([ "$rc" = 0 ] && [ "$r" = "HYPERDRIVE_ID $ID
SQL_MODE $PS_MODE
PROVIDER planetscale" ] && echo 1 || echo 0)"
refuse() { # refuse <label> <file>
  envrun python3 -I "$AE" "$2" > "$T/ae.out" 2> "$T/ae.err"; rc=$?
  ok "$1: refused (exit $rc), nothing printed" "$([ "$rc" = 2 ] && [ ! -s "$T/ae.out" ] && echo 1 || echo 0)"
}
# psi1205 (#1745): PLACEMENT rides in the onboard file (derived from the PlanetScale region), checked at this line.
printf 'HYPERDRIVE_ID=%s\nSQL_MODE=%s\nPROVIDER=planetscale\nPLACEMENT=aws:us-east-1\n' "$ID" "$PS_MODE" > "$T/o-pl.env"; chmod 600 "$T/o-pl.env"
r=$(envrun python3 -I "$AE" "$T/o-pl.env" 2>/dev/null); rc=$?
ok "a file with PLACEMENT: it is printed after the provider (exit $rc)" "$([ "$rc" = 0 ] && [ "$r" = "HYPERDRIVE_ID $ID
SQL_MODE $PS_MODE
PROVIDER planetscale
PLACEMENT aws:us-east-1" ] && echo 1 || echo 0)"
good "$T/o644.env"; chmod 644 "$T/o644.env"; refuse "mode 644" "$T/o644.env"
good "$T/o660.env"; chmod 660 "$T/o660.env"; refuse "mode 660" "$T/o660.env"
ln -sf "$T/o.env" "$T/o-link.env"; refuse "a symlink" "$T/o-link.env"
mkdir -p "$T/adir"; refuse "a directory" "$T/adir"
refuse "a missing file" "$T/nope.env"
printf 'HYPERDRIVE_ID=%s\nSQL_MODE=%s\n$(touch %s/pwned)\n' "$ID" "$PS_MODE" "$T" > "$T/o-cmd.env"; chmod 600 "$T/o-cmd.env"; refuse "a command line in the file" "$T/o-cmd.env"
ok "the file was never evaluated (no file was made by it)" "$([ ! -e "$T/pwned" ] && echo 1 || echo 0)"
printf 'HYPERDRIVE_ID=%s\nSQL_MODE=%s; touch %s/pwned2\n' "$ID" "$PS_MODE" "$T" > "$T/o-semi.env"; chmod 600 "$T/o-semi.env"; refuse "a value with a shell command" "$T/o-semi.env"
printf 'HYPERDRIVE_ID=%s\nSQL_MODE=NO_BACKSLASH_ESCAPES\nPROVIDER=planetscale\n' "$ID" > "$T/o-mode.env"; chmod 600 "$T/o-mode.env"; refuse "a mode off the allowlist" "$T/o-mode.env"
printf 'HYPERDRIVE_ID=%s\nSQL_MODE=\nPROVIDER=__proto__\n' "$ID" > "$T/o-prov.env"; chmod 600 "$T/o-prov.env"; refuse "a provider off the set" "$T/o-prov.env"
for pv in 'us-east-1' 'aws:' 'aws:x' 'AWS:us-east-1' 'aws:us east' 'aws:us-east-1;id' 'aws:us-east-1:x' '$(id)' 'aws:'$(printf 'a%.0s' $(seq 1 41)); do
  printf 'HYPERDRIVE_ID=%s\nPLACEMENT=%s\n' "$ID" "$pv" > "$T/o-badpl.env"; chmod 600 "$T/o-badpl.env"; refuse "a PLACEMENT of $pv" "$T/o-badpl.env"
done
printf 'HYPERDRIVE_ID=%s\nPROVIDER=aws:planetscale\n' "$ID" > "$T/o-colon.env"; chmod 600 "$T/o-colon.env"; refuse "a colon in a value that is not PLACEMENT" "$T/o-colon.env"
printf 'HYPERDRIVE_ID=%s\nPLACEMENT=host\n' "$ID" > "$T/o-host.env"; chmod 600 "$T/o-host.env"; r=$(envrun python3 -I "$AE" "$T/o-host.env" 2>/dev/null); ok "PLACEMENT host is accepted (placement_check allows it)" "$([ "$r" = "HYPERDRIVE_ID $ID
PLACEMENT host" ] && echo 1 || echo 0)"
printf 'HYPERDRIVE_ID=%s\nHYPERDRIVE_ID=%s\n' "$ID" "$ID2" > "$T/o-dup.env"; chmod 600 "$T/o-dup.env"; refuse "a key twice" "$T/o-dup.env"
printf 'HYPERDRIVE_ID=%s\nMYSQL_PASSWORD=%s\n' "$ID" "$CANARY" > "$T/o-pw.env"; chmod 600 "$T/o-pw.env"; refuse "an unknown key (a password is never a known key)" "$T/o-pw.env"
ok "the refusal does not echo a secret value" "$(grep -q "$CANARY" "$T/ae.err" "$T/ae.out" && echo 0 || echo 1)"
printf 'HYPERDRIVE_ID=%s\n' "NOTHEX" > "$T/o-id.env"; chmod 600 "$T/o-id.env"; refuse "an id that is not 32 hex" "$T/o-id.env"
printf "HYPERDRIVE_ID='%s'\n" "$ID" > "$T/o-q.env"; chmod 600 "$T/o-q.env"; refuse "a quoted value" "$T/o-q.env"
printf 'export HYPERDRIVE_ID=%s\n' "$ID" > "$T/o-ex.env"; chmod 600 "$T/o-ex.env"; refuse "an export line" "$T/o-ex.env"
r=$(envrun HYPERDRIVE_ID="$ID" python3 -I "$AE" 2>/dev/null); ok "no file: the id from the environment" "$([ "$r" = "HYPERDRIVE_ID $ID" ] && echo 1 || echo 0)"
envrun HYPERDRIVE_ID="$ID2" python3 -I "$AE" "$T/o.env" >/dev/null 2>&1; rc=$?; ok "the file and the environment disagree: refused (exit $rc)" "$([ "$rc" = 2 ] && echo 1 || echo 0)"
envrun python3 -I "$AE" >/dev/null 2>&1; rc=$?; ok "no file and no id: refused (exit $rc)" "$([ "$rc" = 2 ] && echo 1 || echo 0)"

echo "Managed MySQL uses the account CA and reads TLS back from Hyperdrive"
(
  export ROOT WFP
  . "$WFP/kind-a.sh"; . "$ROOT/deploy/lib/provider.sh"
  export MYSQL_USER=wp MYSQL_DATABASE=wordpress MYSQL_PASSWORD="$CANARY" MYSQL_PORT=3307
  export MYSQL_CA_CERTIFICATE_ID=01234567-89ab-cdef-0123-456789abcdef
  hd_name() { printf 'wp-wfp-%s' "$1"; }
  api() {
    if [ "$1" = POST ]; then
      cat > "$T/managed-origin.json"
      printf '{"success":true,"result":{"id":"%s"}}\n200' "$ID"
    else
      python3 -I -c 'import json, sys
with open(sys.argv[1]) as body_file:
    body = json.load(body_file)
if sys.argv[2] == "missing":
    body.pop("mtls")
elif sys.argv[2] == "ca-only":
    body["mtls"]["sslmode"] = "VERIFY_CA"
print(json.dumps({"result": body}))' "$T/managed-origin.json" "${TEST_TLS:-}"
      printf 200
    fi
  }
  for origin in aws gcp-ip gcp-dns; do
    case "$origin" in
      aws)
        unset HYPERDRIVE_PROVIDER
        export MYSQL_HOST=wp.cluster-abc123.us-east-1.rds.amazonaws.com
        provider=aws mode=VERIFY_IDENTITY ;;
      gcp-ip)
        export MYSQL_HOST=203.0.113.10 HYPERDRIVE_PROVIDER=gcp
        provider=gcp mode=VERIFY_CA ;;
      gcp-dns)
        export MYSQL_HOST=mysql.example.com HYPERDRIVE_PROVIDER=gcp
        provider=gcp mode=VERIFY_IDENTITY ;;
    esac
    a_managed_mysql_prepare || exit 1
    [ "$HYPERDRIVE_PROVIDER" = "$provider" ] || exit 1
    [ "$(hd_create sample 2>"$T/managed.err")" = "$ID" ] || exit 1
    python3 -I - "$T/managed-origin.json" "$mode" "$MYSQL_CA_CERTIFICATE_ID" <<'PYEOF' || exit 1
import json, sys
with open(sys.argv[1]) as body_file:
    body = json.load(body_file)
assert body["origin"]["port"] == 3307 and body["caching"]["disabled"] is True
assert body["mtls"] == {"sslmode": sys.argv[2], "ca_certificate_id": sys.argv[3]}
PYEOF
    hd_readback sample "$ID" adopted >/dev/null 2>&1 || exit 1
    if TEST_TLS=missing hd_readback sample "$ID" adopted >/dev/null 2>&1; then exit 1; fi
    if [ "$mode" = VERIFY_IDENTITY ] && TEST_TLS=ca-only hd_readback sample "$ID" adopted >/dev/null 2>&1; then exit 1; fi
    if MYSQL_CA_CERTIFICATE_ID= a_managed_mysql_prepare >/dev/null 2>&1; then exit 1; fi
  done
)
rc=$?
ok "AWS and Cloud SQL creates and adopts require the correct TLS mode" "$([ "$rc" = 0 ] && echo 1 || echo 0)"

echo "9. R1: a_adopt_resolve, hd_state and hd_delete (the API is a stub)"
( # a subshell: the stubs and the sourced file stay here
  export ROOT WFP; . "$WFP/kind-a.sh"; . "$ROOT/deploy/lib/provider.sh"
  BODY=""; CODE=200
  api() { printf '%s\n%s' "$BODY" "$CODE"; }
  list_sites() { :; }  # #1786: no other site records anything (the workspaces are read before an adopt)
  cfg() { printf '{"success":true,"result":{"id":"%s","name":"onboard-x","origin":{"scheme":"mysql","host":"us-east.connect.psdb.cloud","port":3306,"database":"shop","user":"psuser"},"caching":{"disabled":%s}}}' "$ID" "$1"; }
  A() { ADOPT_HD_ID=; ( for a in "$@"; do export "$a"; done; a_adopt_resolve > "$T/ad.out" 2> "$T/ad.err"; rc=$?; echo "rc=$rc id=${ADOPT_HD_ID:-} host=${MYSQL_HOST:-} db=${MYSQL_DATABASE:-} user=${MYSQL_USER:-} port=${MYSQL_PORT:-} pw=${MYSQL_PASSWORD:-gone} mode=${HYPERDRIVE_SQL_MODE:-} prov=${HYPERDRIVE_PROVIDER:-}" ); }
  BODY=$(cfg true)
  r=$(A ONBOARD_ENV="$T/o.env" MYSQL_PASSWORD="$CANARY")
  ok "adopt from the file: id, host, database, user and port read back; no login needed; the password is removed from the run ($r)" "$([ "$r" = "rc=0 id=$ID host=us-east.connect.psdb.cloud db=shop user=psuser port=3306 pw=gone mode=$PS_MODE prov=planetscale" ] && echo 1 || echo 0)"
  ok "the password is in no output line" "$(grep -q "$CANARY" "$T/ad.out" "$T/ad.err" && echo 0 || echo 1)"
  r=$(A HYPERDRIVE_ID="$ID" HYPERDRIVE_PROVIDER=planetscale); ok "adopt from the environment id ($r)" "$(grep -q "^rc=0 id=$ID " <<<"$r" && echo 1 || echo 0)"
  r=$(A); ok "no id and no file: nothing adopted, rc 0, the old MYSQL_* path ($r)" "$(grep -q '^rc=0 id= ' <<<"$r" && echo 1 || echo 0)"
  BODY=$(cfg false); r=$(A ONBOARD_ENV="$T/o.env")
  ok "a config with query caching ON is refused ($r)" "$(grep -q '^rc=2 id= ' <<<"$r" && echo 1 || echo 0)"
  BODY=$(cfg true); CODE=404; r=$(A ONBOARD_ENV="$T/o.env")
  ok "a config that does not read back is refused ($r)" "$(grep -q '^rc=2 id= ' <<<"$r" && echo 1 || echo 0)"
  CODE=200
  r=$(A ONBOARD_ENV="$T/o.env" MYSQL_HOST=other.example); ok "a MYSQL_HOST that differs from the config is refused ($r)" "$(grep -q '^rc=2 id= ' <<<"$r" && echo 1 || echo 0)"
  r=$(A ONBOARD_ENV="$T/o.env" HYPERDRIVE_SQL_MODE=NO_ZERO_DATE); ok "a mode that differs from the file's is refused ($r)" "$(grep -q '^rc=2 id= ' <<<"$r" && echo 1 || echo 0)"
  printf 'HYPERDRIVE_ID=%s\nSQL_MODE=%s\n' "$ID" "$PS_MODE" > "$T/o-old.env"; chmod 600 "$T/o-old.env"
  r=$(A ONBOARD_ENV="$T/o-old.env"); ok "a file with a mode and no provider is refused: OBJECT_CACHE_VERSIONS could not be derived ($r)" "$(grep -q '^rc=2 id= ' <<<"$r" && grep -q 'no PROVIDER' "$T/ad.err" && echo 1 || echo 0)"
  r=$(A ONBOARD_ENV="$T/o-old.env" HYPERDRIVE_PROVIDER=planetscale); ok "...unless the run names the provider ($r)" "$(grep -q '^rc=0 id=' <<<"$r" && echo 1 || echo 0)"
  # psi1205 (#1745): PLACEMENT from the onboard file when the run set none; the run's own wins; none anywhere stays empty
  P() { ( for a in "$@"; do export "$a"; done; a_adopt_resolve > "$T/pl.out" 2> "$T/pl.err"; echo "rc=$? placement=${PLACEMENT:-}" ); }
  BODY=$(cfg true)
  r=$(P ONBOARD_ENV="$T/o-pl.env"); ok "PLACEMENT is taken from the onboard file when the run has none ($r)" "$([ "$r" = "rc=0 placement=aws:us-east-1" ] && echo 1 || echo 0)"
  ok "...and the run says where it came from" "$(grep -q 'PLACEMENT aws:us-east-1 (from the onboard file)' "$T/pl.out" && echo 1 || echo 0)"
  r=$(P ONBOARD_ENV="$T/o-pl.env" PLACEMENT=aws:eu-west-1); ok "an explicit PLACEMENT wins over the file ($r)" "$([ "$r" = "rc=0 placement=aws:eu-west-1" ] && echo 1 || echo 0)"
  r=$(P ONBOARD_ENV="$T/o.env"); ok "a file with no PLACEMENT and a run with none leaves it unset ($r)" "$([ "$r" = "rc=0 placement=" ] && echo 1 || echo 0)"
  # a_inputs_check: an adopted run needs no user and no password
  r=$( (ADOPT_HD_ID=$ID; MYSQL_HOST=h.example; MYSQL_DATABASE=shop; MYSQL_USER=psuser; PLACEMENT=aws:us-east-1; unset MYSQL_PASSWORD; WFP_CUSTOM_DOMAIN=0; a_inputs_check >/dev/null 2>"$T/ai.err"; echo $?) )
  ok "a_inputs_check passes an adopted run with no MYSQL_PASSWORD (rc $r)" "$([ "$r" = 0 ] && echo 1 || echo 0)"
  r=$( (ADOPT_HD_ID=; MYSQL_HOST=h.example; MYSQL_DATABASE=shop; MYSQL_USER=psuser; PLACEMENT=aws:us-east-1; unset MYSQL_PASSWORD; a_inputs_check >/dev/null 2>"$T/ai.err"; echo $?) )
  ok "...and still refuses the old path with no MYSQL_PASSWORD (rc $r)" "$([ "$r" = 2 ] && grep -q MYSQL_PASSWORD "$T/ai.err" && echo 1 || echo 0)"
  r=$( (ADOPT_HD_ID=$ID; MYSQL_HOST=h.example; MYSQL_DATABASE=my-store; MYSQL_USER=psuser; PLACEMENT=aws:us-east-1; unset MYSQL_PASSWORD; WFP_CUSTOM_DOMAIN=0; a_inputs_check >/dev/null 2>"$T/ai.err"; echo $?) )
  ok "a_inputs_check passes a database name with a hyphen, the guide's my-store (#1773) (rc $r)" "$([ "$r" = 0 ] && echo 1 || echo 0)"
  r=$( (ADOPT_HD_ID=$ID; MYSQL_HOST=h.example; MYSQL_DATABASE='my store'; MYSQL_USER=psuser; PLACEMENT=aws:us-east-1; unset MYSQL_PASSWORD; WFP_CUSTOM_DOMAIN=0; a_inputs_check >/dev/null 2>"$T/ai.err"; echo $?) )
  ok "...and still refuses a name with a space (rc $r)" "$([ "$r" = 2 ] && grep -q 'must be a database name' "$T/ai.err" && echo 1 || echo 0)"
  for bad in -f --skip-ssl; do
    r=$( (ADOPT_HD_ID=$ID; MYSQL_HOST=h.example; MYSQL_DATABASE=$bad; MYSQL_USER=psuser; PLACEMENT=aws:us-east-1; unset MYSQL_PASSWORD; WFP_CUSTOM_DOMAIN=0; a_inputs_check >/dev/null 2>"$T/ai.err"; echo $?) )
    ok "...and refuses a name starting with a hyphen, $bad (rc $r)" "$([ "$r" = 2 ] && grep -q 'must be a database name' "$T/ai.err" && echo 1 || echo 0)"
  done
  # hd_state / hd_delete by the recorded id
  : > "$T/calls"
  hd_configs() { :; }                      # no config is named wp-wfp-adopted
  api_code() { echo "$1 $2" >> "$T/calls"; if [ "$1" = GET ] && [ -f "$T/deleted" ]; then echo 404; else echo 200; fi; }
  gone() { echo "gone-check $2" >> "$T/calls"; [ -f "$T/deleted" ]; }
  REC_SITE=adopted; REC_HD_ID=$ID
  ok "hd_state reads an adopted config by the recorded id: yes" "$([ "$(hd_state adopted)" = yes ] && echo 1 || echo 0)"
  api_code() { echo "$1 $2" >> "$T/calls"; [ "$1" = DELETE ] && : > "$T/deleted"; if [ "$1" = GET ] && [ -f "$T/deleted" ]; then echo 404; else echo 200; fi; }
  hd_delete adopted > /dev/null 2>&1; rc=$?
  ok "hd_delete (site remove) deletes the adopted config by id and reads it back gone (rc $rc)" "$([ "$rc" = 0 ] && grep -qx "DELETE /hyperdrive/configs/$ID" "$T/calls" && grep -qx "gone-check /hyperdrive/configs/$ID" "$T/calls" && echo 1 || echo 0)"
  rm -f "$T/deleted"; : > "$T/calls"; REC_SITE=other
  hd_delete adopted > /dev/null 2>&1
  ok "a remove of a site that does not own the recorded id deletes nothing" "$(grep -q DELETE "$T/calls" && echo 0 || echo 1)"
  api_code() { echo "$1 $2" >> "$T/calls"; [ "$1" = DELETE ] && : > "$T/deleted"; if [ -f "$T/deleted" ]; then echo 404; else echo 200; fi; }
  rm -f "$T/deleted"; : > "$T/calls"; REC_SITE=adopted; REC_HD_ID=$ID
  hd_state adopted >/dev/null; ok "hd_state: yes while the config is there" "$([ "$(hd_state adopted)" = yes ] && echo 1 || echo 0)"
  : > "$T/deleted"; ok "hd_state: no once it reads 404" "$([ "$(hd_state adopted)" = no ] && echo 1 || echo 0)"
  exit "$fails"
); sub=$?; fails=$((fails + sub))

echo "10. wiring in deploy/wfp/site and deploy.sh"
ok "site add adopts BEFORE the inputs check, then applies the provider" "$(awk '/a_adopt_resolve "\$s" \|\| exit 2/{a=NR} /a_inputs_check \|\| exit 2/{b=NR} /provider_apply a \|\| exit 2/{c=NR} END{exit !(a && b && c && a<b && b<c)}' "$WFP/site" && echo 1 || echo 0)"
ok "site add keeps the login out of the build: unset after the check, passed to hd_create only" "$(grep -q 'SITE_HD_PW=${MYSQL_PASSWORD:-}; unset MYSQL_PASSWORD' "$WFP/site" && grep -q 'SITE_HD_ID=$(MYSQL_PASSWORD=$SITE_HD_PW hd_create "$s")' "$WFP/site" && echo 1 || echo 0)"
ok "an adopted add makes no config (hd_create is on the else branch only)" "$(awk '/if \[ -n "\$ADOPT_HD_ID" \]; then/{f=1} f&&/hd_readback "\$s" "\$SITE_HD_ID" adopted/{a=1} f&&/else/{e=1} f&&e&&/hd_create/{c=1} END{exit !(a&&c)}' "$WFP/site" && echo 1 || echo 0)"
ok "site update applies the provider after the record is merged and before the render" "$(awk '/keep_settings "\$bucket"/{k=NR} /provider_apply "\$SITE_KIND"/{p=NR} /conformance_var "\$s"/{c=NR} END{exit !(k && p && c && k<p && p<c)}' "$WFP/site" && echo 1 || echo 0)"
ok "SITE_SETTINGS (lib.sh), the update's local -x line (site) and SETTINGS (site_settings.py) all carry the three" "$(grep -q bad <<<"$(for k in HYPERDRIVE_SQL_MODE OBJECT_CACHE_VERSIONS HYPERDRIVE_PROVIDER; do grep -q "SITE_SETTINGS=.*\b$k\b" "$WFP/lib.sh" && grep -q "$k=\"\${$k:-}\"" "$WFP/site" && grep -q "\"$k\"" "$SS" || echo bad; done)" && echo 0 || echo 1)"
ok "HYPERDRIVE_SQL_MODE is in DROPPABLE_VARS" "$(python3 -I -c 'import sys; sys.dont_write_bytecode=True; sys.path.insert(0, sys.argv[1]); import site_settings as s; sys.exit(0 if "HYPERDRIVE_SQL_MODE" in s.DROPPABLE_VARS else 1)' "$WFP" && echo 1 || echo 0)"
ok "deploy.sh runs provider_apply and has no [A-Za-z_,]* check left" "$(grep -q 'provider_apply a || exit 2' "$ROOT/deploy/deploy.sh" && ! grep -q 'A-Za-z_,\]\*' "$ROOT/deploy/deploy.sh" && echo 1 || echo 0)"
ok "no door keeps the old [A-Za-z_,]* class for the mode (cli, server-config, aVars)" "$(grep -n 'A-Za-z_,\]\*' "$ROOT"/deploy/provision/cli.mjs "$ROOT"/deploy/provision/server-config.mjs "$ROOT"/deploy/provision/wp-site-config.mjs "$ROOT"/deploy/onboard/onboard.mjs | grep -v '^[^:]*:[0-9]*:\s*//' | grep -q . && echo 0 || echo 1)"

echo "11. end to end through the real record_settings and keep_settings (a stand-in R2): site add records, a plain site update keeps"
python3 -I "$HERE/fake-s3.py" "$T/s3port" & S3PID=$!
for _ in $(seq 1 50); do [ -s "$T/s3port" ] && break; sleep 0.1; done
(
  export WFP_S3_ENDPOINT="http://127.0.0.1:$(cat "$T/s3port")" WFP_S3_KEY_ID=test-key WFP_S3_SECRET=test-secret CLOUDFLARE_ACCOUNT_ID=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa ACCOUNT_ID=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
  # shellcheck disable=SC1091
  . "$WFP/lib.sh"
  W=$T/e2e; mkdir -p "$W"; B=pf-e2e-bucket
  # site add on PlanetScale: the run carries the provider only; add derives and records
  ( export HYPERDRIVE_PROVIDER=planetscale SITE_KIND=a PLACEMENT=aws:us-east-1 MYSQL_PASSWORD="$CANARY"
    . "$ROOT/deploy/lib/provider.sh"; provider_apply a > /dev/null 2>&1 || exit 9
    record_settings "$B" "$W" > "$T/e2e-add.out" 2>&1 ) || echo "add rc $?" >> "$T/e2e.err"
  ok "site add records the mode, the versions flag and the provider" "$(python3 -I -c 'import json,sys; s=json.load(open(sys.argv[1]))["settings"]; sys.exit(0 if s.get("HYPERDRIVE_SQL_MODE")==sys.argv[2] and s.get("OBJECT_CACHE_VERSIONS")=="0" and s.get("HYPERDRIVE_PROVIDER")=="planetscale" else 1)' "$W/settings-rec.json" "$PS_MODE" && echo 1 || echo 0)"
  ok "CANARY: the record in the bucket holds no login" "$(python3 -I "$SS" get "$B" "$W/stored.json" && ! grep -q "$CANARY" "$W/stored.json" && echo 1 || echo 0)"
  # a PLAIN site update: nothing from the add is in the environment (update_one's local -x turns each into empty)
  ( unset HYPERDRIVE_PROVIDER HYPERDRIVE_SQL_MODE OBJECT_CACHE_VERSIONS MYSQL_PASSWORD
    export HYPERDRIVE_SQL_MODE="" OBJECT_CACHE_VERSIONS="" HYPERDRIVE_PROVIDER="" SITE_KIND=a PLACEMENT=aws:us-east-1 # a kind a update stamps its placement, as the add did
    SETTINGS_RECORDED=0; keep_settings "$B" "$W" > /dev/null 2> "$T/e2e-keep.err" || exit 9
    [ "$HYPERDRIVE_SQL_MODE" = "$PS_MODE" ] && [ "$OBJECT_CACHE_VERSIONS" = 0 ] && [ "$HYPERDRIVE_PROVIDER" = planetscale ] || exit 8
    provider_apply a > /dev/null 2>&1 || exit 7
    record_settings "$B" "$W" > /dev/null 2>&1 || exit 6
    echo "$HYPERDRIVE_SQL_MODE $OBJECT_CACHE_VERSIONS $HYPERDRIVE_PROVIDER" > "$T/e2e-after.txt" )
  rc=$?
  ok "a plain update keeps all three (rc $rc: 9 keep refused, 8 values lost, 7 provider refused, 6 record failed)" "$([ "$rc" = 0 ] && [ "$(cat "$T/e2e-after.txt")" = "$PS_MODE 0 planetscale" ] && echo 1 || echo 0)"
  python3 -I "$SS" get "$B" "$W/stored2.json" && ok "and the record is the same after the update" "$(cmp -s "$W/stored.json" "$W/stored2.json" && echo 1 || echo 0)"
  # #4514: a live site with no mode stays with none: the default is for site add only
  printf '{"v":1,"settings":{"HYPERDRIVE_PROVIDER":"azure"},"secrets":[]}' > "$W/nomode.json"
  python3 -I "$SS" put "$B" "$W/nomode.json" 2>/dev/null
  r=$( export HYPERDRIVE_SQL_MODE="" OBJECT_CACHE_VERSIONS="" HYPERDRIVE_PROVIDER="" SITE_KIND=a PLACEMENT=aws:us-east-1
    . "$ROOT/deploy/lib/provider.sh"; SETTINGS_RECORDED=0; keep_settings "$B" "$W" >/dev/null 2>&1 || exit 9; provider_apply a >/dev/null 2>&1 || exit 7
    record_settings "$B" "$W" >/dev/null 2>&1 || exit 6; python3 -I "$SS" get "$B" "$W/nomode-after.json" || exit 5
    echo "[${HYPERDRIVE_SQL_MODE:-}] $(grep -c HYPERDRIVE_SQL_MODE "$W/nomode-after.json")" )
  ok "#4514 a plain update of a site with no mode adds none ($r)" "$([ "$r" = "[] 0" ] && echo 1 || echo 0)"
  ok "#4514 only the add branch of deploy/wfp/site gives the default" "$([ "$(grep -c 'sql_mode_new_site ' "$WFP/site")" = 1 ] && awk '/^if \[ "\$cmd" = add \]; then/{a=NR} /sql_mode_new_site /{b=NR} /a_inputs_check \|\| exit 2/{c=NR} END{exit !(a && b>a && c && b>c)}' "$WFP/site" && echo 1 || echo 0)"
  # the same update, the record holds a bad mode: it stops and names the key
  printf '{"v":1,"settings":{"HYPERDRIVE_SQL_MODE":"NO_BACKSLASH_ESCAPES","HYPERDRIVE_PROVIDER":"planetscale"},"secrets":[]}' > "$W/badrec.json"
  python3 -I "$SS" put "$B" "$W/badrec.json" 2>/dev/null
  ( export HYPERDRIVE_SQL_MODE="" OBJECT_CACHE_VERSIONS="" HYPERDRIVE_PROVIDER=""; keep_settings "$B" "$W" > /dev/null 2> "$T/e2e-bad.err" ); rc=$?
  ok "a recorded bad mode: keep_settings refuses the update (rc $rc) and names HYPERDRIVE_SQL_MODE" "$([ "$rc" = 2 ] && grep -q 'recorded HYPERDRIVE_SQL_MODE is not a valid value' "$T/e2e-bad.err" && echo 1 || echo 0)"
  exit "$fails"
)
sub=$?; kill "$S3PID" 2>/dev/null; wait "$S3PID" 2>/dev/null; [ "$sub" = 0 ] || fails=$((fails + 1))
ok "the end-to-end block ran with no setup error" "$([ ! -s "$T/e2e.err" ] && echo 1 || echo 0)"

echo "12. review fixes: the login is out of every child after the adopt (a real site add, fake children), the other-site config name, the descriptor check, the remove order"
# N4: the REAL deploy/wfp/site add runs, with fake terraform and curl on PATH that record their environment. The canary
# login is in this run's environment. Positive control: the first child (terraform init) sees it, so the recorder can see
# it; from the adopt request on, no child sees it. The run stops at the build check (no build here); the children a
# build would start are not covered, and this says so.
FB="$T/fakebin"; mkdir -p "$FB"; : > "$T/envlog"
for c in terraform wr wrangler npm; do
  printf '#!/bin/bash\n{ echo "== %s $*"; env; } >> "%s"\ncase "$*" in *"output -raw kv_namespace_id"*) printf aaaabbbbccccddddeeeeffff00001111 ;; *"output -json"*) echo "{\\"kv_namespace_id\\":{\\"value\\":\\"aaaabbbbccccddddeeeeffff00001111\\"}}" ;; *"output -raw"*) printf x ;; esac\nexit 0\n' "$c" "$T/envlog" > "$FB/$c"
done
cat > "$FB/curl" <<CURL
#!/bin/bash
{ echo "== curl \$*"; env; } >> "$T/envlog"
case "\$*" in
  *hyperdrive/configs/$ID*) printf '{"success":true,"result":{"id":"$ID","name":"onboard-x","origin":{"scheme":"mysql","host":"h.psdb.cloud","port":3306,"database":"shop","user":"psuser"},"caching":{"disabled":true}}}\n200' ;;
  *workers/subdomain*) printf '{"success":true,"result":{"subdomain":"acct"}}\n200' ;;
  *hyperdrive/configs\?*|*storage/kv/namespaces\?*) printf '{"success":true,"result":[],"result_info":{"total_pages":1,"total_count":0}}\n200' ;;
  *) printf '{"success":true,"result":null}\n404' ;;
esac
CURL
chmod +x "$FB"/*
printf 'HYPERDRIVE_ID=%s\nSQL_MODE=%s\nPROVIDER=planetscale\n' "$ID" "$PS_MODE" > "$T/n4.env"; chmod 600 "$T/n4.env"
env -i PATH="$FB:/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin" HOME="$T" ACCOUNT_ID=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa CLOUDFLARE_API_TOKEN=tok CLOUDFLARE_ACCOUNT_ID=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa \
  KIND=a PLACEMENT=aws:us-east-1 ONBOARD_ENV="$T/n4.env" MYSQL_PASSWORD="$CANARY" bash "$WFP/site" add pwtest > "$T/n4.out" 2> "$T/n4.err"; rc=$?
ok "the real site add reached the adopt step and removed the login from the run (rc $rc)" "$(grep -q 'adopt: MYSQL_PASSWORD is not used' "$T/n4.out" && grep -q 'adopt: Hyperdrive config' "$T/n4.out" && echo 1 || echo 0)"
ok "positive control: the first child (terraform init) did see the canary, so the recorder can" "$(awk '/^== /{n++} n==1' "$T/envlog" | grep -q "MYSQL_PASSWORD=$CANARY" && echo 1 || echo 0)"
ok "no child from the adopt request on holds the canary (a request to the adopted config, then every later child)" "$(awk -v id="hyperdrive/configs/$ID" '/^== /{on = (on || index($0, id) > 0)} on' "$T/envlog" | grep -q "$CANARY" && echo 0 || echo 1)"
ok "...and that window holds children (a window with none proves nothing)" "$([ "$(awk -v id="hyperdrive/configs/$ID" '/^== /{on = (on || index($0, id) > 0)} on && /^== /' "$T/envlog" | wc -l)" -ge 3 ] && echo 1 || echo 0)"
ok "the canary is in no output line of the add" "$(grep -q "$CANARY" "$T/n4.out" "$T/n4.err" && echo 0 || echo 1)"

# #4514: a NEW kind a site gets the WordPress-safe mode by default. The REAL site add again, with the same fake children;
# the mode is read from the environment of the LAST child of the run (what the build and the render inherit). Onboard
# writes an empty SQL_MODE for every provider but PlanetScale, and that must not count as a value that the run "differs" from.
cat > "$FB/curl" <<CURL
#!/bin/bash
{ echo "== curl \$*"; env; } >> "$T/envlog"
case "\$*" in
  *hyperdrive/configs/$ID*) printf '{"success":true,"result":{"id":"$ID","name":"onboard-x","origin":{"scheme":"mysql","host":"%s","port":3306,"database":"shop","user":"psuser"},"caching":{"disabled":true}}}\n200' "\$(cat "$T/dbhost")" ;;
  *workers/subdomain*) printf '{"success":true,"result":{"subdomain":"acct"}}\n200' ;;
  *hyperdrive/configs\?*|*storage/kv/namespaces\?*) printf '{"success":true,"result":[],"result_info":{"total_pages":1,"total_count":0}}\n200' ;;
  *) printf '{"success":true,"result":null}\n404' ;;
esac
CURL
add_mode() { # add_mode <db host> <onboard SQL_MODE> <onboard PROVIDER, or - for no line> [VAR=value ...]: print the mode of the last child
  local host=$1 fmode=$2 prov=$3; shift 3
  printf '%s' "$host" > "$T/dbhost"; : > "$T/envlog"
  { printf 'HYPERDRIVE_ID=%s\nSQL_MODE=%s\n' "$ID" "$fmode"; [ "$prov" = - ] || printf 'PROVIDER=%s\n' "$prov"; } > "$T/m.env"; chmod 600 "$T/m.env"
  env -i PATH="$FB:/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin" HOME="$T" ACCOUNT_ID=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa CLOUDFLARE_API_TOKEN=tok CLOUDFLARE_ACCOUNT_ID=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa \
    KIND=a PLACEMENT=aws:us-east-1 ONBOARD_ENV="$T/m.env" "$@" bash "$WFP/site" add pwtest > "$T/m.out" 2> "$T/m.err"
  grep -q 'adopt: Hyperdrive config' "$T/m.out" || { echo "not-adopted"; return; }
  awk '/^== /{v="absent"} /^HYPERDRIVE_SQL_MODE=/{v=substr($0, 21)} END{print v}' "$T/envlog"
}
r=$(add_mode h.example.mysql.database.azure.com "" azure); ok "#4514 site add, Azure, an empty SQL_MODE in the onboard file: the default mode ($r)" "$([ "$r" = "$PS_MODE" ] && echo 1 || echo 0)"
r=$(add_mode h.example "" -); ok "#4514 site add, no provider: the default mode ($r)" "$([ "$r" = "$PS_MODE" ] && echo 1 || echo 0)"
ok "#4514 ...and the run says which mode it gave" "$(grep -q "new site: HYPERDRIVE_SQL_MODE=$PS_MODE" "$T/m.out" && echo 1 || echo 0)"
r=$(add_mode h.example "" - HYPERDRIVE_SQL_MODE=); ok "#4514 site add, an explicit empty mode: no mode ($r)" "$({ [ "$r" = "" ] || [ "$r" = absent ]; } && echo 1 || echo 0)"
r=$(add_mode h.example.mysql.database.azure.com "" azure HYPERDRIVE_SQL_MODE=NO_ENGINE_SUBSTITUTION); ok "#4514 site add, an explicit mode with an empty SQL_MODE in the file: not refused, the run's mode ($r)" "$([ "$r" = NO_ENGINE_SUBSTITUTION ] && echo 1 || echo 0)"
r=$(add_mode h.psdb.cloud "$PS_MODE" planetscale HYPERDRIVE_SQL_MODE=NO_ENGINE_SUBSTITUTION); ok "#4514 site add, a mode that differs from SQL_MODE in the file is still refused ($r)" "$([ "$r" = not-adopted ] && grep -q 'differs from SQL_MODE' "$T/m.err" && echo 1 || echo 0)"

# N7: a config named wp-wfp-<another site> is not adopted
( fails=0; export ROOT WFP; . "$WFP/kind-a.sh"; . "$ROOT/deploy/lib/provider.sh"
  BODY=""; CODE=200
  api() { printf '%s\n%s' "$BODY" "$CODE"; }
  list_sites() { :; }  # #1786: no other site records anything (the workspaces are read before an adopt)
  nm() { printf '{"success":true,"result":{"id":"%s","name":"%s","origin":{"scheme":"mysql","host":"h.psdb.cloud","port":3306,"database":"shop","user":"psuser"},"caching":{"disabled":true}}}' "$ID" "$1"; }
  A7() { ADOPT_HD_ID=; ( ONBOARD_ENV="$T/o.env"; export ONBOARD_ENV; a_adopt_resolve "$1" >/dev/null 2>"$T/a7.err"; echo "rc=$? id=${ADOPT_HD_ID:-}" ); }
  BODY=$(nm wp-wfp-other); r=$(A7 mine); ok "a config named wp-wfp-other is refused for site mine ($r)" "$(grep -q '^rc=2 id=$' <<<"$r" && grep -q 'belongs to another site' "$T/a7.err" && echo 1 || echo 0)"
  BODY=$(nm wp-wfp-mine); r=$(A7 mine); ok "a config named wp-wfp-mine is the site's own: adopted ($r)" "$(grep -q "^rc=0 id=$ID" <<<"$r" && echo 1 || echo 0)"
  BODY=$(nm onboard-x); r=$(A7 mine); ok "a config with another name (onboard's) is adopted ($r)" "$(grep -q "^rc=0 id=$ID" <<<"$r" && echo 1 || echo 0)"
  BODY=$(nm wp-wfp-); r=$(A7 mine); ok "the bare prefix wp-wfp- is refused ($r)" "$(grep -q '^rc=2' <<<"$r" && echo 1 || echo 0)"
  # #1786: a config id another workspace records is not adopted (two sites on one login; a remove would delete the other's config)
  BODY=$(nm onboard-x)
  list_sites() { printf 'blog\nmine\nshop\n'; }
  hdj() { printf '{"hyperdrive_id":{"value":"%s"}}' "$1"; }
  tfr() { case "$SITE_TF_WORKSPACE" in blog) hdj "$ID2" ;; shop) hdj "$ID" ;; mine) hdj "$ID" ;; esac; }
  r=$(A7 mine); ok "#1786 an id another workspace (shop) records is refused, naming it ($r)" "$(grep -q '^rc=2 id=$' <<<"$r" && grep -q 'already recorded by site shop' "$T/a7.err" && echo 1 || echo 0)"
  tfr() { case "$SITE_TF_WORKSPACE" in blog) hdj "$ID2" ;; shop) hdj "$ID2" ;; mine) hdj "$ID" ;; esac; }
  r=$(A7 mine); ok "#1786 the site's OWN workspace recording the id is not a conflict (a re-add) ($r)" "$(grep -q "^rc=0 id=$ID" <<<"$r" && echo 1 || echo 0)"
  # G1 (ernst): output -json is rc 0 for every honest none; a non-zero rc is a state that cannot be read: refused.
  tfr() { case "$SITE_TF_WORKSPACE" in shop) return 1 ;; *) hdj "$ID2" ;; esac; }
  r=$(A7 mine); ok "#1786 a workspace whose state cannot be read (rc 1) is refused, fail closed ($r)" "$(grep -q '^rc=2 id=$' <<<"$r" && grep -q 'fail closed' "$T/a7.err" && echo 1 || echo 0)"
  tfr() { case "$SITE_TF_WORKSPACE" in shop) printf 'not json' ;; *) hdj "$ID2" ;; esac; }
  r=$(A7 mine); ok "#1786 an answer that is not JSON is refused, fail closed ($r)" "$(grep -q '^rc=2 id=$' <<<"$r" && echo 1 || echo 0)"
  tfr() { case "$SITE_TF_WORKSPACE" in shop) printf '{"kind":{"value":"b"},"snapshot_token":{"value":"x"}}' ;; blog) printf '{}' ;; *) hdj "" ;; esac; }
  r=$(A7 mine); ok "#1786 the honest none (outputs with no hyperdrive_id, an empty state, a kind b empty value) still adopts ($r)" "$(grep -q "^rc=0 id=$ID" <<<"$r" && echo 1 || echo 0)"
  list_sites() { return 1; }
  r=$(A7 mine); ok "#1786 workspaces that cannot be listed: refused, fail closed ($r)" "$(grep -q '^rc=2 id=$' <<<"$r" && grep -q 'fail closed' "$T/a7.err" && echo 1 || echo 0)"
  # G2 (ernst): the REAL list_sites (lib.sh text), with a stub tfr. A failed `workspace list` is rc 1, never an empty list.
  eval "$(sed -n '/^list_sites() {/,/^}/p' "$WFP/lib.sh")"
  tfr() { case "$2" in init) return "${INIT_RC:-0}" ;; workspace) [ "${LIST_RC:-0}" = 0 ] || return 1; printf '%s' "$LIST_OUT" ;; esac; }
  tfr_init() { return "${INIT_RC:-0}"; }  # #2085: list_sites runs init through tfr_init
  LIST_OUT=$'* default\n  blog\n  shop\n'; r=$(list_sites 2>/dev/null; echo "rc=$?"); ok "list_sites: the workspaces, without default (rc 0) ($(echo $r))" "$([ "$r" = $'blog\nshop\nrc=0' ] && echo 1 || echo 0)"
  LIST_OUT=$'* default\n'; r=$(list_sites 2>/dev/null; echo "rc=$?"); ok "list_sites: a site with zero workspaces is rc 0 and empty ($r)" "$([ "$r" = "rc=0" ] && echo 1 || echo 0)"
  LIST_RC=1 LIST_OUT=x; r=$(list_sites 2>/dev/null; echo "rc=$?"); ok "list_sites: a failed workspace list is rc 1 and prints no sites ($r)" "$([ "$r" = "rc=1" ] && echo 1 || echo 0)"
  r=$(INIT_RC=1 list_sites 2>/dev/null; echo "rc=$?"); ok "list_sites: a failed init is rc 1 (as before) ($r)" "$([ "$r" = "rc=1" ] && echo 1 || echo 0)"
  exit "$fails"
); fails=$((fails + $?))

# N3: the descriptor is judged, the path is not looked at twice
printf 'HYPERDRIVE_ID=%s\n' "$ID" > "$T/f3.env"; chmod 600 "$T/f3.env"
python3 -I "$WFP/adopt_env.py" "$T/f3.env" >/dev/null 2>&1; ok "adopt_env: a regular 600 file passes (positive control)" "$([ $? = 0 ] && echo 1 || echo 0)"
mkfifo "$T/fifo.env"; chmod 600 "$T/fifo.env"
perl -e 'alarm 10; exec @ARGV' python3 -I "$WFP/adopt_env.py" "$T/fifo.env" >/dev/null 2>"$T/fifo.err"; rc=$?
ok "adopt_env: a FIFO is refused and does not hang (rc $rc)" "$([ "$rc" = 2 ] && echo 1 || echo 0)"
ln -s "$T/f3.env" "$T/ln.env"; python3 -I "$WFP/adopt_env.py" "$T/ln.env" >/dev/null 2>&1; rc=$?; ok "adopt_env: a symlink is refused (rc $rc)" "$([ "$rc" = 2 ] && echo 1 || echo 0)"
ok "adopt_env: no lstat or stat of the path; the descriptor is judged (os.fstat)" "$(grep -q 'os.fstat(fd)' "$WFP/adopt_env.py" && ! grep -Eq 'os\.(lstat|stat)\(' "$WFP/adopt_env.py" && echo 1 || echo 0)"

# N6: the Hyperdrive config is deleted BEFORE the workspace is destroyed
ok "site.sh down deletes the Hyperdrive config before it destroys the workspace" "$(awk '/hd_delete "\$s"/{a=NR} /tfr site destroy -input=false -auto-approve "\$\{VARS\[@\]\}" >\/dev\/null$/{b=NR} END{exit !(a && b && a<b)}' "$WFP/site.sh" && echo 1 || echo 0)"
ok "a failed delete names the way back (run site remove again)" "$(grep -q 'was NOT removed and the workspace is still there' "$WFP/site.sh" && echo 1 || echo 0)"

echo "13. site add refuses a staged build with an empty OPcache before it makes the Hyperdrive config (#5225)"
# The REAL site add on a copy of the deploy tree with a staged approach A build, BUILD=0, and the fake children above. No
# adopted config, so the add must POST a new one: the full cache is the control that this run reaches that POST.
AR="$T/addroot"; mkdir -p "$AR/runtime/build" "$AR/runtime/vendor"; cp -R "$ROOT/deploy" "$AR/deploy"
cp "$ROOT/runtime/engine.sh" "$ROOT/runtime/opcache-check.py" "$AR/runtime/"
echo "export const ENGINE_TAG = 'e0000000a';" > "$AR/runtime/vendor/engine.mjs"
printf 'e0000000a\n' > "$AR/runtime/build/engine-tag"
echo 'export default "pf-a-staged1";' > "$AR/runtime/build/build-id.js"
# This add runs past the footprint read, so the namespace's script list must answer (an empty one; the script itself is 404).
FB13="$T/fakebin13"; cp -R "$FB" "$FB13"
python3 -I - "$FB13/curl" <<'PYCURL'
import sys
s = open(sys.argv[1]).read()
old = "  *workers/subdomain*)"
assert s.count(old) == 1
new = """  *dispatch/namespaces/*/scripts\\?*) printf '{"success":true,"result":[]}\\n200' ;;
"""
open(sys.argv[1], "w").write(s.replace(old, new + old))
PYCURL
add_cache() { # add_cache <files in opcache.zip>: run the add; sets rc
  python3 -I -c 'import sys, zipfile; z = zipfile.ZipFile(sys.argv[1], "w"); [z.writestr("w/%d.bin" % i, "x") for i in range(int(sys.argv[2]))]; z.close()' "$AR/runtime/build/opcache.zip" "$1"
  : > "$T/envlog"
  env -i PATH="$FB13:/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin" HOME="$T" ACCOUNT_ID=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa CLOUDFLARE_API_TOKEN=tok CLOUDFLARE_ACCOUNT_ID=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa \
    KIND=a PLACEMENT=aws:us-east-1 BUILD=0 MYSQL_HOST=db.example.test MYSQL_DATABASE=shop MYSQL_USER=shopuser MYSQL_PASSWORD="$CANARY" \
    bash "$AR/deploy/wfp/site" add pwtest > "$T/c.out" 2> "$T/c.err"; rc=$?
}
posted() { grep -E '^== curl .*hyperdrive/configs( |$)' "$T/envlog" | grep -q POST && echo 1 || echo 0; }
add_cache 600
ok "#5225 control: with a primed cache the add goes on to POST a Hyperdrive config (rc $rc)" "$(posted)"
add_cache 0
ok "#5225: an empty cache: site add exits 2 with the count and the floor, and POSTs no Hyperdrive config (rc $rc)" "$([ "$rc" = 2 ] && grep -q 'holds 0 files, under the floor of 400' "$T/c.err" && [ "$(posted)" = 0 ] && echo 1 || echo 0)"

[ "$fails" = 0 ] && echo "provider-settings-test: all ok" || { echo "provider-settings-test: $fails failed"; exit 1; }
