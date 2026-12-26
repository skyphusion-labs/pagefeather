# #3748. Use only state key azure-mysql/pfs4direct1223.tfstate.
# #4317: eastus refused this server type on 22 December 2026 (ProvisionNotSupportedForRegion, #4039), so the
# server is in eastus2. Its rows do not compare directly with older eastus rows.
environment           = "sprint"
resource_group_name   = "rg-pfs4direct1223"
server_name           = "pfs4direct1223"
location              = "eastus2"
sku_name              = "GP_Standard_D2ds_v4"
storage_gb            = 128
io_scaling_enabled    = true
backup_retention_days = 1
geo_redundant_backup  = false
ha_mode               = "Disabled"
max_connections       = 1365
delete_lock           = false
# #4317 (ernst D4): connects and disconnects only. Destroyed with the group.
audit_log_events = "CONNECTION_V2"
tags             = { sprint = "r080s4", arm = "direct" }

# Supply the freshly generated Cloudflare direct feed at plan time.
firewall_cloudflare        = true
firewall_cloudflare_direct = true
# #4717: this server is new each time, so it starts with the joined rules.
firewall_direct_join = true
firewall_open_all    = false
