# Path A trial. Use only state key azure-mysql/pfapar1221.tfstate.
environment           = "sprint"
resource_group_name   = "rg-pfapar1221"
server_name           = "pfapar1221"
location              = "eastus"
sku_name              = "GP_Standard_D2ds_v4"
storage_gb            = 128
io_scaling_enabled    = true
backup_retention_days = 1
geo_redundant_backup  = false
ha_mode               = "Disabled"
max_connections       = 1365
delete_lock           = false
tags                  = { sprint = "pfapar1221", arm = "hd" }
