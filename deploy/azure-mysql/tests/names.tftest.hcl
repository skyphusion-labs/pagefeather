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

run "published_bunny_addresses_add_exact_rules" {
  command = plan

  variables {
    bunny_ipv4_addresses = ["192.0.2.34", "192.0.2.36"]
  }

  assert {
    condition     = toset(keys(azurerm_mysql_flexible_server_firewall_rule.this)) == toset(["cf-103_21_244_0-22", "cf-173_245_48_0-20", "bunny-192_0_2_34", "bunny-192_0_2_36"])
    error_message = "Keep the Cloudflare rules and add only the two specified Bunny addresses."
  }

  assert {
    condition     = azurerm_mysql_flexible_server_firewall_rule.this["bunny-192_0_2_34"].start_ip_address == "192.0.2.34" && azurerm_mysql_flexible_server_firewall_rule.this["bunny-192_0_2_34"].end_ip_address == "192.0.2.34"
    error_message = "An exact address must never admit an entire network."
  }
}

run "bunny_ipv4_addresses_refuse_unbounded_or_invalid_entries" {
  command = plan

  variables {
    bunny_ipv4_addresses = ["0.0.0.0", "192.0.2.0/24"]
  }

  expect_failures = [var.bunny_ipv4_addresses]
}

run "additional_addresses_keep_cloudflare_rules" {
  command = plan

  variables {
    additional_firewall_ipv4 = ["1.1.1.1", "9.9.9.9", "1.1.1.1"]
  }

  assert {
    condition     = length(azurerm_mysql_flexible_server_firewall_rule.this) == 4
    error_message = "The two unique additional addresses must keep both Cloudflare rules."
  }

  assert {
    condition = alltrue([
      for ip in var.additional_firewall_ipv4 :
      azurerm_mysql_flexible_server_firewall_rule.this["additional-${replace(ip, ".", "-")}"].start_ip_address == ip
      && azurerm_mysql_flexible_server_firewall_rule.this["additional-${replace(ip, ".", "-")}"].end_ip_address == ip
    ])
    error_message = "The start and end of each additional rule must be the same individual address."
  }
}

run "allow_azure_services_sentinel_is_refused" {
  command = plan

  variables {
    additional_firewall_ipv4 = ["0.0.0.0"]
  }

  expect_failures = [var.additional_firewall_ipv4]
}

run "additional_addresses_cannot_be_combined_with_open_all" {
  command = plan

  variables {
    firewall_open_all        = true
    additional_firewall_ipv4 = ["1.1.1.1"]
  }

  expect_failures = [azurerm_mysql_flexible_server.this]
}

run "published_bunny_prefixes_preserve_exact_endpoints" {
  command = plan

  variables {
    bunny_ipv4_cidrs = ["198.51.100.8/30", "198.51.100.20/32"]
  }

  assert {
    condition     = length(azurerm_mysql_flexible_server_firewall_rule.this) == 4
    error_message = "The two Bunny ranges add two rules and preserve the two Cloudflare rules."
  }

  assert {
    condition     = azurerm_mysql_flexible_server_firewall_rule.this["bunny-range-198_51_100_8-30"].start_ip_address == "198.51.100.8" && azurerm_mysql_flexible_server_firewall_rule.this["bunny-range-198_51_100_8-30"].end_ip_address == "198.51.100.11"
    error_message = "The /30 rule must include exactly four addresses."
  }

  assert {
    condition     = azurerm_mysql_flexible_server_firewall_rule.this["bunny-range-198_51_100_20-32"].start_ip_address == "198.51.100.20" && azurerm_mysql_flexible_server_firewall_rule.this["bunny-range-198_51_100_20-32"].end_ip_address == "198.51.100.20"
    error_message = "The /32 rule must include exactly one address."
  }
}

run "bunny_prefixes_refuse_wildcard_and_ipv6" {
  command = plan

  variables {
    bunny_ipv4_cidrs = ["0.0.0.0/0", "2001:db8::/32"]
  }

  expect_failures = [var.bunny_ipv4_cidrs]
}

run "bunny_prefixes_refuse_a_slash_two" {
  command = plan

  variables {
    bunny_ipv4_cidrs = ["64.0.0.0/2"]
  }

  expect_failures = [var.bunny_ipv4_cidrs]
}

run "bunny_prefixes_refuse_a_slash_five" {
  command = plan

  variables {
    bunny_ipv4_cidrs = ["8.0.0.0/5"]
  }

  expect_failures = [var.bunny_ipv4_cidrs]
}

run "bunny_prefixes_refuse_two_halves" {
  command = plan

  variables {
    bunny_ipv4_cidrs = ["0.0.0.0/1", "128.0.0.0/1"]
  }

  expect_failures = [var.bunny_ipv4_cidrs]
}

run "bunny_prefixes_refuse_a_slash_twenty_three" {
  command = plan

  variables {
    bunny_ipv4_cidrs = ["8.8.8.0/23"]
  }

  expect_failures = [var.bunny_ipv4_cidrs]
}

run "bunny_can_plan_without_cloudflare" {
  command = plan

  variables {
    firewall_cloudflare = false
    bunny_ipv4_cidrs    = ["198.51.100.0/24"]
  }

  assert {
    condition     = length(data.cloudflare_ip_ranges.this) == 0 && toset(keys(azurerm_mysql_flexible_server_firewall_rule.this)) == toset(["bunny-range-198_51_100_0-24"])
    error_message = "A Bunny-only plan needs exactly the supplied range and no Cloudflare data lookup."
  }
}

run "empty_firewall_without_cloudflare_is_refused" {
  command = plan

  variables {
    firewall_cloudflare      = false
    firewall_open_all        = false
    bunny_ipv4_addresses     = []
    bunny_ipv4_cidrs         = []
    additional_firewall_ipv4 = []
  }

  expect_failures = [azurerm_mysql_flexible_server.this]
}

run "explicit_open_all_without_cloudflare_keeps_the_wildcard_rule" {
  command = plan

  variables {
    firewall_cloudflare = false
    firewall_open_all   = true
  }

  assert {
    condition     = toset(keys(azurerm_mysql_flexible_server_firewall_rule.this)) == toset(["allow-all"])
    error_message = "The explicit open-all mode must keep its wildcard rule with Cloudflare disabled."
  }
}
