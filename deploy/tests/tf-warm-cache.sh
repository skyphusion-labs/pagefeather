#!/bin/bash
# Warm a local Terraform provider mirror for the CI part that runs terraform init against the registry (#2071).
#   TF_CLI_CONFIG_FILE=<rc to write> deploy/tests/tf-warm-cache.sh <mirror dir>
# A plain plugin cache (TF_PLUGIN_CACHE_DIR) saves the provider DOWNLOAD only: `terraform init` still asks the registry
# which package to use, and that query is what timed out (#2071). A filesystem mirror removes the registry from the path.
# The rc must not live under ~/.terraform.d (terraform loads every *.tfrc there by itself; measured). The cache layout (HOST/NAMESPACE/TYPE/VERSION/PLATFORM) is also a valid filesystem mirror, so one directory is both.
#
# For each root below the script copies the .tf files and the tracked lock to a temp dir (the checkout gets no .terraform/
# it did not have; tf-clean-test.sh asserts that) and runs `terraform init -backend=false -lockfile=readonly` there:
#   1. through the mirror, when the directory already holds providers (a cache hit): no network at all;
#   2. else through the registry with the plugin cache on, 4 tries (5 s, 10 s, 15 s apart), which stores what it fetches.
# Then it writes the CLI config $TF_CLI_CONFIG_FILE that names the cached providers as a filesystem mirror, so every later
# `terraform init` in the job (the tests' own) reads them from disk. The lock keeps its h1 hashes and -lockfile=readonly
# stays: a mirrored provider is verified against the tracked lock exactly as a downloaded one is.
# ci.yml keys its actions/cache on the locks of THESE roots; tests/ci/hashicorp-retry-test.sh checks the two lists agree.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
# shellcheck source=../lib/retry.sh
. "$ROOT/deploy/lib/retry.sh"
ROOTS="deploy/terraform deploy/azure-mysql deploy/conformance-azure deploy/wfp/terraform/shared deploy/wfp/terraform/site tests/fixtures/terraform"
MIRROR=${1:-}
RC=${TF_CLI_CONFIG_FILE:-}
[ -n "$MIRROR" ] && [ -n "$RC" ] || { echo "usage: TF_CLI_CONFIG_FILE=<rc file to write> $0 <mirror dir>" >&2; exit 2; }
case "$RC" in */.terraform.d/*) echo "tf-warm-cache: $RC is under .terraform.d, where terraform loads every *.tfrc by itself; the registry path below would use the mirror too" >&2; exit 2 ;; esac
command -v terraform >/dev/null 2>&1 || { echo "tf-warm-cache: no terraform on PATH" >&2; exit 2; }
mkdir -p "$MIRROR" "$(dirname "$RC")" || exit 2
unset TF_CLI_CONFIG_FILE TF_PLUGIN_CACHE_DIR
T=$(mktemp -d "${TMPDIR:-/tmp}/tf-warm.XXXXXX") || exit 2
trap 'rm -rf "$T"' EXIT

# write_rc: name every provider in the mirror dir as a filesystem mirror; the rest stay direct. No providers, no file.
write_rc() {
  local incl="" p
  for p in $(cd "$MIRROR" && find registry.terraform.io -mindepth 2 -maxdepth 2 -type d 2>/dev/null | sort); do
    incl="$incl\"$p\", "
  done
  if [ -z "$incl" ]; then rm -f "$RC"; return 0; fi
  incl="[${incl%, }]"
  printf 'provider_installation {\n  filesystem_mirror {\n    path    = "%s"\n    include = %s\n  }\n  direct {\n    exclude = %s\n  }\n}\n' "$MIRROR" "$incl" "$incl" > "$RC"
}

fails=0
# #3140: each registry try runs under a per-try time limit (retry_limit_words); CI with no timeout command is refused.
TF_LIM=$(retry_limit_words "${TF_INIT_TIMEOUT_S:-180}") || { rc=$?; echo "FAIL no per-try time limit for the provider download (see the line above)"; exit "$rc"; }
write_rc
for r in $ROOTS; do
  mkdir -p "$T/$r" && cp "$ROOT/$r"/*.tf "$ROOT/$r/.terraform.lock.hcl" "$T/$r/" || { echo "FAIL $r: cannot copy the root"; fails=$((fails + 1)); continue; }
  # shellcheck disable=SC2086 # $TF_LIM is two words on purpose
  if [ -f "$RC" ] && TF_CLI_CONFIG_FILE="$RC" $TF_LIM terraform -chdir="$T/$r" init -backend=false -input=false -no-color -lockfile=readonly > "$T/out" 2>&1; then
    echo "warm $r: from the mirror (no registry call)"
    continue
  fi
  rm -rf "$T/$r/.terraform"
  # shellcheck disable=SC2086 # $TF_LIM is two words on purpose
  if TF_PLUGIN_CACHE_DIR="$MIRROR" retry_bounded "${WARM_TRIES:-4}" "${WARM_DELAY_S:-5}" $TF_LIM terraform -chdir="$T/$r" init -backend=false -input=false -no-color -lockfile=readonly > "$T/out" 2>&1; then
    echo "warm $r: fetched from the registry into the mirror"
    write_rc
  else
    echo "FAIL $r: terraform init did not succeed in ${WARM_TRIES:-4} tries"; tail -8 "$T/out" | sed 's/^/   /'
    fails=$((fails + 1))
  fi
done
echo "mirror $MIRROR: $(du -sk "$MIRROR" | awk '{print $1}') KiB, providers: $(grep -o 'registry.terraform.io/[a-z0-9_/-]*' "$RC" 2>/dev/null | sort -u | wc -l | tr -d ' '); rc $RC"
echo "$fails failing root(s)"
[ "$fails" = 0 ]
