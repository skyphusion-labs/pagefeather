#!/bin/bash
# End-to-end check of #563 (#394 Gate 1, OPCACHE_REMOTE): ALL OPcache files in static-asset packs,
# fetched while PHP pauses in open(), NO split and no boot pack. Local wrangler dev (workerd), after
# build.sh, opcache.sh, file-trace.sh and opcache-remote.py. Three runs:
#   1. remote: pages, login, admin, editor, REST write and the store work; pack fetches happen
#      (rfN > 0 summed over fresh-runtime pages) and none fail (rfFail 0);
#   2. cap 0 (REMOTE_FETCH_CAP:0): no pack is fetched, every open of a warm file fails clean, OPcache
#      compiles from source, and the same pages STILL work (rfCapped > 0, rfN 0);
#   3. off (OPCACHE_REMOTE:off): no remote node at all, the pages still work (x-perf remote 'off').
# Check that each built pack answers 404 with and without the spike token (#2156).
# Exits 1 on any failure.
set -u
cd "$(dirname "$0")/.." || exit 1
export DEV_ENV=${DEV_ENV:-dosql-local}
# shellcheck source=port.sh
. ./port.sh
# shellcheck source=tests/private-packs.sh
. ./tests/private-packs.sh
B=
ST=(-H "x-spike-token: ${SPIKE_TOKEN:-local-spike-token}")
PW=local-spike-password
index_info=$(python3 - <<'PYINDEX'
import json
import re

with open("build/opcache-remote-index.js") as index_file:
    match = re.search(r"\{.*\}", index_file.read())
if not match:
    raise SystemExit("FAIL build/opcache-remote-index.js is null: run opcache-split.py --remote first")
index = json.loads(match.group())
packs = index["packs"]
plan = any(type(n) is int and 0 <= n < len(packs) and not packs[n].get("cold") for n in index.get("boot", []))
print(index["id"], int(plan))
PYINDEX
) || exit 1
read -r ID HAVE_PLAN <<< "$index_info"
[ -s "build/public/_pf/$ID/oc-0.zip" ] || { echo "FAIL build/public/_pf/$ID/oc-0.zip is missing"; exit 1; }
[ "$(cat build/opcache-boot-index.js)" = "export default null;" ] || { echo "FAIL build/opcache-boot-index.js is not null: a remote build has no boot pack"; exit 1; }
python3 -c "import zipfile,sys; sys.exit(0 if zipfile.ZipFile('build/opcache.zip').namelist() == [] else 1)" || { echo "FAIL build/opcache.zip is not empty on a remote build"; exit 1; }
# REMOTE_E2E_SITE=1 (#569): the build ALSO ran site-remote.py, so site.zip is empty and every site file
# comes from st-<n>.zip / site-hot.zip packs. Every case then also needs site fetches with no failure
# and nothing capped (OPcache off or capped at 0 must not touch the site: its cap is the hard one).
SITE=${REMOTE_E2E_SITE:-0}
# REMOTE_E2E_SITE_HOLD=<KiB> (#569): every site case also runs with SITE_HOLD_KIB=<KiB>, to measure another
# site held budget (a CEILING). The default, 8192, was chosen on pf570m (#570 issuecomment-6880689593).
SITE_HOLD=${REMOTE_E2E_SITE_HOLD:-}
if [ "$SITE" = 1 ]; then
  python3 -c "import zipfile,sys; sys.exit(0 if zipfile.ZipFile('build/site.zip').namelist() == [] else 1)" || { echo "FAIL build/site.zip is not empty on a SITE_REMOTE build"; exit 1; }
  [ -s "build/public/_pf/$ID/st-0.zip" ] || { echo "FAIL build/public/_pf/$ID/st-0.zip is missing"; exit 1; }
fi
bad=0
ok() { if [ "$2" = 1 ]; then echo "PASS $1"; else echo "FAIL $1"; bad=1; fi; }
STATE=""
trap './run.sh --stop >/dev/null 2>&1; [ -n "$STATE" ] && rm -rf "$STATE"' EXIT
# perf_sum <field>...: boot a NEW runtime (a forced recycle after /_install drops it, #756), GET a few pages, print the summed
# x-perf fields and the boot's remote state, as "rfN=.. rfFail=.. rfCapped=.. remote=..".
perf_sum() {
  curl -q -s "${ST[@]}" -X POST -H "x-admin-password: $PW" "$B/_install" > /dev/null
  # #756: /_install keeps its runtime now, so a forced recycle of a page (x-runtime-recycle: force, spike-gated)
  # drops it, and the NEXT request boots a new runtime.
  curl -q -s -o /dev/null "${ST[@]}" -H "x-runtime-recycle: force" "$B/?nocache=fr$RANDOM"
  local f; f=$(mktemp)
  for u in "/?nocache=r$RANDOM" "/?post_type=product&nocache=r$RANDOM" "/wp-login.php" "/?rest_route=/wp/v2/types&nocache=r$RANDOM"; do
    curl -q -s -D - -o /dev/null "${ST[@]}" -H 'x-mem-ledger: 1' "$B$u" | grep -i '^x-perf:' >> "$f"
  done
  python3 - "$f" <<'PY'
import json, sys
bootN = 0; s = {'rfN': 0, 'rfFail': 0, 'rfCapped': 0, 'rsN': 0, 'rsFail': 0, 'rsRetry': 0, 'rsCapped': 0}; remote = None; n = 0; held = 0; site = None
for line in open(sys.argv[1]):
    d = json.loads(line.split(': ', 1)[1]); n += 1
    for k in s: s[k] += int(d.get(k, 0))
    if d.get('boot') == 1: remote = d.get('remote'); site = d.get('siteRemote'); bootN = int(d.get('rfN', 0))
    held = max(held, int(d.get('rfHeldKiB', 0)))
    # Per page, for the fetch budget (#563): did it boot, how many packs, the held high-water.
    mem = d.get('mem') or {}
    memfs = (mem.get('memfs') or {}).get('totalMiB') if isinstance(mem.get('memfs'), dict) else None
    # MEMORY (#570, the lead): the wasm heap after the render (wasm1MiB), the ledger's MEMFS and inflated
    # MiB, and the held packs. The headroom reach needs an enforced isolate limit: not on local workerd.
    print('page %d: boot=%s rt=%s rtServed=%s rfN=%s rfPacks=%s rfHeldKiB=%s rsN=%s rsPacks=%s rsRetry=%s rsFail=%s rsHeldKiB=%s | wasm1MiB=%s ledgerWasmMiB=%s memfsMiB=%s inflatedMiB=%s' % (n, d.get('boot'), d.get('rt'), d.get('rtServed'), d.get('rfN'), d.get('rfPacks'), d.get('rfHeldKiB'), d.get('rsN'), d.get('rsPacks'), d.get('rsRetry'), d.get('rsFail'), d.get('rsHeldKiB'), d.get('wasm1MiB'), mem.get('wasmMiB'), memfs, mem.get('inflatedMiB')), file=sys.stderr)
# The remote state has spaces ("packs 21 files 2128 cap 64 holdKiB 2048"): one token, so the
# key=value line splits cleanly (a run of the first shape failed here on a correct reading).
print('pages=%d bootRfN=%d rfN=%d rfFail=%d rfCapped=%d heldKiB=%d rsN=%d rsFail=%d rsRetry=%d rsCapped=%d remote=%s site=%s' % (n, bootN, s['rfN'], s['rfFail'], s['rfCapped'], held, s['rsN'], s['rsFail'], s['rsRetry'], s['rsCapped'], str(remote).replace(' ', '_'), str(site).replace(' ', '_')))
PY
  rm -f "$f"
}
run_case() { # run_case <label> <DEV_VARS> <python test on the perf_sum line>
  local label=$1 vars=$2 want=$3
  if [ -n "$STATE" ] || [ -n "${PORT:-}" ] || [ -f .dev-port ] || [ -f .dev-8797.pid ]; then
    ./run.sh --stop >/dev/null || { echo "FAIL $label: previous wrangler dev did not stop"; bad=1; return; }
  fi
  [ -n "$STATE" ] && rm -rf "$STATE"
  STATE=$(mktemp -d "${TMPDIR:-/tmp}/remote-e2e.XXXXXX") || { echo "FAIL $label: cannot make a work directory"; bad=1; return; }
  export PERSIST_TO=$STATE
  [ "$SITE" = 1 ] && [ -n "$SITE_HOLD" ] && vars="${vars:+$vars }SITE_HOLD_KIB:$SITE_HOLD"
  DEV_LOCAL=1 DEV_VARS="$vars" ./run.sh _ping > /dev/null || { echo "FAIL $label: wrangler dev did not start"; bad=1; return; }
  server_port || { echo "FAIL $label: no port"; bad=1; return; }
  B=http://localhost:$PORT
  local install_code install_rc=0
  install_code=$(curl -q -sS -m 120 -o /dev/null -w '%{http_code}' "${ST[@]}" -X POST -H "x-admin-password: $PW" "$B/_install") || install_rc=$?
  if [ "$install_rc" != 0 ] || [ "$install_code" = 000 ]; then
    echo "FAIL $label: wrangler dev on port $PORT did not answer /_install (HTTP $install_code, curl exit $install_rc)" >&2
    if [ -r "dev.log" ]; then tail -40 dev.log >&2; fi
    bad=1
    return
  fi
  curl -q -s "${ST[@]}" -X POST -H "x-admin-password: $PW" "$B/_activate?plugin=woocommerce/woocommerce.php" > /dev/null
  ./e2e.sh "$B" > "build/remote-e2e-$label.log" 2>&1; local e2e=$?
  ok "$label: e2e.sh (pages, login, admin, editor, REST write)" "$([ $e2e = 0 ] && echo 1 || echo 0)"
  B=$B ADMIN_PASSWORD=$PW python3 tests/woo.py > "build/remote-woo-$label.log" 2>&1; local woo=$?
  ok "$label: tests/woo.py (the store and a checkout)" "$([ $woo = 0 ] && echo 1 || echo 0)"
  local line; line=$(perf_sum)
  ok "$label: $line" "$(python3 -c "
import sys; d = dict(kv.split('=', 1) for kv in sys.argv[1].split())
n = lambda k: int(d[k])
hold = lambda: int(d['remote'].split('_holdKiB_')[1].split('_')[0])
capn = lambda: int(d['remote'].split('_cap_')[1].split('_')[0])
held_bound = lambda: hold() + (0 if sys.argv[3] == '1' else 2 * 1280) + 1200
# #569: on a SITE_REMOTE build the boot self-check must have passed (siteRemote ends with selfcheck ok).
site_ok = (n('rsN') > 0 and n('rsFail') == 0 and n('rsCapped') == 0 and d['site'].endswith('selfcheck_ok')) if sys.argv[2] == '1' else n('rsN') == 0
print(1 if ($want) and site_ok else 0)" "$line" "$SITE" "$HAVE_PLAN")"
  check_private_packs "$label" "$B" "${ST[@]}" || bad=1
}
# Read the hold budget from the boot. Allow one open pack over the budget.
# Only builds without a boot plan also allow space for two read-ahead packs.
COLD=${REMOTE_E2E_COLD:-0}
# The boot request's fetch ceiling for the cold default (#2136). History of bootRfN (the boot request) on opcache-build:
#   272, 265, 265  run 48961037854, attempts 1 to 3, 68 to 69 distinct packs; the ceiling was 320 (worst plus about 18 percent)
#   307            PR #5074 (WooCommerce 11.2.3), 85 packs
#   321, 324, 321  runs 52704713447, 52708938332 and 52711668638 (WooCommerce 11.4.2), 91 packs
#   287, 288, 288  run 52750334808, attempts 1 to 3, 115 packs: read-ahead skips a fetched pack (#5093)
# 317 is the worst (288) plus about 10 percent. A local FILE_TRACE of the boot request (2026-12-30) showed that the
# growth with 11.4.2 is WooCommerce's own: the boot reads fewer files
# (1496, was 1541) but more compiled bytes (60.5 MB, was 56.9 MB, uncompressed). Thrash that gets worse (a smaller hold,
# a worse eviction order, a bigger boot) passes the ceiling, goes red, and says so before the 512 cap is near.
BOOT_RFN_MAX=${REMOTE_E2E_BOOT_RFN_MAX:-317}
if [ "$COLD" != 1 ]; then
run_case remote "" "n('pages') == 4 and n('rfN') > 0 and n('rfFail') == 0 and n('rfCapped') == 0 and 0 < n('heldKiB') <= held_bound() and d['remote'].startswith('packs_')"
else
# REMOTE_E2E_COLD=1 (pagefeather#2136): the SHIPPED DEFAULT, a b-dosql build with no hot set (#2089) and remote packs (#598). Its index is a
# split index (cold bodies in ocold packs), so the runtime's default held budget is SPLIT_HOLD_BYTES, 8192 KiB, and the fetch cap is
# SPLIT_FETCH_CAP, 512 (remote-segments.mjs), not the 4096 and 64 the bar above is written for. The runtime reports the budget it took
# (holdKiB, cap in the boot's remote state), so the bar is read from it: the held high-water must not pass holdKiB plus one pack
# (about 1.2 MiB; the pack being opened is always kept), plus the read-ahead packs (2 x 1.25 MiB) when the index has no boot plan
# (the index supplies the boot plan). The state must show the shipped
# defaults (hold 8192, cap 512), so changing either is a deliberate edit of this bar. It goes red when the hold logic overshoots its budget
# by more than a pack (a regression in eviction), or when a default moves.
run_case remote "" "n('pages') == 4 and n('rfN') > 0 and n('rfFail') == 0 and n('rfCapped') == 0 and d['remote'].startswith('packs_') and hold() == 8192 and capn() == 512 and n('bootRfN') <= $BOOT_RFN_MAX and 0 < n('heldKiB') <= held_bound()"
fi
run_case cap0 "REMOTE_FETCH_CAP:0" "n('pages') == 4 and n('rfN') == 0 and n('rfCapped') > 0"
# REMOTE_E2E_HOLDS="2048 8192": measurement runs at other held budgets (the fetch budget, #563; the
# table that chose 4096 is opcache-build run 43603733149).
# The same checks, with the held bound scaled to the budget plus one pack.
for h in ${REMOTE_E2E_HOLDS:-}; do
  run_case "remote-hold$h" "REMOTE_HOLD_KIB:$h" "n('pages') == 4 and n('rfN') > 0 and n('rfFail') == 0 and n('rfCapped') == 0 and 0 < n('heldKiB') <= held_bound() and hold() == $h and d['remote'].startswith('packs_')"
done
if [ "$SITE" = 1 ]; then
  # The lead's ruling on #570: OPcache OFF with SITE_REMOTE is refused at runtime, loudly: a 503 that
  # names it, never a thrash (it cannot fit the fetch budget: every script compiles from source).
  if [ -n "$STATE" ] || [ -n "${PORT:-}" ] || [ -f .dev-port ] || [ -f .dev-8797.pid ]; then
    ./run.sh --stop >/dev/null || { echo "FAIL off: previous wrangler dev did not stop" >&2; exit 1; }
  fi
  [ -n "$STATE" ] && rm -rf "$STATE"
  STATE=$(mktemp -d "${TMPDIR:-/tmp}/remote-e2e.XXXXXX") || { echo "FAIL off: cannot make a work directory" >&2; exit 1; }
  export PERSIST_TO=$STATE
  DEV_LOCAL=1 DEV_VARS="OPCACHE_REMOTE:off" ./run.sh _ping > /dev/null 2>&1 || true
  server_port || true
  if [ -n "${PORT:-}" ]; then
    B=http://localhost:$PORT
  fi
  r=$(curl -q -s -D - -o /dev/null "$B/?nocache=off$RANDOM" | tr -d '\r')
  code=$(printf '%s\n' "$r" | head -1 | awk '{print $2}')
  why=$(printf '%s\n' "$r" | grep -i '^x-site-remote-refused:' | awk '{print $2}')
  ok "off: OPCACHE_REMOTE=off with SITE_REMOTE is REFUSED loudly (got $code, x-site-remote-refused: ${why:-none})" "$([ "$code" = 503 ] && [ "$why" = opcache-off ] && echo 1 || echo 0)"
else
  run_case off "OPCACHE_REMOTE:off" "n('pages') == 4 and n('rfN') == 0 and n('rfCapped') == 0 and d['remote'] == 'off'"
fi
exit $bad
