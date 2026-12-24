#!/bin/bash
# #3748. Offline standalone staging only. No upload, state change or credentials in TOML.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd -P)
APP="$ROOT/runtime"
. "$ROOT/deploy/lib/site-name.sh"
. "$ROOT/deploy/a-settings.sh"
. "$ROOT/deploy/observability.sh"
. "$ROOT/deploy/render-conf.sh"
. "$ROOT/deploy/lib/remote-packs.sh"
A_CRON=0
site_name_check
[[ "$SITE_ORIGIN" =~ ^https://[a-z0-9.-]+$ ]] && [[ "$OC_KV_ID" =~ ^[a-f0-9]{32}$ ]] || exit 2
[[ "$PLACEMENT" =~ ^azure:[a-z0-9-]{2,40}$ ]] || exit 2
HYPERDRIVE_PROVIDER=azure
provider_apply a >&2
a_remote_pack_defaults
a_settings_check a
AI=0 BUCKET=''
export PURGE_BUDGET_BIND=0
COMPAT=$(sed -n 's/^compatibility_date = "\(.*\)"/\1/p' "$APP/wrangler.toml" | head -1)
[ -n "$COMPAT" ] || exit 2
out() { [ "$1" = oc_kv_id ] || return 2; echo "$OC_KV_ID"; }
render_conf
