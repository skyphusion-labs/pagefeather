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
database=$(python3 - "$directory/site.json" <<'PY'
import json,re,sys
config=json.load(open(sys.argv[1]))
assert config['backend']=='mysql' and re.fullmatch(r'[a-z][a-z0-9]{2,31}',config['database'])
print(config['database'])
PY
)
database_user=$(python3 - "$directory/site.json" <<'PY'
import json,re,sys
config=json.load(open(sys.argv[1]))
user=config.get('database_user',config['database'][:28]+'site')
assert user != config['database'] and re.fullmatch(r'[a-z][a-z0-9]{2,31}',user)
print(user)
PY
)
rule="pf-azion-bootstrap-$(openssl rand -hex 5)"
ip=$(curl -q -4 -fSs --max-time 15 https://api.ipify.org)
python3 - "$ip" <<'PY'
import ipaddress,sys
assert ipaddress.IPv4Address(sys.argv[1]).is_global
PY
cleanup() {
  rc=$?
  trap - EXIT
  if ! az mysql flexible-server firewall-rule delete --resource-group "$group" --name "$server" \
      --rule-name "$rule" --yes --only-show-errors -o none; then
    scope=$(az mysql flexible-server show --resource-group "$group" --name "$server" --query id -o tsv)
    lock="https://management.azure.com${scope}/providers/Microsoft.Authorization/locks/pf-mysql-no-delete?api-version=2016-09-01"
    lock_record=$(az rest --method get --url "$lock" --query properties -o json)
    if ! python3 -c 'import json,sys; assert json.load(sys.stdin)["level"]=="CanNotDelete"' <<< "$lock_record"; then
      echo "Could not verify the staging deletion lock. The temporary rule is $rule." >&2
      exit 1
    fi
    az rest --method delete --url "$lock" --only-show-errors -o none
    removed=0
    az mysql flexible-server firewall-rule delete --resource-group "$group" --name "$server" \
      --rule-name "$rule" --yes --only-show-errors -o none || removed=$?
    az rest --method put --url "$lock" --body "{\"properties\":$lock_record}" --only-show-errors -o none
    if [ "$removed" != 0 ]; then echo "The temporary rule still needs removal: $rule" >&2; exit 1; fi
  fi
  live=$(az mysql flexible-server firewall-rule list --resource-group "$group" --name "$server" \
    --query "length([?name=='$rule'])" -o tsv)
  if [ "$live" != 0 ]; then echo "The temporary Azure firewall rule remains" >&2; exit 1; fi
  echo "Temporary Azure firewall rule removed and verified."
  exit "$rc"
}
az mysql flexible-server firewall-rule create --resource-group "$group" --name "$server" \
  --rule-name "$rule" --start-ip-address "$ip" --end-ip-address "$ip" --only-show-errors -o none
trap cleanup EXIT
for attempt in 1 2 3 4; do
  if nc -G 5 -z "$AZ_MYSQL_HOST" 3306; then break; fi
  sleep 5
done
nc -G 5 -z "$AZ_MYSQL_HOST" 3306
if [ ! -f "$directory/database.json" ]; then
  python3 -I "$repo/deploy/azure-mysql/site_db.py" create --database "$database" --user "$database_user" \
    --max-connections 30 --out "$directory/database.json"
fi
unset AZ_MYSQL_ADMIN_PASSWORD
python3 "$here/staging-seed.py" "$directory" "$archives/mysql.zip" \
  --woocommerce "$archives/woo-fast.zip" --mysql "$directory/database.json"
