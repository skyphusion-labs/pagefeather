# #3748. Use only state key azure-mysql/pfs4direct1223.tfstate.
environment           = "sprint"
resource_group_name   = "rg-pfs4direct1223"
server_name           = "pfs4direct1223"
location              = "eastus"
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
firewall_open_all          = false
