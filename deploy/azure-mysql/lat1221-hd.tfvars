# #3709. Use only state key azure-mysql/lat1221-hd.tfstate.
environment           = "sprint"
resource_group_name   = "rg-lat1221-hd"
server_name           = "lat1221-hd"
location              = "eastus"
sku_name              = "GP_Standard_D2ds_v4"
storage_gb            = 128
io_scaling_enabled    = true
backup_retention_days = 1
geo_redundant_backup  = false
ha_mode               = "Disabled"
max_connections       = 1365
delete_lock           = false
tags                  = { sprint = "lat1221", arm = "hd" }
