#!/usr/bin/env bash
# hb1202 (#1591, TM-HB1202 finding 13): HEAP_PROBE, the heap instrument's deploy gate (deploy/heap-probe.sh), and its use in
# deploy/wfp/lib.sh (render_user). on needs THROWAWAY=1 and a site that is not live (deploy/live-sites/<name>.env or
# deploy/wfp/live-sites/<name>); a nameless run is refused; anything but on, off or unset is refused. A measurement flag:
# never recorded (site_settings.py MEASUREMENT).
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
fails=0
ok() { if [ "$2" = 1 ]; then echo "  ok   $1"; else echo "  FAIL $1"; fails=$((fails+1)); fi; }
T=$(mktemp -d "${TMPDIR:-/tmp}/heap-probe-test.XXXXXX")
trap 'rm -rf "$T"' EXIT
chk() { local n=$1; shift; env -i PATH="$PATH" ROOT="$ROOT" "$@" bash -c ". '$ROOT/deploy/heap-probe.sh' && heap_probe_check '$n'" 2> "$T/chk.err"; }
line() { env -i PATH="$PATH" ROOT="$ROOT" "$@" bash -c ". '$ROOT/deploy/heap-probe.sh' && heap_probe_line"; }

echo "1. the one rule (deploy/heap-probe.sh)"
chk hb9x; ok "unset: allowed, renders nothing" "$([ $? = 0 ] && [ -z "$(line)" ] && echo 1 || echo 0)"
chk hb9x HEAP_PROBE=on THROWAWAY=1; ok "on with THROWAWAY=1 on a throwaway: allowed" "$([ $? = 0 ] && echo 1 || echo 0)"
ok "  and it renders HEAP_PROBE = \"on\"" "$([ "$(line HEAP_PROBE=on THROWAWAY=1)" = 'HEAP_PROBE = "on"' ] && echo 1 || echo 0)"
chk hb9x HEAP_PROBE=on; ok "no THROWAWAY: refused (rc 2), named" "$([ $? = 2 ] && grep -q 'HEAP_PROBE=on needs THROWAWAY=1' "$T/chk.err" && echo 1 || echo 0)"
chk hb9x HEAP_PROBE=on THROWAWAY=0; ok "THROWAWAY=0: refused" "$([ $? = 2 ] && echo 1 || echo 0)"
chk zarapo HEAP_PROBE=on THROWAWAY=1; ok "a deploy/live-sites/<name>.env site: refused even with THROWAWAY=1" "$([ $? = 2 ] && grep -q 'zarapo is a live site' "$T/chk.err" && echo 1 || echo 0)"
chk ggc-test HEAP_PROBE=on THROWAWAY=1; ok "a deploy/wfp/live-sites/<name> site (ggc-test): refused even with THROWAWAY=1" "$([ $? = 2 ] && grep -q 'ggc-test is a live site' "$T/chk.err" && echo 1 || echo 0)"
chk ZaRaPo HEAP_PROBE=on THROWAWAY=1; ok "mixed-case standalone live site is refused and names its marker" "$([ $? = 2 ] && grep -Fq 'ZaRaPo is a live site (deploy/live-sites/zarapo.env)' "$T/chk.err" && echo 1 || echo 0)"
chk GgC-TeSt HEAP_PROBE=on THROWAWAY=1; ok "mixed-case WfP live site is refused and names its marker" "$([ $? = 2 ] && grep -Fq 'GgC-TeSt is a live site (deploy/wfp/live-sites/ggc-test)' "$T/chk.err" && echo 1 || echo 0)"
# #2118: the exact entry is readable by path even when the registry cannot be listed.
R="$T/restricted"
mkdir -p "$R/deploy/live-sites" "$R/deploy/wfp/live-sites" "$R/deploy/lib"
cp "$ROOT/deploy/heap-probe.sh" "$R/deploy/heap-probe.sh"
touch "$R/deploy/live-sites/one.env" "$R/deploy/wfp/live-sites/two"
chmod 311 "$R/deploy/live-sites" "$R/deploy/wfp/live-sites"
restricted_check() {
  ROOT="$R" HEAP_PROBE=on THROWAWAY=1 bash -c '. "$1"; heap_probe_check "$2"' _ "$R/deploy/heap-probe.sh" "$1" 2> "$T/chk.err"
}
if [ -r "$R/deploy/live-sites" ] || [ -r "$R/deploy/wfp/live-sites" ]; then
  echo "  skip restricted registries: this user can still list mode 311 directories"
else
  cp "$ROOT/deploy/lib/live-site.sh" "$R/deploy/lib/live-site.sh"
  restricted_check one
  ok "an exact standalone marker in an unreadable registry refuses the heap probe" "$([ "$?" = 2 ] && grep -Fq 'deploy/live-sites/one.env' "$T/chk.err" && echo 1 || echo 0)"
  restricted_check two
  ok "an exact WfP marker in an unreadable registry refuses the heap probe" "$([ "$?" = 2 ] && grep -Fq 'deploy/wfp/live-sites/two' "$T/chk.err" && echo 1 || echo 0)"

  sed 's/\* "\$standalone"/\*/; s/\* "\$wfp"/\*/' "$ROOT/deploy/lib/live-site.sh" > "$R/deploy/lib/live-site.sh"
  restricted_check one
  ok "mutant without the exact standalone path loses the marker diagnosis" "$([ "$?" = 2 ] && grep -q "cannot read the live-site registry" "$T/chk.err" && echo 1 || echo 0)"
  restricted_check two
  ok "mutant without the exact WfP path loses the marker diagnosis" "$([ "$?" = 2 ] && grep -q "cannot read the live-site registry" "$T/chk.err" && echo 1 || echo 0)"
fi
# The active switches all need both registries, even for an unlisted name.
for gate in heap-probe fault-inject db-clock-tick boot-sql-prefetch; do
  env -i PATH="$PATH" ROOT="$T/missing" THROWAWAY=1 HEAP_PROBE=on FAULT_INJECT=on DB_CLOCK_TICK=on BOOT_SQL_PREFETCH=on \
    bash -c '
      . "$1/deploy/$2.sh"
      case "$2" in
        heap-probe) heap_probe_check sample ;;
        fault-inject) FAULT_INJECT=sql-fail fault_check b-dosql sample ;;
        db-clock-tick) db_clock_tick_check a sample ;;
        boot-sql-prefetch) boot_sql_prefetch_check a sample ;;
      esac
    ' _ "$ROOT" "$gate" 2> "$T/chk.err"
  ok "$gate: missing registry refuses an active measurement" "$([ "$?" = 2 ] && grep -q 'cannot read the live-site registry' "$T/chk.err" && echo 1 || echo 0)"
done
chmod 700 "$R/deploy/live-sites" "$R/deploy/wfp/live-sites"
chk '' HEAP_PROBE=on THROWAWAY=1; ok "no site name: refused (cannot be checked)" "$([ $? = 2 ] && grep -q "needs the site's name" "$T/chk.err" && echo 1 || echo 0)"
chk ggc HEAP_PROBE=off; ok "off is allowed anywhere (it is the default)" "$([ $? = 0 ] && echo 1 || echo 0)"
for bad in 1 yes ON true; do chk hb9x HEAP_PROBE=$bad THROWAWAY=1; ok "HEAP_PROBE=$bad: refused" "$([ $? = 2 ] && grep -q 'must be on, off or unset' "$T/chk.err" && echo 1 || echo 0)"; done

echo "2. deploy/wfp/lib.sh (render_user) uses the same rule"
ok "lib.sh sources deploy/heap-probe.sh through heap_probe_var and render_user calls it with the site" "$(grep -q '\. "\$WFP/../heap-probe.sh"' "$ROOT/deploy/wfp/lib.sh" && grep -q 'heap_probe=$(heap_probe_var "$s") || return 2' "$ROOT/deploy/wfp/lib.sh" && echo 1 || echo 0)"
echo "3. never recorded"
ok "HEAP_PROBE is in site_settings.py MEASUREMENT" "$(python3 -I -c "import sys; sys.path.insert(0, '$ROOT/deploy/wfp'); import site_settings as s; sys.exit(0 if 'HEAP_PROBE' in s.MEASUREMENT else 1)" && echo 1 || echo 0)"
[ "$fails" = 0 ] && echo "heap-probe-test: all ok" || { echo "heap-probe-test: $fails FAIL"; exit 1; }
