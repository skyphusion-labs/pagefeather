# No network or backend. Use pfs4direct1223.tfvars, with two generated feed
# entries represented by documentation ranges and a temporary operator.
mock_provider "azurerm" {}
mock_provider "cloudflare" {
  mock_data "cloudflare_ip_ranges" {
    defaults = { ipv4_cidrs = ["173.245.48.0/20", "103.21.244.0/22"] }
  }
}

variables {
  admin_password               = "Aa1-mock-value-not-a-credential-0000"
  cloudflare_direct_ipv4_cidrs = ["198.51.100.0/24", "203.0.113.0/24"]
}

run "isolated_bootstrap" {
  command = plan
  variables {
    additional_firewall_ipv4 = ["192.0.2.10"]
  }
  assert {
    condition = (
      var.environment == "sprint" && var.tags.arm == "direct" && var.tags.sprint == "r080s4" &&
      azurerm_mysql_flexible_server.this.name == "pfs4direct1223" &&
      azurerm_resource_group.this.name == "rg-pfs4direct1223" &&
      azurerm_resource_group.this.location == "eastus" &&
      azurerm_mysql_flexible_server.this.sku_name == "GP_Standard_D2ds_v4" &&
      azurerm_mysql_flexible_server.this.storage[0].size_gb == 128 &&
      azurerm_mysql_flexible_server.this.storage[0].io_scaling_enabled &&
      azurerm_mysql_flexible_server_configuration.this["max_connections"].value == "1365" &&
      azurerm_mysql_flexible_server_configuration.this["require_secure_transport"].value == "ON" &&
      length(azurerm_management_lock.server) == 0
    )
    error_message = "The direct trial requires its own disposable East US server with TLS and the same size as the Hyperdrive comparison."
  }
  assert {
    condition = (
      !var.firewall_open_all && var.firewall_cloudflare && var.firewall_cloudflare_direct &&
      length(azurerm_mysql_flexible_server_firewall_rule.this) == 5 &&
      azurerm_mysql_flexible_server_firewall_rule.this["additional-192-0-2-10"].end_ip_address == "192.0.2.10"
    )
    error_message = "Bootstrap needs both published sets plus the one supplied operator."
  }
}

run "only_cloudflare_after_bootstrap" {
  command = plan
  assert {
    condition = (
      azurerm_mysql_flexible_server_configuration.this["tls_version"].value == "TLSv1.2,TLSv1.3" &&
      length(azurerm_mysql_flexible_server_firewall_rule.this) == 4 &&
      alltrue([for name, cidr in {
        "cf-173_245_48_0-20"        = "173.245.48.0/20"
        "cf-103_21_244_0-22"        = "103.21.244.0/22"
        "cf-direct-198_51_100_0-24" = "198.51.100.0/24"
        "cf-direct-203_0_113_0-24"  = "203.0.113.0/24"
        } : (
        azurerm_mysql_flexible_server_firewall_rule.this[name].start_ip_address == cidrhost(cidr, 0) &&
        azurerm_mysql_flexible_server_firewall_rule.this[name].end_ip_address == cidrhost(cidr, -1)
      )])
    )
    error_message = "Require TLS 1.2 and 1.3 and exact endpoints for all four fixture ranges after bootstrap."
  }
}

run "merged_prefix" {
  command = plan
  variables {
    cloudflare_direct_ipv4_cidrs = ["8.8.0.0/17"]
  }
  assert {
    condition     = azurerm_mysql_flexible_server_firewall_rule.this["cf-direct-8_8_0_0-17"].end_ip_address == "8.8.127.255"
    error_message = "A combined /17 must stop at the last address of that block."
  }
}

run "reject_empty" {
  command = plan
  variables {
    cloudflare_direct_ipv4_cidrs = []
  }
  expect_failures = [var.cloudflare_direct_ipv4_cidrs]
}

run "reject_zero" {
  command = plan
  variables {
    cloudflare_direct_ipv4_cidrs = ["0.0.0.0/0"]
  }
  expect_failures = [var.cloudflare_direct_ipv4_cidrs]
}

run "reject_noncanonical" {
  command = plan
  variables {
    cloudflare_direct_ipv4_cidrs = ["8.8.8.1/24"]
  }
  expect_failures = [var.cloudflare_direct_ipv4_cidrs]
}

run "reject_ipv6" {
  command = plan
  variables {
    cloudflare_direct_ipv4_cidrs = ["2606:4700::/24"]
  }
  expect_failures = [var.cloudflare_direct_ipv4_cidrs]
}

run "reject_too_narrow" {
  command = plan
  variables {
    cloudflare_direct_ipv4_cidrs = ["8.8.8.0/25"]
  }
  expect_failures = [var.cloudflare_direct_ipv4_cidrs]
}

run "reject_too_broad" {
  command = plan
  variables {
    cloudflare_direct_ipv4_cidrs = ["8.8.0.0/16"]
  }
  expect_failures = [var.cloudflare_direct_ipv4_cidrs]
}

run "reject_first_ipv4" {
  command = plan
  variables {
    cloudflare_direct_ipv4_cidrs = ["0.0.0.0/24"]
  }
  expect_failures = [var.cloudflare_direct_ipv4_cidrs]
}

run "reject_last_ipv4" {
  command = plan
  variables {
    cloudflare_direct_ipv4_cidrs = ["255.255.255.0/24"]
  }
  expect_failures = [var.cloudflare_direct_ipv4_cidrs]
}

run "reject_over_budget" {
  command = plan
  variables {
    cloudflare_direct_ipv4_cidrs = [for n in range(9) : "8.${n}.0.0/17"]
  }
  expect_failures = [var.cloudflare_direct_ipv4_cidrs]
}

run "reject_open" {
  command = plan
  variables {
    firewall_open_all = true
  }
  expect_failures = [var.cloudflare_direct_ipv4_cidrs]
}

run "reject_no_standard_ranges" {
  command = plan
  variables {
    firewall_cloudflare = false
  }
  expect_failures = [var.cloudflare_direct_ipv4_cidrs]
}

run "reject_no_opt_in" {
  command = plan
  variables {
    firewall_cloudflare_direct = false
  }
  expect_failures = [var.cloudflare_direct_ipv4_cidrs]
}

run "reject_combined_rule_limit" {
  command = plan
  variables {
    firewall_rule_limit = 3
  }
  expect_failures = [azurerm_mysql_flexible_server_firewall_rule.this]
}
