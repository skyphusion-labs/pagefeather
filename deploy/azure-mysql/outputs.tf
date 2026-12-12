output "resource_group" {
  value = azurerm_resource_group.this.name
}

output "server_name" {
  value = azurerm_mysql_flexible_server.this.name
}

output "fqdn" {
  description = "The host for the Hyperdrive origin and for the onboard step (AZ_MYSQL_HOST)."
  value       = azurerm_mysql_flexible_server.this.fqdn
}

output "admin_login" {
  value = azurerm_mysql_flexible_server.this.administrator_login
}

output "firewall_rule_count" {
  value = length(local.firewall_rules)
}

output "location" {
  value = azurerm_resource_group.this.location
}
