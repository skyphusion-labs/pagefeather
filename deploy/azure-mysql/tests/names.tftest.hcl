# Plan-only checks of the server and group names (no credential, no network: both providers are mocked).
# Run by deploy/azure-mysql/tests/tf-test.sh, which passes -var-file for each run:
#   terraform test -filter=tests/names.tftest.hcl -var-file=test.tfvars   (env=test)
# The file is the same for every var-file; each run block states which var-file it needs in its name.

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

run "defaults_keep_the_derived_names" {
  command = plan

  assert {
    condition     = azurerm_resource_group.this.name == "rg-pf-mysql-${var.environment}"
    error_message = "With no override, the group is rg-pf-mysql-<environment>."
  }

  assert {
    condition     = azurerm_mysql_flexible_server.this.name == "pf-mysql-${var.environment}"
    error_message = "With no override, the server is pf-mysql-<environment>."
  }

  assert {
    condition     = azurerm_resource_group.this.tags == tomap({ project = "pagefeather", environment = var.environment, managed-by = "terraform" })
    error_message = "With no override, the tags are the three module tags and nothing else."
  }

  assert {
    condition     = azurerm_mysql_flexible_server.this.storage[0].io_scaling_enabled == false
    error_message = "The test and prod servers keep provisioned IOPS: autoscale is a sprint setting."
  }
}

run "bad_server_name_is_refused" {
  command = plan

  variables {
    server_name = "-bad-"
  }

  expect_failures = [var.server_name]
}

run "name_suffix_with_server_name_is_refused" {
  command = plan

  variables {
    server_name = "ok-name"
    name_suffix = "-a1"
  }

  expect_failures = [var.server_name]
}

run "empty_cloudflare_ranges_are_refused" {
  command = plan

  override_data {
    target = data.cloudflare_ip_ranges.this
    values = { ipv4_cidrs = [] }
  }

  expect_failures = [azurerm_mysql_flexible_server.this]
}

# CR #2612: test.tfvars sets max_connections 341 on the live test server; prod.tfvars sets none, so prod keeps
# the server default and gets no configuration resource for it.
run "max_connections_341_on_test_none_on_prod" {
  command = plan

  assert {
    condition = (var.environment == "test"
      ? azurerm_mysql_flexible_server_configuration.this["max_connections"].value == "341"
    : !contains(keys(azurerm_mysql_flexible_server_configuration.this), "max_connections"))
    error_message = "test.tfvars sets max_connections 341 (CR #2612); prod.tfvars sets none."
  }
}
