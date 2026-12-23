# #3794, #3827. Use only state key azure-mysql/pfs4hd1223.tfstate.
environment           = "sprint"
resource_group_name   = "rg-pfs4hd1223"
server_name           = "pfs4hd1223"
location              = "eastus"
sku_name              = "GP_Standard_D2ds_v4"
storage_gb            = 128
io_scaling_enabled    = true
backup_retention_days = 1
geo_redundant_backup  = false
ha_mode               = "Disabled"
max_connections       = 1365
delete_lock           = false
tags                  = { sprint = "r080s4", arm = "hd" }
