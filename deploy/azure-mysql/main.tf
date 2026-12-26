locals {
  rg_name     = coalesce(var.resource_group_name, "rg-pf-mysql-${var.environment}")
  server_name = coalesce(var.server_name, "pf-mysql-${var.environment}${var.name_suffix}")
  tags        = merge({ project = "pagefeather", environment = var.environment, managed-by = "terraform" }, var.tags)

  delete_lock = coalesce(var.delete_lock, var.environment == "prod")

  # One rule for each Cloudflare IPv4 CIDR: first and last address of the block.
  cf_rules = {
    for c in flatten(data.cloudflare_ip_ranges.this[*].ipv4_cidrs) :
    "cf-${replace(replace(c, ".", "_"), "/", "-")}" => { start = cidrhost(c, 0), end = cidrhost(c, -1) }
  }
  # #4717: one rule for each direct range, or one for each run of ranges that touch or overlap. Azure adds about one rule a
  # minute. A run starts at a range that no earlier range reaches, and ends at a range that no other range goes past, with
  # "reaches" meaning up to the next address. A gap of one address therefore always separates two rules.
  direct_spans = [
    for c in var.cloudflare_direct_ipv4_cidrs : {
      cidr  = c
      first = sum([for i, o in split(".", cidrhost(c, 0)) : tonumber(o) * pow(256, 3 - i)])
      last  = sum([for i, o in split(".", cidrhost(c, -1)) : tonumber(o) * pow(256, 3 - i)])
    }
  ]
  # Zero padded, so that sort() (which compares text) gives the address order. The nth start and the nth end are one run.
  direct_starts = sort(distinct([
    for s in local.direct_spans : format("%010d", s.first)
    if !anytrue([for r in local.direct_spans : r.first < s.first && s.first <= r.last + 1])
  ]))
  direct_ends = sort(distinct([
    for s in local.direct_spans : format("%010d", s.last)
    if !anytrue([for r in local.direct_spans : r.first <= s.last + 1 && r.last > s.last])
  ]))
  direct_runs = [
    for n, start in local.direct_starts : {
      members = [for s in local.direct_spans : s if s.first >= tonumber(start) && s.last <= tonumber(local.direct_ends[n])]
      first   = tonumber(start)
      last    = tonumber(local.direct_ends[n])
    }
  ]
  direct_joined_rules = {
    for run in local.direct_runs :
    # A range alone keeps the name it always had. A joined rule is named by its two ends, so that a name never changes
    # what it admits: a changed run is a new rule, and the other rules stay.
    (length(run.members) == 1
      ? "cf-direct-${replace(replace(run.members[0].cidr, ".", "_"), "/", "-")}"
      : "cf-direct-${join("-to-", [for a in [run.first, run.last] : join("_", [for p in [24, 16, 8, 0] : floor(a / pow(2, p)) % 256])])}"
      ) => {
      start = join(".", [for p in [24, 16, 8, 0] : floor(run.first / pow(2, p)) % 256])
      end   = join(".", [for p in [24, 16, 8, 0] : floor(run.last / pow(2, p)) % 256])
    }
  }
  direct_single_rules = {
    for c in var.cloudflare_direct_ipv4_cidrs :
    "cf-direct-${replace(replace(c, ".", "_"), "/", "-")}" => { start = cidrhost(c, 0), end = cidrhost(c, -1) }
  }
  # try(): the null case is refused by the variable, and local values are still evaluated then.
  cf_direct_rules = try(var.firewall_direct_join ? local.direct_joined_rules : local.direct_single_rules, {})
  bunny_rules = {
    for ip in var.bunny_ipv4_addresses :
    "bunny-${replace(ip, ".", "_")}" => { start = ip, end = ip }
  }
  bunny_range_rules = {
    for prefix in var.bunny_ipv4_cidrs :
    "bunny-range-${replace(replace(prefix, ".", "_"), "/", "-")}" => { start = cidrhost(prefix, 0), end = cidrhost(prefix, -1) }
  }
  additional_rules = {
    for ip in var.additional_firewall_ipv4 :
    "additional-${replace(ip, ".", "-")}" => { start = ip, end = ip }
  }
  firewall_rules = var.firewall_open_all ? { allow-all = { start = "0.0.0.0", end = "255.255.255.255" } } : merge(local.cf_rules, local.cf_direct_rules, local.bunny_rules, local.bunny_range_rules, local.additional_rules)

  # Server parameters the runtime needs.
  parameters = merge({
    # TLS is required. This is also the server default; it is set here so a change shows in a plan.
    require_secure_transport = "ON"
    tls_version              = "TLSv1.2,TLSv1.3"
    # The versions cache (OBJECT_CACHE_VERSIONS) creates triggers. Azure gives the admin no SUPER
    # privilege, and with the binary log on, MySQL refuses CREATE TRIGGER for a non-SUPER user
    # unless log_bin_trust_function_creators is ON (MySQL manual, "Stored Program Binary Logging";
    # Azure lists it as a configurable server parameter).
    log_bin_trust_function_creators = "ON"
    # It is server-wide, so it is set ONCE here (ernst F7): a per-site door must not change it, because that
    # changes every site on the server. The onboard door (deploy/onboard/onboard.mjs) has no `az` step any more (#2306).
    sql_mode = var.sql_mode
    },
    # #2610: set only where a tfvars asks (rc1212 for sprint mr1214). null keeps the server default and makes no resource.
    { for k, v in { max_connections = var.max_connections } : k => tostring(v) if v != null },
    # #4317: the two audit log parameters exist only where a tfvars asks.
    { for k, v in { audit_log_enabled = "ON", audit_log_events = var.audit_log_events } : k => v if var.audit_log_events != null },
  )
}

resource "azurerm_resource_group" "this" {
  name     = local.rg_name
  location = var.location
  tags     = local.tags
}

# Cloudflare's published IPv4 ranges (Hyperdrive connects from them). Azure firewall rules are IPv4 only.
data "cloudflare_ip_ranges" "this" {
  count = var.firewall_cloudflare ? 1 : 0
}

resource "azurerm_mysql_flexible_server" "this" {
  name                = local.server_name
  resource_group_name = azurerm_resource_group.this.name
  location            = azurerm_resource_group.this.location
  version             = var.mysql_version
  sku_name            = var.sku_name

  administrator_login = var.admin_login
  # Write-only: not in the state, not in the plan.
  administrator_password_wo         = var.admin_password
  administrator_password_wo_version = var.admin_password_version

  backup_retention_days        = var.backup_retention_days
  geo_redundant_backup_enabled = var.geo_redundant_backup

  storage {
    size_gb            = var.storage_gb
    auto_grow_enabled  = true
    io_scaling_enabled = var.io_scaling_enabled
  }

  dynamic "high_availability" {
    for_each = var.ha_mode == "Disabled" ? [] : [var.ha_mode]
    content {
      mode = high_availability.value
    }
  }

  tags = local.tags

  lifecycle {
    precondition {
      condition     = var.firewall_open_all || !var.firewall_cloudflare || length(local.cf_rules) > 0
      error_message = "The Cloudflare IPv4 range list is empty. Refusing to configure a server without its firewall allowlist."
    }

    precondition {
      condition     = length(local.firewall_rules) > 0
      error_message = "The firewall plan must include at least one IPv4 rule. Supply an allowlist."
    }

    precondition {
      condition     = !var.firewall_open_all || length(var.additional_firewall_ipv4) == 0
      error_message = "Use additional_firewall_ipv4 with the allowlist, without firewall_open_all."
    }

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
  for_each = local.firewall_rules

  name                = each.key
  resource_group_name = azurerm_resource_group.this.name
  server_name         = azurerm_mysql_flexible_server.this.name
  start_ip_address    = each.value.start
  end_ip_address      = each.value.end

  lifecycle {
    # #4717: add the new rule before the old one goes. Without this an apply removes first, and addresses that stay
    # allowed are refused until their new rule exists. It needs terraform_data.firewall_order below.
    create_before_destroy = true

    precondition {
      condition     = length(local.firewall_rules) <= var.firewall_rule_limit
      error_message = "${length(local.firewall_rules)} firewall rules is above firewall_rule_limit (Azure allows 500 per server)."
    }
  }
}

# #4717: the order gate. A rule whose NAME leaves the list is not a replacement, so create_before_destroy alone does not
# order its removal. Something must depend on the rules: Terraform then removes an old rule only after this resource is
# new again, which is after every new rule exists. It works from the second apply that holds it (README.md).
resource "terraform_data" "firewall_order" {
  triggers_replace = sha256(join(",", sort(keys(local.firewall_rules))))
  depends_on       = [azurerm_mysql_flexible_server_firewall_rule.this]
}

# #4317: where the connect records go. Both live and die with the server's resource group.
resource "azurerm_log_analytics_workspace" "audit" {
  count = var.audit_log_events == null ? 0 : 1

  name                = "${local.server_name}-audit"
  resource_group_name = azurerm_resource_group.this.name
  location            = azurerm_resource_group.this.location
  sku                 = "PerGB2018"
  retention_in_days   = 30
  tags                = local.tags
}

resource "azurerm_monitor_diagnostic_setting" "audit" {
  count = var.audit_log_events == null ? 0 : 1

  name                       = "${local.server_name}-audit"
  target_resource_id         = azurerm_mysql_flexible_server.this.id
  log_analytics_workspace_id = azurerm_log_analytics_workspace.audit[0].id

  enabled_log {
    category = "MySqlAuditLogs"
  }
}

resource "azurerm_management_lock" "server" {
  count = local.delete_lock ? 1 : 0

  name       = "pf-mysql-no-delete"
  scope      = azurerm_mysql_flexible_server.this.id
  lock_level = "CanNotDelete"
  notes      = "A destroy deletes every site's data. Remove this lock on purpose first."
}
