#!/bin/bash
# The package works as a stranger gets it (pagefeather#2003): `npm pack`, then, from an EMPTY folder outside the repository and
# with an empty npm cache, `npx --yes <tarball> ...`. Checks: --help, --version equal to VERSION, `site` (usage, exit 1, not
# silence), `site --help`, `onboard --help`, `onboard azure` refused, an onboard dry run (no network), and that the npx copy of
# the package holds exactly the golden file list after all that ran (nothing was written inside the package folder).
set -u
cd "$(dirname "$0")/../.." || exit 1
root=$PWD
work=$(mktemp -d "${TMPDIR:-/tmp}/npx-smoke.XXXXXX") || exit 1
trap 'rm -rf "$work"' EXIT
fail=0
check() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1 (wanted '$2', got '$3')"; fail=1; fi; }

name=$(npm pack --silent --ignore-scripts --pack-destination "$work" | tail -n 1) || { echo "FAIL npm pack"; exit 1; }
tgz="$work/$name"; spec="file:$tgz"
empty="$work/empty dir"; mkdir "$empty"
export npm_config_cache="$work/npm-cache" npm_config_update_notifier=false npm_config_fund=false npm_config_audit=false
cd "$empty" || exit 1
want=$(cat "$root/VERSION")

out=$(npx --yes "$spec" --version 2>"$work/err"); rc=$?
check "npx file:<tarball> --version exits 0" 0 "$rc"
check "npx file:<tarball> --version prints VERSION" "$want" "$out"
out=$(npx --yes "$spec" --help 2>"$work/err"); rc=$?
check "npx file:<tarball> --help exits 0" 0 "$rc"
case "$out" in *"site"*"onboard"*) echo "PASS --help lists site and onboard";; *) echo "FAIL --help lists site and onboard: $out"; fail=1;; esac
out=$(npx --yes "$spec" site 2>&1 >/dev/null); rc=$?
check "npx file:<tarball> site exits 1 (the usage, never silence with exit 0)" 1 "$rc"
case "$out" in *"usage: site add"*) echo "PASS site prints its usage";; *) echo "FAIL site prints its usage: $out"; fail=1;; esac
out=$(npx --yes "$spec" site --help 2>&1); rc=$?
check "npx file:<tarball> site --help exits 0" 0 "$rc"
case "$out" in *"site add"*) echo "PASS site --help prints the usage";; *) echo "FAIL site --help: $out"; fail=1;; esac
out=$(npx --yes "$spec" onboard --help 2>&1); rc=$?
check "npx file:<tarball> onboard --help exits 0" 0 "$rc"
# #2306: azure runs through the package now, but never picks a server: no host is refused, and a real run stops because the
# package ships no Python file (site_db.py), before any secret is read or any request is made.
out=$(env -u AZ_MYSQL_HOST npx --yes "$spec" onboard azure --name smokedb --dry-run 2>&1); rc=$?
check "npx file:<tarball> onboard azure with no host exits 1" 1 "$rc"
case "$out" in *"no default server"*) echo "PASS onboard azure with no host says there is no default server";; *) echo "FAIL onboard azure with no host says there is no default server: $out"; fail=1;; esac
out=$(env -u AZ_MYSQL_HOST npx --yes "$spec" onboard azure --name smokedb --host smoke.mysql.database.azure.com --placement azure:eastus --dry-run 2>&1); rc=$?
check "npx file:<tarball> onboard azure --host --dry-run exits 0" 0 "$rc"
out=$(env -u AZ_MYSQL_HOST -u HYPERDRIVE_ID npx --yes "$spec" onboard azure --name smokedb --host smoke.mysql.database.azure.com --placement azure:eastus 2>&1); rc=$?
check "npx file:<tarball> a real onboard azure run from the package exits 1" 1 "$rc"
case "$out" in *"needs a clone of the repository"*) echo "PASS a real onboard azure run from the package says it needs a clone";; *) echo "FAIL a real onboard azure run from the package says it needs a clone: $out"; fail=1;; esac
out=$(npx --yes "$spec" onboard 2>&1); rc=$?
check "npx file:<tarball> onboard with no provider is refused (exit 2, #2301)" 2 "$rc"
case "$out" in *"no default"*) echo "PASS onboard with no provider says there is no default";; *) echo "FAIL onboard with no provider says there is no default: $out"; fail=1;; esac
out=$(npx --yes "$spec" onboard planetscale --name smoke-db --dry-run 2>&1); rc=$?
check "npx file:<tarball> onboard planetscale --dry-run works with no network" 0 "$rc"

# Nothing was written inside the package folder: the npx copy holds exactly the golden list (plus what npm itself adds).
pkgdir=$(find "$work/npm-cache/_npx" -type d -path '*/node_modules/pagefeather' | head -n 1)
if [ -z "$pkgdir" ]; then echo "FAIL could not find the npx copy of the package"; fail=1; else
  (cd "$pkgdir" && find . -type f | sed 's|^\./||' | sort) > "$work/found.txt"
  sort "$root/tests/package/golden-files.txt" > "$work/golden.txt"
  if diff "$work/golden.txt" "$work/found.txt" > "$work/diff.txt"; then echo "PASS the npx copy of the package is exactly the golden list after the commands ran"; else echo "FAIL the npx copy differs from the golden list:"; cat "$work/diff.txt"; fail=1; fi
fi
exit "$fail"
