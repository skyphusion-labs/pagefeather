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

run "paired_servers" {
  command = plan
  assert {
    condition = (
      var.environment == "sprint" &&
      contains(["hd", "direct"], var.tags.arm) &&
      azurerm_mysql_flexible_server.this.name == "lat1221-${var.tags.arm}" &&
      azurerm_resource_group.this.name == "rg-lat1221-${var.tags.arm}" &&
      azurerm_resource_group.this.location == "eastus" &&
      azurerm_mysql_flexible_server.this.sku_name == "GP_Standard_D2ds_v4" &&
      azurerm_mysql_flexible_server.this.storage[0].size_gb == 128 &&
      azurerm_mysql_flexible_server.this.storage[0].io_scaling_enabled &&
      azurerm_mysql_flexible_server_configuration.this["max_connections"].value == "1365" &&
      azurerm_mysql_flexible_server_configuration.this["require_secure_transport"].value == "ON"
    )
    error_message = "Keep both disposable servers on the same East US size, TLS policy and connection limit."
  }
  assert {
    condition = (
      !var.firewall_open_all &&
      var.firewall_cloudflare == (var.tags.arm == "hd") &&
      length(azurerm_mysql_flexible_server_firewall_rule.this) == (var.tags.arm == "hd" ? 3 : 1)
    )
    error_message = "Only the Hyperdrive server takes the two mock Cloudflare ranges alongside the supplied individual address."
  }
}
