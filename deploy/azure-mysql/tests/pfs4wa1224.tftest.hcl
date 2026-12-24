mock_provider "azurerm" {}

mock_provider "cloudflare" {
  mock_data "cloudflare_ip_ranges" {
    defaults = {
      ipv4_cidrs = ["173.245.48.0/20", "103.21.244.0/22"]
    }
  }
}

variables {
  admin_password           = "Aa1-mock-value-not-a-credential-0000"
  additional_firewall_ipv4 = ["192.0.2.10"]
}

run "hyperdrive_bootstrap" {
  command = plan
  assert {
    condition = (
      var.environment == "sprint" &&
      var.tags.arm == "wfp-a" && var.tags.sprint == "r080s4" && var.tags.cr == "4380" &&
      azurerm_mysql_flexible_server.this.name == "pfs4wa1224" &&
      azurerm_resource_group.this.name == "rg-pfs4wa1224" &&
      azurerm_resource_group.this.location == "eastus" &&
      azurerm_mysql_flexible_server.this.sku_name == "GP_Standard_D2ds_v4" &&
      azurerm_mysql_flexible_server.this.storage[0].size_gb == 128 &&
      azurerm_mysql_flexible_server.this.storage[0].io_scaling_enabled &&
      azurerm_mysql_flexible_server_configuration.this["max_connections"].value == "1365" &&
      azurerm_mysql_flexible_server_configuration.this["require_secure_transport"].value == "ON"
    )
    error_message = "Keep the disposable server on its planned East US size, TLS policy and connection limit."
  }
  assert {
    condition = (
      !var.firewall_open_all &&
      var.firewall_cloudflare &&
      length(azurerm_mysql_flexible_server_firewall_rule.this) == 3
    )
    error_message = "Only the Hyperdrive server takes the two mock Cloudflare ranges alongside the supplied individual address."
  }
}

run "after_bootstrap" {
  command = plan
  variables {
    additional_firewall_ipv4 = []
  }
  assert {
    condition = (
      !var.firewall_open_all && var.firewall_cloudflare &&
      length(azurerm_mysql_flexible_server_firewall_rule.this) == 2 &&
      length(azurerm_management_lock.server) == 0
    )
    error_message = "Only the mock Hyperdrive ranges may remain after setup. The server must be disposable."
  }
}
