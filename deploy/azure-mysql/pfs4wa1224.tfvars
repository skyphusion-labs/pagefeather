# #4380 (the repeat for #4377). Use only state key azure-mysql/pfs4wa1224.tfstate.
# Same server shape as pfs4hd1223.tfvars. The operator address is passed at plan time and is never committed.
environment           = "sprint"
resource_group_name   = "rg-pfs4wa1224"
server_name           = "pfs4wa1224"
location              = "eastus"
sku_name              = "GP_Standard_D2ds_v4"
storage_gb            = 128
io_scaling_enabled    = true
backup_retention_days = 1
geo_redundant_backup  = false
ha_mode               = "Disabled"
max_connections       = 1365
delete_lock           = false
tags                  = { sprint = "r080s4", cr = "4380", arm = "wfp-a" }
