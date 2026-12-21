# #3827. Use only state key azure-mysql/pftrial3827.tfstate.
environment           = "sprint"
resource_group_name   = "rg-pftrial3827"
server_name           = "pftrial3827"
location              = "eastus"
sku_name              = "GP_Standard_D2ds_v4"
storage_gb            = 128
io_scaling_enabled    = true
backup_retention_days = 1
geo_redundant_backup  = false
ha_mode               = "Disabled"
max_connections       = 1365
delete_lock           = false
tags                  = { sprint = "engine3827", arm = "hd" }
