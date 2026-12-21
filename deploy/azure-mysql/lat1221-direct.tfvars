# #3709. Use only state key azure-mysql/lat1221-direct.tfstate.
environment           = "sprint"
resource_group_name   = "rg-lat1221-direct"
server_name           = "lat1221-direct"
location              = "eastus"
sku_name              = "GP_Standard_D2ds_v4"
storage_gb            = 128
io_scaling_enabled    = true
backup_retention_days = 1
geo_redundant_backup  = false
ha_mode               = "Disabled"
max_connections       = 1365
delete_lock           = false
tags                  = { sprint = "lat1221", arm = "direct" }

# Worker TCP sources differ from Hyperdrive. Supply verified individual
# addresses via TF_VAR_additional_firewall_ipv4. An empty plan must fail.
firewall_cloudflare = false
