# #4717: touching direct ranges become one Azure rule. No network or backend. The fixtures are not the real feed.
# The set checks count /24 blocks: every direct input is a whole number of /24 blocks, so two equal sets of
# blocks are two equal sets of addresses.
mock_provider "azurerm" {}
mock_provider "cloudflare" {
  mock_data "cloudflare_ip_ranges" {
    defaults = { ipv4_cidrs = ["103.21.244.0/22"] }
  }
}

variables {
  admin_password           = "Aa1-mock-value-not-a-credential-0000"
  additional_firewall_ipv4 = []
  firewall_direct_join     = true
  audit_log_events         = null
  cloudflare_direct_ipv4_cidrs = [
    # Touching and not aligned: one rule.
    "8.8.9.0/24", "8.8.10.0/23",
    # One /24 (8.8.12.0/24) is not in the feed: this stays apart.
    "8.8.13.0/24",
    # One range inside another: one rule.
    "9.9.0.0/23", "9.9.1.0/24",
    # Three in a chain, across an octet. As text, 100.x sorts before 8.x.
    "100.1.255.0/24", "100.2.0.0/24", "100.2.1.0/24",
  ]
}

run "exact_rules" {
  command = plan
  assert {
    condition = (
      { for name, r in azurerm_mysql_flexible_server_firewall_rule.this : name => "${r.start_ip_address} ${r.end_ip_address}" if startswith(name, "cf-direct-") }
      == {
        "cf-direct-8_8_9_0-to-8_8_11_255"      = "8.8.9.0 8.8.11.255"
        "cf-direct-8_8_13_0-24"                = "8.8.13.0 8.8.13.255"
        "cf-direct-9_9_0_0-to-9_9_1_255"       = "9.9.0.0 9.9.1.255"
        "cf-direct-100_1_255_0-to-100_2_1_255" = "100.1.255.0 100.2.1.255"
      }
    )
    error_message = "Join only ranges that touch or overlap. A range that stands alone keeps its old rule name."
  }
  assert {
    condition = (
      toset(flatten([for c in var.cloudflare_direct_ipv4_cidrs : [
        for b in range(
          sum([for i, o in split(".", cidrhost(c, 0)) : tonumber(o) * pow(256, 3 - i)]) / 256,
          (sum([for i, o in split(".", cidrhost(c, -1)) : tonumber(o) * pow(256, 3 - i)]) + 1) / 256
        ) : tostring(b)
      ]]))
      ==
      toset(flatten([for name, r in azurerm_mysql_flexible_server_firewall_rule.this : [
        for b in range(
          sum([for i, o in split(".", r.start_ip_address) : tonumber(o) * pow(256, 3 - i)]) / 256,
          (sum([for i, o in split(".", r.end_ip_address) : tonumber(o) * pow(256, 3 - i)]) + 1) / 256
        ) : tostring(b)
      ] if startswith(name, "cf-direct-")]))
    )
    error_message = "The joined rules must admit exactly the addresses of the input ranges."
  }
  assert {
    condition = (
      azurerm_mysql_flexible_server_firewall_rule.this["cf-103_21_244_0-22"].end_ip_address == "103.21.247.255" &&
      length(azurerm_mysql_flexible_server_firewall_rule.this) == 5 &&
      output.firewall_rule_count == 5
    )
    error_message = "The published Cloudflare rules do not change."
  }
}

# Many ranges: runs of 1 to 4 blocks, gaps of 1, 2 and 3 blocks.
run "many_ranges" {
  command = plan
  variables {
    cloudflare_direct_ipv4_cidrs = [for n in range(1, 600) : "11.${floor(n / 256)}.${n % 256}.0/24" if contains([0, 2, 3, 6, 7, 8, 12, 13, 14, 15], n % 17)]
  }
  assert {
    condition = (
      toset(flatten([for c in var.cloudflare_direct_ipv4_cidrs :
        sum([for i, o in split(".", cidrhost(c, 0)) : tonumber(o) * pow(256, 3 - i)]) / 256
      ]))
      ==
      toset(flatten([for name, r in azurerm_mysql_flexible_server_firewall_rule.this : [
        for b in range(
          sum([for i, o in split(".", r.start_ip_address) : tonumber(o) * pow(256, 3 - i)]) / 256,
          (sum([for i, o in split(".", r.end_ip_address) : tonumber(o) * pow(256, 3 - i)]) + 1) / 256
        ) : b
      ] if startswith(name, "cf-direct-")]))
    )
    error_message = "The joined rules must admit exactly the addresses of the input ranges."
  }
  assert {
    # One rule for each run: a block starts a run when the block before it is not in the feed.
    condition = (
      length([for name, r in azurerm_mysql_flexible_server_firewall_rule.this : name if startswith(name, "cf-direct-")])
      == length([for n in range(1, 600) : n if contains([0, 2, 3, 6, 7, 8, 12, 13, 14, 15], n % 17) && !(n > 1 && contains([0, 2, 3, 6, 7, 8, 12, 13, 14, 15], (n - 1) % 17))])
    )
    error_message = "Every touching pair must be joined."
  }
}

run "join_off_keeps_the_old_rules" {
  command = plan
  variables {
    firewall_direct_join = false
  }
  assert {
    condition = (
      toset([for name in keys(azurerm_mysql_flexible_server_firewall_rule.this) : name if startswith(name, "cf-direct-")])
      == toset([for c in var.cloudflare_direct_ipv4_cidrs : "cf-direct-${replace(replace(c, ".", "_"), "/", "-")}"])
    )
    error_message = "With the join off, the rule names are the names that an existing server has."
  }
}

# The order gate follows the set of rule names, so it changes in the same apply as the rules.
run "order_gate_follows_the_rules" {
  command = apply
  assert {
    condition     = terraform_data.firewall_order.triggers_replace == sha256(join(",", sort(keys(azurerm_mysql_flexible_server_firewall_rule.this))))
    error_message = "The order gate must follow the rule names."
  }
}

run "refuse_direct_without_a_choice" {
  command = plan
  variables {
    firewall_direct_join = null
  }
  expect_failures = [var.firewall_direct_join]
}

run "refuse_empty_feed" {
  command = plan
  variables {
    cloudflare_direct_ipv4_cidrs = []
  }
  expect_failures = [var.cloudflare_direct_ipv4_cidrs]
}
