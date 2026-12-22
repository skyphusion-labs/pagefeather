# Plan-only checks of the two mr1214 sprint servers (epic #2548). Run once per file of mr1214[pw]-mysql-N.tfvars
# (tests/tf-test.sh).

mock_provider "azurerm" {}

mock_provider "cloudflare" {
  mock_data "cloudflare_ip_ranges" {
    defaults = {
      ipv4_cidrs = ["173.245.48.0/20", "103.21.244.0/22"]
    }
  }
}

variables {
  admin_password = "Aa1-mock-value-not-a-credential-0000"
}

run "mr1214_server_is_apart_from_every_other_server" {
  command = plan

  assert {
    condition     = can(regex("^mr1214[pw]-mysql-[1-9]$", azurerm_mysql_flexible_server.this.name))
    error_message = "The server is mr1214p-mysql-N or mr1214w-mysql-N."
  }

  assert {
    condition     = azurerm_resource_group.this.name == "rg-${azurerm_mysql_flexible_server.this.name}"
    error_message = "The group is rg- plus the server name."
  }

  assert {
    condition     = !startswith(azurerm_mysql_flexible_server.this.name, "pf-mysql-") && !startswith(azurerm_resource_group.this.name, "rg-pf-mysql-") && !startswith(azurerm_mysql_flexible_server.this.name, "rc1212")
    error_message = "An mr1214 server never uses a name of the test, prod or rc1212 server."
  }

  assert {
    condition     = azurerm_mysql_flexible_server.this.tags["sprint"] == "mr1214" && azurerm_resource_group.this.tags["sprint"] == "mr1214"
    error_message = "The group and the server carry sprint=mr1214."
  }

  assert {
    condition     = length(azurerm_management_lock.server) == 0
    error_message = "A sprint server has no delete lock."
  }
}

run "mr1214_is_in_eastus2" {
  command = plan

  assert {
    condition     = azurerm_resource_group.this.location == "eastus2" && azurerm_mysql_flexible_server.this.location == "eastus2"
    error_message = "The mr1214 servers are in eastus2: the conformance subscription cannot create one in eastus, and box-job.sh places the Workers at azure:eastus2 (#4039)."
  }
}

run "mr1214_runs_with_max_connections_800" {
  command = plan

  assert {
    condition     = azurerm_mysql_flexible_server_configuration.this["max_connections"].value == "800"
    error_message = "The mr1214 tfvars set max_connections 800 (3 sites x 70 + 10 with wide margin; rc1212 runs 341 on B1ms, CR #2610)."
  }
}

run "mr1214_is_general_purpose_not_burstable" {
  command = plan

  assert {
    condition     = startswith(azurerm_mysql_flexible_server.this.sku_name, "GP_") && azurerm_mysql_flexible_server.this.backup_retention_days == 1
    error_message = "General Purpose SKU with 1 day of backups."
  }
}

run "mr1214_autoscales_iops" {
  command = plan

  assert {
    condition     = azurerm_mysql_flexible_server.this.storage[0].io_scaling_enabled == true
    error_message = "A sprint server autoscales IOPS, so a 100-user suite is not held to the IOPS of 128 GiB."
  }
}
