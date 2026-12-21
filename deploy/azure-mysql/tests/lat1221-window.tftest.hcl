mock_provider "azurerm" {}
mock_provider "cloudflare" {}

run "direct_window_only" {
  command = plan
  variables {
    admin_password           = "Aa1-mock-value-not-a-credential-0000"
    firewall_open_all        = true
    additional_firewall_ipv4 = []
  }
  assert {
    condition = (
      azurerm_mysql_flexible_server.this.name == "lat1221-direct" &&
      azurerm_resource_group.this.name == "rg-lat1221-direct" &&
      var.environment == "sprint" && !var.firewall_cloudflare &&
      azurerm_mysql_flexible_server_configuration.this["require_secure_transport"].value == "ON" &&
      length(azurerm_mysql_flexible_server_firewall_rule.this) == 1 &&
      contains(keys(azurerm_mysql_flexible_server_firewall_rule.this), "allow-all")
    )
    error_message = "The temporary ingress plan must target only the disposable direct server with TLS required."
  }
}
