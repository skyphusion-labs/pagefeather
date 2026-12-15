# Plan-only checks of the rc1212 sprint server. Run with -var-file=rc1212.tfvars (tests/tf-test.sh).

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

run "sprint_server_is_apart_from_the_live_one" {
  command = plan

  assert {
    condition     = azurerm_resource_group.this.name == "rg-rc1212-mysql"
    error_message = "The sprint group is rg-rc1212-mysql."
  }

  assert {
    condition     = startswith(azurerm_mysql_flexible_server.this.name, "rc1212")
    error_message = "The sprint server name starts with rc1212."
  }

  assert {
    condition     = !startswith(azurerm_mysql_flexible_server.this.name, "pf-mysql-") && !startswith(azurerm_resource_group.this.name, "rg-pf-mysql-")
    error_message = "A sprint server never uses a name of the test or prod server."
  }

  assert {
    condition     = azurerm_mysql_flexible_server.this.tags["sprint"] == "rc1212" && azurerm_resource_group.this.tags["sprint"] == "rc1212"
    error_message = "The group and the server carry sprint=rc1212."
  }

  assert {
    condition     = length(azurerm_management_lock.server) == 0
    error_message = "The sprint server has no delete lock."
  }
}

run "rc1212_sets_max_connections_341" {
  command = plan

  assert {
    condition     = azurerm_mysql_flexible_server_configuration.this["max_connections"].value == "341"
    error_message = "rc1212.tfvars sets max_connections 341 (CR #2610)."
  }
}

run "max_connections_null_makes_no_resource" {
  command = plan

  variables {
    max_connections = null
  }

  assert {
    condition     = !contains(keys(azurerm_mysql_flexible_server_configuration.this), "max_connections")
    error_message = "max_connections null keeps the server default and makes no configuration resource."
  }
}

run "max_connections_below_10_is_refused" {
  command = plan

  variables {
    max_connections = 5
  }

  expect_failures = [var.max_connections]
}

run "bad_server_name_is_refused" {
  command = plan

  variables {
    server_name = "Bad_Name-"
  }

  expect_failures = [var.server_name]
}

run "short_server_name_is_refused" {
  command = plan

  variables {
    server_name = "ab"
  }

  expect_failures = [var.server_name]
}

run "sprint_cannot_take_a_live_name" {
  command = plan

  variables {
    server_name = "pf-mysql-test"
  }

  expect_failures = [var.environment]
}

run "sprint_needs_both_names" {
  command = plan

  variables {
    resource_group_name = null
  }

  expect_failures = [var.environment]
}

run "sprint_cannot_take_a_live_group_name_in_any_case" {
  command = plan

  variables {
    resource_group_name = "RG-PF-MYSQL-TEST"
  }

  expect_failures = [var.environment]
}
