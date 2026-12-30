#!/bin/bash
# Sourced by load-sample-store.sh: the build gate (#1824). The sample store is a WooCommerce store, so the site must
# run a build whose OPcache is primed with WooCommerce: this gate reads the -wooprimed suffix of the live build id (runtime/build-id.sh,
# WOO_ACTIVE=1 at build time). On a build without it, every request compiles WooCommerce from source (about 1,050
# scripts, OPcache full) and the platform gives the next request a new isolate, so nearly every page boots a new PHP
# runtime. Measured on #1824 (throwaway pf1824, kind a, main e1595009, admin-speed N=36): boots per 36 went from 10, 5
# and 9 (primed) to 33, 36 and 36 (not primed) on the same site and database. The #1822 kind a rows were taken on such a
# site: `site add` without WOO_ACTIVE=1, then this loader turned WooCommerce on. deploy/wfp `site update` already refuses
# that build on a live store (#313, #377, lib.sh update_inputs_check); this gate closes the loader's path into it.
#
# Read only: one operator GET. Run it before the import, so a refusal leaves the database as it was.

# sample_store_build_id <kind> <origin> <token file>: prints the build id the site runs, or nothing when it cannot be read.
#   kind a (approach A, also deploy.sh VARIANT=a): GET /_cron-build, field "worker" (the Worker's own build).
#   b-dosql: GET /_build, field "build" (the object's build).
sample_store_build_id() {
  local path field
  case "$1" in
    a) path=/_cron-build; field=worker ;;
    *) path=/_build; field=build ;;
  esac
  curl -q -s -m 60 -K <(printf 'header = "x-spike-token: %s"\n' "$(cat "$3")") "$2$path" 2>/dev/null \
    | python3 -I -c 'import json, sys
try:
    v = json.load(sys.stdin).get(sys.argv[1])
except Exception:
    v = None
if isinstance(v, str) and v: print(v)' "$field"
}

# sample_store_build_check <site> <build id>: 0 when the build is primed with WooCommerce, else 2 with the reason and the fix.
sample_store_build_check() {
  local s=$1 id=$2
  if [ -z "$id" ]; then
    echo "sample store: cannot read the build id of $s, so it cannot tell whether the build is primed with WooCommerce; nothing loaded" >&2
    return 2
  fi
  case "$id" in
    *-wooprimed) return 0 ;;
  esac
  echo "sample store: $s runs build $id, which is not primed with WooCommerce (no -wooprimed). With the store loaded, nearly every request would compile WooCommerce and boot a new PHP runtime (#1824, #313). Rebuild it first (deploy/wfp: WOO_ACTIVE=1 ./deploy/wfp/site update $s; deploy.sh: WOO_ACTIVE=1); nothing loaded" >&2
  return 2
}

# sample_store_build_gate <site> <kind> <origin> <token file>
sample_store_build_gate() {
  local id
  id=$(sample_store_build_id "$2" "$3" "$4")
  sample_store_build_check "$1" "$id" || return 2
  echo "sample store: $1 runs build $id (primed with WooCommerce)"
}
