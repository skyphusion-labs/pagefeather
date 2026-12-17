# Dedicated server for CR #2799. Use the separate azion-staging-2799 state key.
# The sprint selector requires explicit, isolated names in this module.
environment         = "sprint"
resource_group_name = "rg-pf-azion-staging-2799"
server_name         = "pf-azion-staging-2799"
location            = "eastus"

sku_name              = "B_Standard_B1ms"
storage_gb            = 20
backup_retention_days = 7
geo_redundant_backup  = false
ha_mode               = "Disabled"
delete_lock           = true

tags = {
  environment = "staging"
  stack       = "azion-staging-2799"
}
