locals {
  rg_name     = "rg-pf-mysql-${var.environment}"
  server_name = "pf-mysql-${var.environment}${var.name_suffix}"
  tags        = merge({ project = "pagefeather", environment = var.environment, managed-by = "terraform" }, var.tags)

  # Server parameters the runtime needs.
  parameters = {
    # TLS is required. This is also the server default; it is set here so a change shows in a plan.
    require_secure_transport = "ON"
    tls_version              = "TLSv1.2,TLSv1.3"
    # The versions cache (OBJECT_CACHE_VERSIONS) creates triggers. Azure gives the admin no SUPER
    # privilege, and with the binary log on, MySQL refuses CREATE TRIGGER for a non-SUPER user
    # unless log_bin_trust_function_creators is ON (MySQL manual, "Stored Program Binary Logging";
    # Azure lists it as a configurable server parameter).
    log_bin_trust_function_creators = "ON"
    # Mirrors deploy/onboard/onboard.mjs azureRelax (the `az mysql flexible-server parameter set`
    # call for sql_mode, value AZURE_SQL_MODE_VALUE). With it set here, onboard has nothing to relax.
    sql_mode = var.sql_mode
  }
}

resource "azurerm_resource_group" "this" {
  name     = local.rg_name
  location = var.location
  tags     = local.tags
}

# Letters, digits and URL-safe punctuation only: the password goes into a mysql:// URL for Hyperdrive.
resource "random_password" "admin" {
  length           = 32
  special          = true
  override_special = "-_.~"
  min_upper        = 4
  min_lower        = 4
  min_numeric      = 4
  min_special      = 2
}

resource "azurerm_mysql_flexible_server" "this" {
  name                = local.server_name
  resource_group_name = azurerm_resource_group.this.name
  location            = azurerm_resource_group.this.location
  version             = var.mysql_version
  sku_name            = var.sku_name

  administrator_login    = var.admin_login
  administrator_password = random_password.admin.result

  backup_retention_days        = var.backup_retention_days
  geo_redundant_backup_enabled = var.geo_redundant_backup

  storage {
    size_gb           = var.storage_gb
    auto_grow_enabled = true
  }

  dynamic "high_availability" {
    for_each = var.ha_mode == "Disabled" ? [] : [var.ha_mode]
    content {
      mode = high_availability.value
    }
  }

  tags = local.tags

  lifecycle {
    # Azure picks the zones; a plan must not try to move them back.
    ignore_changes = [zone, high_availability[0].standby_availability_zone]
  }
}

resource "azurerm_mysql_flexible_server_configuration" "this" {
  for_each = local.parameters

  name                = each.key
  resource_group_name = azurerm_resource_group.this.name
  server_name         = azurerm_mysql_flexible_server.this.name
  value               = each.value
}

resource "azurerm_mysql_flexible_server_firewall_rule" "this" {
  for_each = var.firewall_rules

  name                = each.key
  resource_group_name = azurerm_resource_group.this.name
  server_name         = azurerm_mysql_flexible_server.this.name
  start_ip_address    = each.value.start_ip_address
  end_ip_address      = each.value.end_ip_address
}
