# The test server: the one the conformance runs and the confirming pair use (sprint az1212, child G).
# It is a LIVE server: the ggc.sh site and the conformance runs use it. Do not destroy it or reuse its
# state key for another server (README.md, "A second, separate server").
environment = "test"

# Burstable B1ms: 1 vCore, 2 GiB. It is what the cf1209 server ran (#2084), so a result on it is
# comparable. The cheapest SKU that runs WordPress at test load.
sku_name   = "B_Standard_B1ms"
storage_gb = 20 # the smallest size Azure allows

# 7 days, the Azure default. Backup storage up to the size of the provisioned storage is included in
# the price, so 7 days costs the same as 1 at this size; a bad migration on a test server can then
# still be rolled back. (cf1209 used 1 day; the minimum Azure allows is 1.)
backup_retention_days = 7
geo_redundant_backup  = false
ha_mode               = "Disabled"

# Conrad 2026-12-15, CR #2612: the top of B1ms's allowed range (10 to 341; dynamic, no restart). Site users get
# MAX_USER_CONNECTIONS 70 (#2597), so 171 held only 2 sites at once; 341 holds 4 (4 x 70 + 10 = 290).
max_connections = 341
