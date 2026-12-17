#!/usr/bin/env bash
set -euo pipefail
umask 077
if [ "$#" -ne 4 ]; then
  echo "Usage: $0 <private-staging-directory> <resource-group> <server> <archive-directory>" >&2
  exit 2
fi
directory=$(cd "$1" && pwd -P)
group=$2
server=$3
archives=$(cd "$4" && pwd -P)
here=$(cd "$(dirname "$0")" && pwd -P)
repo=$(cd "$here/../.." && pwd -P)
if [[ ! $server =~ ^pf-azion-[a-z0-9-]+$ ]] || [ "$group" != "rg-$server" ]; then
  echo "Use the dedicated staging resource group and MySQL server" >&2
  exit 2
fi
: "${AZ_MYSQL_ADMIN_USER:?Set the Azure staging admin login}"
: "${AZ_MYSQL_ADMIN_PASSWORD:?Set the Azure staging admin password}"
export AZ_MYSQL_HOST="$server.mysql.database.azure.com"
database=$(python3 -I - "$directory/site.json" <<'PY'
import json,re,sys
config=json.load(open(sys.argv[1]))
assert config['backend']=='mysql' and re.fullmatch(r'[a-z][a-z0-9]{2,31}',config['database'])
print(config['database'])
PY
)
database_user=$(python3 -I - "$directory/site.json" <<'PY'
import json,re,sys
config=json.load(open(sys.argv[1]))
user=config.get('database_user',config['database'][:28]+'site')
assert user != config['database'] and re.fullmatch(r'[a-z][a-z0-9]{2,31}',user)
print(user)
PY
)
rule="pf-azion-bootstrap-$(openssl rand -hex 5)"
ip=$(curl -q -4 -fSs --max-time 15 https://api.ipify.org)
python3 -I - "$ip" <<'PY'
import ipaddress,sys
assert ipaddress.IPv4Address(sys.argv[1]).is_global
PY
rule_count() {
  az mysql flexible-server firewall-rule list --resource-group "$group" --name "$server" \
    --query "length([?name=='$rule'])" -o tsv
}
remove_rule() {
  az mysql flexible-server firewall-rule delete --resource-group "$group" --name "$server" \
    --rule-name "$rule" --yes --only-show-errors -o none
}
lock_is_set() {
  python3 -I -c 'import json,sys; sys.exit(json.load(sys.stdin).get("level") != "CanNotDelete")'
}
restore_lock() {
  local attempt
  for attempt in 1 2 3 4; do
    az rest --method put --url "$lock" --body "{\"properties\":$lock_record}" --only-show-errors -o none || true
    if az rest --method get --url "$lock" --query properties -o json | lock_is_set; then
      return 0
    fi
    if [ "$attempt" -lt 4 ]; then sleep "$((attempt * 2))"; fi
  done
  echo "Could not restore and verify pf-mysql-no-delete on $group/$server. Restore the CanNotDelete lock now." >&2
  return 1
}
cleanup() {
  local rc=$? scope lock lock_record live
  trap - EXIT
  trap '' INT TERM
  if ! live=$(rule_count); then
    echo "Could not determine whether the temporary Azure firewall rule remains: $rule" >&2
    exit 1
  fi
  if [ "$live" = 0 ]; then exit "$rc"; fi
  if ! remove_rule; then
    if ! scope=$(az mysql flexible-server show --resource-group "$group" --name "$server" --query id -o tsv) ||
        [[ ! "$scope" =~ ^/subscriptions/[^/]+/resourceGroups/"$group"/providers/Microsoft.DBforMySQL/flexibleServers/"$server"$ ]]; then
      echo "Could not verify the Azure server scope. The temporary rule is $rule." >&2
      exit 1
    fi
    lock="https://management.azure.com${scope}/providers/Microsoft.Authorization/locks/pf-mysql-no-delete?api-version=2016-09-01"
    if ! lock_record=$(az rest --method get --url "$lock" --query properties -o json) ||
        ! lock_is_set <<< "$lock_record"; then
      echo "Could not verify pf-mysql-no-delete before removing $rule." >&2
      exit 1
    fi
    if az rest --method delete --url "$lock" --only-show-errors -o none; then
      remove_rule || true
    fi
    # A failed or interrupted delete response can still mean the lock was removed.
    restore_lock || exit 1
  fi
  if ! live=$(rule_count) || [ "$live" != 0 ]; then
    echo "Could not verify removal of the temporary Azure firewall rule: $rule" >&2
    exit 1
  fi
  echo "Temporary Azure firewall rule removed and verified."
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
az mysql flexible-server firewall-rule create --resource-group "$group" --name "$server" \
  --rule-name "$rule" --start-ip-address "$ip" --end-ip-address "$ip" --only-show-errors -o none
python3 -I - "$AZ_MYSQL_HOST" <<'PYTHON'
import socket, sys, time

for attempt in range(4):
    try:
        with socket.create_connection((sys.argv[1], 3306), timeout=5):
            break
    except OSError:
        if attempt == 3:
            raise
        time.sleep(5)
PYTHON
if [ ! -f "$directory/database.json" ]; then
  python3 -I "$repo/deploy/azure-mysql/site_db.py" create --database "$database" --user "$database_user" \
    --max-connections 30 --out "$directory/database.json"
fi
unset AZ_MYSQL_ADMIN_PASSWORD
python3 -I "$here/staging-seed.py" "$directory" "$archives/mysql.zip" \
  --woocommerce "$archives/woo-fast.zip" --mysql "$directory/database.json"
