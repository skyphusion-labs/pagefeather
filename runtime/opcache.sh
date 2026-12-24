#!/bin/bash
# Precompile PHP for the Worker. Boots the Worker locally (wrangler dev) with an
# empty OPcache, runs e2e.sh (and tests/woo.py) so real pages, login, admin
# and the store compile their
# scripts, then saves the OPcache file cache to build/opcache.zip.
# The same PHP build runs locally and on Cloudflare, so the files match.
# Run after ./build.sh, then deploy.
set -euo pipefail
cd "$(dirname "$0")"
# Bound the dump and memory reads too. Exit 28 triggers the profile retry.
# shellcheck source=fetch-bound.sh
. ./fetch-bound.sh
# #682: the local dev server and every request here run on the local token and password.
# shellcheck source=local-creds.sh
. ./local-creds.sh
local_creds
# #1556, #2089: the pinned lean engine is a lazy-body engine, so a plain approach-A build profiles the hot set (PROFILE_HOT
# defaults to 1 for lean on variant a only). b-dosql (variant d1) defaults to 0: its seeds and setup 500 with the pass on.
# An explicit PROFILE_HOT (0 or 1) wins. The variant is engine_variant (ENGINE, or PF_PROFILE_VARIANT, which opcache-a.sh
# sets to a for its D1 priming run), the same source build-id.sh reads.
# shellcheck source=engine.sh
. ./engine.sh
PF_ENGINE_NAME=$(sed -n "s/^export const PHP_ENGINE = '\\(.*\\)';$/\\1/p" vendor/engine.mjs 2>/dev/null)
[ "${PF_PROFILE_PASS:-0}" = 1 ] || engine_profile_note "$PF_ENGINE_NAME" "$(engine_variant)"
PROFILE_HOT=${PROFILE_HOT:-$(engine_profile_default "$PF_ENGINE_NAME" "$(engine_variant)")}
# PROFILE_HOT=1 (#582 M2b stage 5, opt-in except for the pinned lean engine on approach A, #1556, #2089, a lazy-body engine only): after the priming below, a SECOND pass runs the
# same pages on the zip it made, with opcache.pagefeather_profile=1. Each body the lazy load reads is recorded, and
# each script's set goes into <bin>.hot beside its .bin, in the runtime's file cache; the second dump ships both.
# opcache.pagefeather_lazy_unit=hot then loads that hot set in one read. (No observer: one would change the system
# id, and the .hot files would sit beside files the shipped engine never loads.) PF_PROFILE_PASS=1 is that pass.
if [ "${PF_PROFILE_PASS:-0}" = 1 ]; then
  python3 -I -c "import sys, zipfile; n = sum(1 for x in zipfile.ZipFile('build/opcache.zip').namelist() if x.endswith('.bin')); sys.exit(0 if n else 1)" || { echo "the profile pass needs a primed build/opcache.zip"; exit 1; }
else
  python3 -c "import zipfile; zipfile.ZipFile('build/opcache.zip', 'w').close()"
fi
# #394 L1: priming runs unsplit; a split from an earlier run would point at other files.
rm -f build/opcache-boot.zip
echo 'export default null;' > build/opcache-boot-index.js
echo 'export default null;' > build/opcache-remote-index.js  # #563: priming runs with no remote packs
echo 'export default null;' > build/site-remote-index.js  # #569: and with the site in the bundle
rm -rf build/public/_pf
# A fresh, empty local state for every run (#313). With the default .wrangler/state, WooCommerce
# was primed whenever an EARLIER run on this machine had left it active, so the same tree made a
# 2131-file cache on one laptop and a 620-file one on a fresh clone, and the fresh-clone build
# exceeded memory on every request of a store. WOO_ACTIVE decides it now, nothing else.
STATE=$(mktemp -d "${TMPDIR:-/tmp}/opcache-state.XXXXXX")
export PERSIST_TO=$STATE
trap 'rm -rf "$STATE"' EXIT
# No recycle for memory while priming (index.js, PHP_RECYCLE): one runtime must
# compile everything, or the dump holds only what compiled after a recycle.
# --local (#371): priming compiles PHP and needs no remote binding. Without it the env's AI binding
# starts a remote proxy session, which needs a login (none on a runner) and would run on the deploy token.
# PRIME_OPCACHE_MB (#582 S4 M2a, opt-in): the OPcache shared memory of THIS priming run only, in MiB.
# At the runtime default (48, index.js) WordPress and WooCommerce overflow shared memory, and a script
# that does not fit takes the file-cache fallback, which a lazy-body engine stores unsplit. 128 held
# all 2,076 scripts of the admin e2e (69.8 MB used). Unset keeps today's priming, so the eager zips
# that ship now are unchanged; it becomes the default with the lazy-body default (S5).
# #610: a lazy-body engine primes at the size that holds every script (engine.sh engine_prime_mib); an explicit
# PRIME_OPCACHE_MB (even an empty one is "unset") wins, and the other engines keep the runtime size.
# A PHP_INI in DEV_VARS is the caller's own ini: it keeps the runtime size, as before.
case " ${DEV_VARS:-} " in *" PHP_INI:"*) ;; *) PRIME_OPCACHE_MB=${PRIME_OPCACHE_MB:-$(engine_prime_mib "$PF_ENGINE_NAME")} ;; esac
PRIME_OPCACHE_MB=${PRIME_OPCACHE_MB:-}
prime_vars=""
if [ -n "${PRIME_OPCACHE_MB:-}" ] || [ "${PF_PROFILE_PASS:-0}" = 1 ]; then
  case "${PRIME_OPCACHE_MB:-}" in *[!0-9]*) echo "PRIME_OPCACHE_MB must be a whole number of MiB, not $PRIME_OPCACHE_MB"; exit 1;; esac
  case " ${DEV_VARS:-} " in *" PHP_INI:"*) echo "PRIME_OPCACHE_MB or PROFILE_HOT and a PHP_INI in DEV_VARS: set one"; exit 1;; esac
  prime_vars=$(PRIME_OPCACHE_MB=${PRIME_OPCACHE_MB:-} PF_PROFILE_PASS=${PF_PROFILE_PASS:-0} python3 -I -c 'import json, os
ini = {}
if os.environ["PRIME_OPCACHE_MB"]: ini["opcache.memory_consumption"] = os.environ["PRIME_OPCACHE_MB"]
if os.environ["PF_PROFILE_PASS"] == "1": ini["opcache.pagefeather_profile"] = "1"
print("PHP_INI:" + json.dumps(ini, separators=(",", ":")))')
fi
had_port=0
if [ -n "${PORT:-}" ]; then
  had_port=1
fi
run_out=$(mktemp "${TMPDIR:-/tmp}/pf-run-port.XXXXXX")
DEV_LOCAL=1 DEV_VARS="PHP_RECYCLE:off${prime_vars:+ $prime_vars}${DEV_VARS:+ $DEV_VARS}" ./run.sh _ping > "$run_out" || { cat "$run_out" >&2; rm -f "$run_out"; exit 1; }
# #839: one line in this build's log, the port run.sh chose. An explicit PORT
# was honored and is not announced again. e2e.sh, woo.py and the plugin step
# then export that same port.
if [ "$had_port" = 0 ]; then
  grep -E '^port [0-9]+$' "$run_out" || true
fi
rm -f "$run_out"
# shellcheck source=port.sh
. ./port.sh
take_port || { echo "could not pick a free port"; exit 1; }
# Stop the server this run started, however the script ends (run.sh records it).
# Before this, a failed step exited under set -e before the kill, and the server
# stayed on the port for the next run.
trap './run.sh --stop; rm -rf "$STATE"' EXIT
P=$PORT
SERVER=$(cut -d' ' -f1 ".dev-$P.pid")
# #677: server_alive and the kept /_install answer (opcache-activate.sh).
PORT=$P
# shellcheck source=opcache-activate.sh
. ./opcache-activate.sh
# The isolate before any page (the dump answers 409 with its id): the dump at the
# end must come from the same one. A reload by wrangler dev makes a new isolate.
hdr() { grep -i "^$1:" "$2" | tr -d '\r' | awk '{print $2}'; }
bcurl -H "x-spike-token: ${SPIKE_TOKEN:-local-spike-token}" -s -D build/opcache.headers.start -o /dev/null localhost:$P/_opcache-dump
ISO0=$(hdr x-isolate build/opcache.headers.start)
[ -n "$ISO0" ] || { echo "/_opcache-dump gave no x-isolate before the pages: no OPcache files saved"; exit 1; }
# "already" when installed. #677: install_dev keeps the answer and runs server_alive before activation.
install_dev || exit 1
# WOO_ACTIVE=1: activate WooCommerce and prime the store paths.
if [ "${WOO_ACTIVE:-0}" = 1 ]; then
  woo_activate || exit 1
fi
./e2e.sh > build/opcache-e2e.log 2>&1 || { echo "e2e failed; no OPcache files saved. Last lines of build/opcache-e2e.log:"; tail -15 build/opcache-e2e.log; exit 1; }
# WooCommerce pages too, when it is active (tests/woo.py buys a product).
if curl -q -H "x-spike-token: ${SPIKE_TOKEN:-local-spike-token}" -sf "localhost:${P}/?rest_route=/wc/store/v1/cart" > /dev/null; then
  B=http://localhost:${P} ADMIN_PASSWORD=local-spike-password python3 tests/woo.py > /dev/null || { echo "woo.py failed; no OPcache files saved"; exit 1; }
elif [ "${WOO_ACTIVE:-0}" = 1 ]; then
  echo "WOO_ACTIVE=1 but the WooCommerce Store API did not answer: the store pages were not primed. No OPcache files saved (#313)"; exit 1
fi
# Plugins from the suite in this build (PLUGINS, see build.sh): activate and
# exercise each one so its scripts compile too.
if [ -n "${PLUGINS:-}" ]; then
  B=http://localhost:${P} ADMIN_PASSWORD=local-spike-password python3 ../tests/plugins/plugins.py $PLUGINS > build/opcache-plugins.jsonl || { echo "plugins.py failed; no OPcache files saved"; exit 1; }
fi
# #582 E3: in the profile pass the hot set is profiled on more than e2e.sh and woo.py: the admin screens of a store and the
# front, cold-boot pages included (profile-pages.sh). Its own step here, so the hot set rebuilds the same way every time.
if [ "${PF_PROFILE_PASS:-0}" = 1 ]; then
  ./profile-pages.sh "$P" > build/profile-pages.out 2>&1 || { echo "profile-pages.sh failed; no OPcache files saved. Last lines:"; tail -8 build/profile-pages.out
    # #4132: exit 28 tells the caller below that the dev server hung, so the pass may run once more.
    if grep -q 'STOP: no answer from ' build/profile-pages.out; then exit 28; fi
    exit 1; }
  tail -1 build/profile-pages.out
fi
# The dump must come from the server that ran the pages above.
now=$(lsof -t -nP -iTCP:"$P" -sTCP:LISTEN 2>/dev/null | sort -u | head -1)
[ "$now" = "$SERVER" ] || { echo "the server on port $P changed during the run (pid $SERVER, now ${now:-none}): no OPcache files saved"; exit 1; }
code=$(bcurl -H "x-spike-token: ${SPIKE_TOKEN:-local-spike-token}" -s -D build/opcache.headers -o build/opcache.zip.new -w '%{http_code}' localhost:$P/_opcache-dump)
iso=$(hdr x-isolate build/opcache.headers); drops=$(hdr x-runtime-drops build/opcache.headers)
[ "$iso" = "$ISO0" ] || { echo "/_opcache-dump came from another isolate ($ISO0 at the start, now ${iso:-none}): wrangler dev reloaded the worker during the run (a file it watches changed). No OPcache files saved."; exit 1; }
if [ "$code" = 409 ]; then
  echo "/_opcache-dump: 409 not booted ($drops runtime drops). The runtime was dropped after the pages ran: recycled (memory or a crash, see x-runtime-recycled) or a failed request. No OPcache files saved. Last lines of dev.log:"
  grep -v '^\s*$' dev.log | tail -5 | cut -c1-200
  exit 1
fi
[ "$code" = 200 ] || { echo "/_opcache-dump answered $code: no OPcache files saved"; exit 1; }
# A runtime dropped during the run took the files it compiled: the dump would
# hold only what compiled after the drop.
[ "$drops" = 0 ] || { echo "/_opcache-dump: $drops runtime drops during priming (a recycle, a crash or a failed request): the OPcache would hold only what compiled after the last one. No OPcache files saved."; exit 1; }
files=$(python3 -c "import zipfile, sys; print(len(zipfile.ZipFile(sys.argv[1]).namelist()))" build/opcache.zip.new)
[ "$files" -gt 0 ] || { echo "/_opcache-dump gave an empty zip: no OPcache files saved"; exit 1; }
# The fit gate (#610): a primed zip is only as split as the shared memory that held it. A script that did not fit in
# shared memory takes the file-cache fallback, and a lazy-body engine stores that one WHOLE. So after the dump, read the
# SAME isolate's shared memory, and refuse a zip made while it was full (opcache-shm.py --require-fit exits 3).
# Only a lazy-body engine is gated: an eager zip loses nothing to an overflow. Before this, the default priming at 48 shipped 807 of 2,007 scripts whole and said nothing.
if [ -n "$(engine_prime_mib "$PF_ENGINE_NAME")" ]; then
bcurl -H "x-spike-token: ${SPIKE_TOKEN:-local-spike-token}" -sf -o build/opcache-fit.json "localhost:$P/_mem" || { rc=$?; [ "$rc" != 28 ] || exit 28; echo "/_mem failed after the dump: the shared-memory fit could not be read. No OPcache files saved."; exit 1; }
python3 -I tests/opcache-shm.py build/opcache-fit.json build/opcache.zip.new --require-fit > build/opcache-fit.row || { echo "$(cat build/opcache-fit.row 2>/dev/null) No OPcache files saved (#610)."; exit 1; }
python3 -I -c 'import json,sys; r=json.load(open(sys.argv[1])); print("opcache fit: mc=%s cached=%s used=%s MiB free=%s MiB fallbacks=%s" % (r["mc"], r["cached"], r["shm_used_mib"], r["shm_free_mib"], r["fallbacks"]))' build/opcache-fit.row
fi
# Never ship the compiled eval file of php.run (#294). It changes on every php.run, and with
# validate_timestamps=0 a shipped copy made EVERY php.run on a deployed site run the priming
# run's last script (the install answered nothing). index.js blacklists it; this refuses a
# dump that still holds it, so a regression fails the build instead of the deploy.
if python3 -c "import zipfile, sys; sys.exit(0 if any(n.endswith('internal/eval.php.bin') for n in zipfile.ZipFile(sys.argv[1]).namelist()) else 1)" build/opcache.zip.new; then
  echo "/_opcache-dump holds internal/eval.php.bin (the php.run eval file): no OPcache files saved (#294)"; exit 1
fi
# The floor (#313): a WooCommerce build must hold the WooCommerce scripts, or the store compiles
# them inside the 128 MiB isolate on every request.
python3 opcache-check.py build/opcache.zip.new "${WOO_ACTIVE:-0}" || { echo "No OPcache files saved"; exit 1; }
mv build/opcache.zip.new build/opcache.zip
echo "opcache.zip $(wc -c < build/opcache.zip) bytes, $files files, isolate $iso, 0 runtime drops, $(grep -i '^x-files' build/opcache.headers | tr -d '\r')"
if [ "${PF_PROFILE_PASS:-0}" = 1 ]; then
  hot=$(python3 -I -c "import sys, zipfile; print(sum(1 for x in zipfile.ZipFile(sys.argv[1]).namelist() if x.endswith('.bin.hot')))" build/opcache.zip)
  [ "$hot" -gt 0 ] || { echo "the profile pass wrote no .hot file: not a lazy-body engine, or nothing loaded lazily"; exit 1; }
  echo "profile pass: $hot hot profiles in opcache.zip"
elif [ "${PROFILE_HOT:-0}" = 1 ]; then
  ./run.sh --stop > /dev/null 2>&1 || true
  rm -rf "$STATE"
  trap - EXIT
  # #4132: only this pass runs again after a hang. Until it succeeds, build/opcache.zip stays the primed zip it reads.
  rc=0
  PF_PROFILE_PASS=1 hang_retry "opcache.sh profile pass" ./opcache.sh || rc=$?
  exit "$rc"
fi
