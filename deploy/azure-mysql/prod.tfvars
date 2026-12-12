# The production server. The numbers are a start, not a promise: size it from the first measured
# load (the per-site database count and the peak connections), then change this file by PR.
environment = "prod"

# Burstable B2s: 2 vCores, 4 GiB. WordPress sends about 60 statements per request in series, so
# one site is latency-bound, not CPU-bound; a few sites share a server well. A General Purpose SKU
# costs about 2.5 times more (README.md, cost table) and is the step up when the CPU credits run
# out (watch the Azure metric "CPU Credits Remaining").
sku_name   = "B_Standard_B2s"
storage_gb = 32 # auto-grow is on; the price is per GiB provisioned

# 14 days: a week of slack past the usual "I noticed on Monday" gap. Backup storage up to the
# provisioned size is included in the price.
backup_retention_days = 14
geo_redundant_backup  = false

# HA off. Burstable cannot run HA. Zone-redundant HA needs a General Purpose SKU and about doubles
# the compute and the storage price (about 5 times this server in total). A zone loss is rare, the
# sites are WordPress behind a page cache, and the server restores from backup. Turn it on by PR
# when a paying customer asks for it: set sku_name = "GP_Standard_D2ds_v4" and ha_mode = "ZoneRedundant".
ha_mode = "Disabled"
