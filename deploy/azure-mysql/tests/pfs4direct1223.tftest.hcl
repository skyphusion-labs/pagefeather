# No network or backend. Use pfs4direct1223.tfvars, with two generated feed
# entries represented by documentation ranges and a temporary operator.
mock_provider "azurerm" {}
mock_provider "cloudflare" {
  mock_data "cloudflare_ip_ranges" {
    # Standard IPv4 ranges observed on the 2026-12-23 Hyperdrive trial.
    defaults = { ipv4_cidrs = [
      "103.21.244.0/22",
      "103.22.200.0/22",
      "103.31.4.0/22",
      "104.16.0.0/13",
      "104.24.0.0/14",
      "108.162.192.0/18",
      "131.0.72.0/22",
      "141.101.64.0/18",
      "162.158.0.0/15",
      "172.64.0.0/13",
      "173.245.48.0/20",
      "188.114.96.0/20",
      "190.93.240.0/20",
      "197.234.240.0/22",
      "198.41.128.0/17",
    ] }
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
      azurerm_resource_group.this.location == "eastus2" &&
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
      length(azurerm_mysql_flexible_server_firewall_rule.this) == 18 &&
      azurerm_mysql_flexible_server_firewall_rule.this["additional-192-0-2-10"].start_ip_address == "192.0.2.10" &&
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
      length(azurerm_mysql_flexible_server_firewall_rule.this) == 17 &&
      alltrue([for name, cidr in {
        "cf-103_21_244_0-22"        = "103.21.244.0/22"
        "cf-103_22_200_0-22"        = "103.22.200.0/22"
        "cf-103_31_4_0-22"          = "103.31.4.0/22"
        "cf-104_16_0_0-13"          = "104.16.0.0/13"
        "cf-104_24_0_0-14"          = "104.24.0.0/14"
        "cf-108_162_192_0-18"       = "108.162.192.0/18"
        "cf-131_0_72_0-22"          = "131.0.72.0/22"
        "cf-141_101_64_0-18"        = "141.101.64.0/18"
        "cf-162_158_0_0-15"         = "162.158.0.0/15"
        "cf-172_64_0_0-13"          = "172.64.0.0/13"
        "cf-173_245_48_0-20"        = "173.245.48.0/20"
        "cf-188_114_96_0-20"        = "188.114.96.0/20"
        "cf-190_93_240_0-20"        = "190.93.240.0/20"
        "cf-197_234_240_0-22"       = "197.234.240.0/22"
        "cf-198_41_128_0-17"        = "198.41.128.0/17"
        "cf-direct-198_51_100_0-24" = "198.51.100.0/24"
        "cf-direct-203_0_113_0-24"  = "203.0.113.0/24"
        } : (
        azurerm_mysql_flexible_server_firewall_rule.this[name].start_ip_address == cidrhost(cidr, 0) &&
        azurerm_mysql_flexible_server_firewall_rule.this[name].end_ip_address == cidrhost(cidr, -1)
      )])
    )
    error_message = "Require TLS 1.2 and 1.3 and exact endpoints for all 17 fixture ranges after bootstrap."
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

# #4317: the audit log. The tfvars turns it on; these runs pin exactly what that adds.
run "audit_log_on" {
  command = plan
  assert {
    condition = (
      toset(keys(azurerm_mysql_flexible_server_configuration.this)) == toset(["require_secure_transport", "tls_version", "log_bin_trust_function_creators", "sql_mode", "max_connections", "audit_log_enabled", "audit_log_events"]) &&
      azurerm_mysql_flexible_server_configuration.this["audit_log_enabled"].value == "ON" &&
      azurerm_mysql_flexible_server_configuration.this["audit_log_events"].value == "CONNECTION_V2"
    )
    error_message = "The audit log must be on for CONNECTION_V2 only."
  }
  assert {
    condition = (
      length(azurerm_log_analytics_workspace.audit) == 1 &&
      azurerm_log_analytics_workspace.audit[0].name == "pfs4direct1223-audit" &&
      azurerm_log_analytics_workspace.audit[0].resource_group_name == "rg-pfs4direct1223" &&
      azurerm_log_analytics_workspace.audit[0].retention_in_days == 30 &&
      length(azurerm_monitor_diagnostic_setting.audit) == 1 &&
      [for log in azurerm_monitor_diagnostic_setting.audit[0].enabled_log : log.category] == ["MySqlAuditLogs"]
    )
    error_message = "One workspace in the trial group and one diagnostic setting for the audit category only."
  }
}

run "audit_log_off" {
  command = plan
  variables {
    audit_log_events = null
  }
  assert {
    condition = (
      toset(keys(azurerm_mysql_flexible_server_configuration.this)) == toset(["require_secure_transport", "tls_version", "log_bin_trust_function_creators", "sql_mode", "max_connections"]) &&
      length(azurerm_log_analytics_workspace.audit) == 0 &&
      length(azurerm_monitor_diagnostic_setting.audit) == 0
    )
    error_message = "With the option off there is no audit parameter and no log resource."
  }
}

run "reject_audit_general" {
  command = plan
  variables {
    audit_log_events = "GENERAL"
  }
  expect_failures = [var.audit_log_events]
}

run "reject_audit_connection_v1" {
  command = plan
  variables {
    audit_log_events = "CONNECTION"
  }
  expect_failures = [var.audit_log_events]
}

run "reject_audit_dcl" {
  command = plan
  variables {
    audit_log_events = "DCL"
  }
  expect_failures = [var.audit_log_events]
}

run "reject_audit_with_general" {
  command = plan
  variables {
    audit_log_events = "CONNECTION_V2,GENERAL"
  }
  expect_failures = [var.audit_log_events]
}

run "reject_audit_empty" {
  command = plan
  variables {
    audit_log_events = ""
  }
  expect_failures = [var.audit_log_events]
}
