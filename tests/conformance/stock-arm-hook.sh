#!/bin/bash
# vps-run.sh runs this as PF_STOCK_HOOK in plugins/woocommerce: "before" once wp-env is up, "after" before it stops (#5068).
# "before" installs the persistent object cache when the arm asks for it. Both record what the web server says, two
# requests, into $PF_ARM_OUT/arm-<when>.json; stock-arm.py verify judges the two files.
set -euo pipefail
when=${1:?before or after}
out=${PF_ARM_OUT:?}
# redis 7.4-alpine, by digest.
image=redis@sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe
if [ "$when" = before ] && [ "${PF_OBJECT_CACHE:-none}" = persistent ]; then
  web=$(docker ps -q --filter publish=8086)
  [ "$(printf '%s\n' "$web" | grep -c .)" = 1 ] || { echo "stock-arm-hook: STOP: not exactly one container on port 8086" >&2; exit 3; }
  net=$(docker inspect -f '{{range $name, $v := .NetworkSettings.Networks}}{{println $name}}{{end}}' "$web" | head -n 1)
  docker run -d --name pf-redis --network "$net" --network-alias pf-redis "$image"
  pnpm wp-env:e2e run cli cp wp-content/plugins/redis-cache/includes/object-cache.php wp-content/object-cache.php
  pnpm wp-env:e2e run cli wp cache flush
fi
first=$(curl -q -fsS --max-time 120 http://localhost:8086/pf-arm.php)
second=$(curl -q -fsS --max-time 120 http://localhost:8086/pf-arm.php)
printf '{"first": %s, "second": %s}\n' "$first" "$second" > "$out/arm-$when.json"
echo "@event stock-arm $when $(cat "$out/arm-$when.json")"
