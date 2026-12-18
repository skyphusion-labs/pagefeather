#!/usr/bin/env bash
# Use this entry point to bind the write test to a verified test account.
{ set +x; } 2>/dev/null
set -euo pipefail
umask 077

if [ "$#" -ne 3 ] || [[ ! $1 =~ ^(kv|redis)$ ]] || [[ ! $3 =~ ^[a-z0-9][a-z0-9-]{0,62}$ ]]; then
  echo "Usage: bash bench.sh {kv|redis} MEASURED_CHECKOUT TEST_SITE" >&2
  exit 2
fi

arm=$1
checkout=$(cd "$2" && pwd)
site=$3
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

expected_sha=${BENCH_SHA:-6e0a6ff14fe4cc206f917d28bd2854cb961217a5}
if [[ ! $expected_sha =~ ^[0-9a-f]{40}$ ]] || [ "$(git -C "$checkout" rev-parse HEAD)" != "$expected_sha" ]; then
  echo "The checkout does not match the measurement SHA. See the experiment README." >&2
  exit 2
fi

site_output() {
  TF_WORKSPACE="$site" terraform -chdir="$checkout/deploy/terraform" output -raw "$1"
}

# shellcheck source=SCRIPTDIR/../../tests/prod-guard.sh
. "$here/../../tests/prod-guard.sh"
account=$(site_output account_id)
pg_check_account "$account"
if [ "$(site_output name)" != "$site" ] || [ "$(site_output variant)" != a ]; then
  echo "Expected an approach A Terraform workspace named $site." >&2
  exit 2
fi

# Resolve the hostname from the checked account. The CLI never accepts a site URL.
# shellcheck source=SCRIPTDIR/../../deploy/lib/cf-api.sh
. "$here/../../deploy/lib/cf-api.sh"
subdomain=$(cf_curl -sS -f "https://api.cloudflare.com/client/v4/accounts/$account/workers/subdomain" |
  python3 -I -c '
import json
import sys

response = json.load(sys.stdin)
if response.get("success") is not True:
    sys.exit("Could not read the account workers.dev subdomain.")
print((response.get("result") or {}).get("subdomain") or "")
')
if [[ ! $subdomain =~ ^[a-z0-9][a-z0-9-]{0,62}$ ]]; then
  echo "The checked account has no valid workers.dev subdomain." >&2
  exit 2
fi

B="https://$site.$subdomain.workers.dev"
BENCH_CHECKOUT=$checkout
ADMIN_PASSWORD=$(site_output admin_password)
SPIKE_TOKEN=$(site_output spike_token)
: "${ADMIN_PASSWORD:?Missing test site admin password}" "${SPIKE_TOKEN:?Missing test site spike token}"
export B BENCH_CHECKOUT ADMIN_PASSWORD SPIKE_TOKEN
unset CLOUDFLARE_API_TOKEN CF_CURL_TOKEN
exec python3 -I "$here/bench.py" "$arm"
