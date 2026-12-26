variable "environment" {
  description = "The environment this server belongs to. test and prod are the two long-lived servers (one each). sprint is a short-lived server apart from both: it MUST set resource_group_name and server_name, and its names must not start with pf-mysql-, so it can never plan against the test or prod server."
  type        = string

  validation {
    condition     = contains(["test", "prod", "sprint"], var.environment)
    error_message = "environment must be test, prod or sprint."
  }

  validation {
    condition     = var.environment != "sprint" || (var.resource_group_name != null && var.server_name != null)
    error_message = "environment sprint needs resource_group_name and server_name: it has no derived names."
  }

  validation {
    condition     = var.environment != "sprint" || (!startswith(lower(coalesce(var.server_name, "x")), "pf-mysql-") && !startswith(lower(coalesce(var.resource_group_name, "x")), "rg-pf-mysql-"))
    error_message = "A sprint server must not use the pf-mysql- or rg-pf-mysql- prefix: those names belong to the test and prod servers."
  }
}

variable "name_suffix" {
  description = "Appended to the server name (pf-mysql-<environment><suffix>). The server name is a public DNS label, so it must be unique across Azure; set a suffix such as -a1 if the name is taken."
  type        = string
  default     = ""

  validation {
    condition     = can(regex("^(-[a-z0-9]+)*$", var.name_suffix)) && length(var.name_suffix) <= 20
    error_message = "name_suffix is empty, or lower case letters, digits and hyphens that start with a hyphen (20 characters at most)."
  }
}

variable "resource_group_name" {
  description = "Override the resource group name. null keeps the derived name rg-pf-mysql-<environment>. Set it (with server_name) to make a second server that is apart from the environment server, for example a sprint server."
  type        = string
  default     = null

  validation {
    condition     = var.resource_group_name == null || can(regex("^[A-Za-z0-9_().-]{0,89}[A-Za-z0-9_()-]$", coalesce(var.resource_group_name, "-")))
    error_message = "resource_group_name is 1 to 90 characters: letters, digits, underscore, hyphen, period and parentheses; it does not end in a period."
  }
}

variable "server_name" {
  description = "Override the server name. null keeps the derived name pf-mysql-<environment><name_suffix>. The name is a public DNS label (<name>.mysql.database.azure.com), so it must be unique across Azure. name_suffix is ignored when this is set, so the two cannot be set together."
  type        = string
  default     = null

  validation {
    condition     = var.server_name == null || can(regex("^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$", coalesce(var.server_name, "-")))
    error_message = "server_name is 3 to 63 characters: lower case letters, digits and hyphens, with no hyphen at the start or the end."
  }

  validation {
    condition     = var.server_name == null || var.name_suffix == ""
    error_message = "server_name and name_suffix cannot both be set: name_suffix only changes the derived name."
  }
}

variable "location" {
  description = "Azure region. eastus is next to the Worker placement aws:us-east-1 used by approach A sites."
  type        = string
  default     = "eastus"
}

variable "audit_log_events" {
  description = "#4317: null (the default) keeps the MySQL audit log off and makes no log resource. CONNECTION_V2 turns the log on for connects and disconnects only, with a Log Analytics workspace and a diagnostic setting in the server's own resource group. No other value is taken: the other event types record statement text, and a statement that makes a user holds its password."
  type        = string
  default     = null

  validation {
    condition     = var.audit_log_events == null || var.audit_log_events == "CONNECTION_V2"
    error_message = "audit_log_events must be null or CONNECTION_V2. Other event types record statement text."
  }
}

variable "sku_name" {
  description = "Compute SKU, in the azurerm form: B_Standard_B1ms, B_Standard_B2s (Burstable), GP_Standard_D2ds_v4 (General Purpose). High availability needs a GP or MO SKU."
  type        = string
}

variable "storage_gb" {
  description = "Provisioned storage in GiB (20 to 16384). Storage can grow and never shrink. Auto-grow is on."
  type        = number

  validation {
    condition     = var.storage_gb >= 20 && var.storage_gb <= 16384
    error_message = "storage_gb must be 20 to 16384."
  }
}

variable "io_scaling_enabled" {
  description = "Autoscale IOPS (billed per IO). Off by default, so the test and prod servers keep provisioned IOPS. The mr1214 sprint servers turn it on so a 100-user suite is not held to the IOPS of the storage size (Conrad 2026-12-15: size the servers properly)."
  type        = bool
  default     = false
}

variable "mysql_version" {
  description = "MySQL version. 8.0.21 is what the cf1209 conformance server ran (#2084) and what the v0.3.0 baseline ran."
  type        = string
  default     = "8.0.21"
}

variable "backup_retention_days" {
  description = "Days Azure keeps point-in-time backups (1 to 35)."
  type        = number

  validation {
    condition     = var.backup_retention_days >= 1 && var.backup_retention_days <= 35
    error_message = "backup_retention_days must be 1 to 35."
  }
}

variable "geo_redundant_backup" {
  description = "Copy backups to the paired region. It cannot be changed after the server exists."
  type        = bool
  default     = false
}

variable "ha_mode" {
  description = "High availability: Disabled, ZoneRedundant or SameZone. Anything but Disabled needs a General Purpose or Memory Optimized SKU and about doubles the compute and storage cost."
  type        = string
  default     = "Disabled"

  validation {
    condition     = contains(["Disabled", "ZoneRedundant", "SameZone"], var.ha_mode)
    error_message = "ha_mode must be Disabled, ZoneRedundant or SameZone."
  }
}

# Network access (child B, #2304, ernst threat model on #2300). The public endpoint, TLS required.
# By default the firewall admits only the published Cloudflare IPv4 ranges (Hyperdrive connects from
# them), read from the cloudflare_ip_ranges data source, never a hand list. That is noise control,
# not authentication: any Cloudflare customer sends from the same ranges. The operator's machine is
# NOT admitted: admin work adds one named rule with az and removes it (README.md, "Admin access").
# Never use the Azure rule 0.0.0.0 "allow Azure services": it admits other customers' subscriptions.
variable "firewall_open_all" {
  description = "true: one rule admits 0.0.0.0 to 255.255.255.255 (the cf1209 shape) instead of the Cloudflare ranges. Use it only if Hyperdrive fails under the allowlist on the test environment, and record the result."
  type        = bool
  default     = false
}

variable "firewall_cloudflare" {
  description = "Include Cloudflare's published Hyperdrive IPv4 ranges. Disable this for a server that has no Hyperdrive clients."
  type        = bool
  default     = true
}

variable "firewall_cloudflare_direct" {
  description = "Require a current Worker TCP egress feed alongside the standard Cloudflare ranges."
  type        = bool
  default     = false
  nullable    = false
}

variable "cloudflare_direct_ipv4_cidrs" {
  description = "Extra Worker TCP IPv4 ranges generated by edge_egress.py cloudflare-direct. firewall_direct_join says how they become rules."
  type        = set(string)
  default     = []
  nullable    = false

  validation {
    condition = var.firewall_cloudflare_direct ? (
      length(var.cloudflare_direct_ipv4_cidrs) > 0 && var.firewall_cloudflare && !var.firewall_open_all
    ) : length(var.cloudflare_direct_ipv4_cidrs) == 0
    error_message = "Direct MySQL needs firewall_cloudflare_direct, a nonempty direct feed, the standard Cloudflare ranges and firewall_open_all disabled."
  }

  validation {
    condition = alltrue([
      for prefix in var.cloudflare_direct_ipv4_cidrs : try(
        can(cidrnetmask(prefix))
        && can(regex("/(1[7-9]|2[0-4])$", prefix))
        && cidrhost(prefix, 0) == split("/", prefix)[0]
        && cidrhost(prefix, 0) != "0.0.0.0"
        && cidrhost(prefix, -1) != "255.255.255.255",
        false
      )
    ])
    error_message = "Use canonical Worker TCP IPv4 blocks from /17 to /24 without the first or last IPv4 address."
  }

  validation {
    condition     = try(sum(concat([0], [for prefix in var.cloudflare_direct_ipv4_cidrs : pow(2, 32 - tonumber(split("/", prefix)[1]))])) <= 262144, false)
    error_message = "The additional Worker TCP feed may cover at most 262144 IPv4 addresses."
  }
}

variable "firewall_direct_join" {
  description = "#4717: true joins direct ranges that touch or overlap into one rule (the same addresses, fewer rules). false keeps one rule for each range. A direct server must choose. A new server: true. A server that already has one rule for each range: apply with false first, then with true (README.md, \"Join the direct rules\")."
  type        = bool
  default     = null

  validation {
    condition     = !var.firewall_cloudflare_direct || var.firewall_direct_join != null
    error_message = "Set firewall_direct_join. A new server: true. A server that already has one rule for each direct range: apply with false once, then set true. To start with true there refuses needed addresses until the new rules exist."
  }
}

variable "bunny_ipv4_addresses" {
  description = "Exact published Bunny egress IPv4 addresses used by the site and its QStash delivery region. Each address adds one Azure firewall rule."
  type        = set(string)
  default     = []

  validation {
    condition = alltrue([
      for ip in var.bunny_ipv4_addresses : can(cidrnetmask("${ip}/32")) && ip != "0.0.0.0"
    ])
    error_message = "bunny_ipv4_addresses accepts exact IPv4 addresses and excludes Azure's 0.0.0.0 wildcard."
  }
  validation {
    condition     = !var.firewall_open_all || length(var.bunny_ipv4_addresses) == 0
    error_message = "Set firewall_open_all to false before configuring Bunny firewall rules."
  }
}

variable "bunny_ipv4_cidrs" {
  description = "Losslessly combined Bunny CDN IPv4 prefixes from the provider feed. Each prefix adds one Azure firewall rule."
  type        = set(string)
  default     = []

  validation {
    condition = alltrue([
      for prefix in var.bunny_ipv4_cidrs : try(
        cidrnetmask(prefix) != "0.0.0.0"
        && tonumber(split("/", prefix)[1]) >= 24
        && cidrhost(prefix, 0) == split("/", prefix)[0]
        && cidrhost(prefix, 0) != "0.0.0.0"
        && cidrhost(prefix, -1) != "255.255.255.255",
        false
      )
    ])
    error_message = "Use canonical IPv4 CIDRs from /24 to /32 and exclude 0.0.0.0 and 255.255.255.255."
  }
  validation {
    condition     = !var.firewall_open_all || length(var.bunny_ipv4_cidrs) == 0
    error_message = "Set firewall_open_all to false before configuring Bunny firewall ranges."
  }
}

variable "additional_firewall_ipv4" {
  description = "Extra individual IPv4 source addresses added to the firewall allowlist."
  type        = set(string)
  default     = []

  validation {
    condition = alltrue([
      for ip in var.additional_firewall_ipv4 :
      try(cidrnetmask("${ip}/32") == "255.255.255.255" && cidrhost("${ip}/32", 0) == ip, false)
      && !contains(["0.0.0.0", "255.255.255.255"], ip)
    ])
    error_message = "Use individual IPv4 addresses, excluding 0.0.0.0 and 255.255.255.255."
  }
}

variable "firewall_rule_limit" {
  description = "Azure allows 500 IP firewall rules per flexible server. The plan fails above this number, which keeps room for the temporary operator and box rules."
  type        = number
  default     = 480
}

variable "delete_lock" {
  description = "A CanNotDelete lock on the server. null means on for prod and off for test. A terraform destroy then fails until the lock is removed on purpose."
  type        = bool
  default     = null
}

# The admin password is NOT generated here. It is a write-only argument (azurerm 4.81
# administrator_password_wo), so it is never written to the state or the plan. The operator makes it,
# keeps it in a mode 600 file, and passes it as TF_VAR_admin_password. Rotate by changing the value
# and raising admin_password_version.
variable "admin_password" {
  description = "MySQL administrator password: 32 or more characters of A-Za-z0-9 and -_.~ (it goes into a mysql:// URL). Ephemeral and sensitive."
  type        = string
  sensitive   = true
  ephemeral   = true

  validation {
    condition     = length(var.admin_password) >= 32 && can(regex("^[A-Za-z0-9._~-]+$", var.admin_password))
    error_message = "admin_password is 32 or more characters of A-Za-z0-9 . _ ~ -."
  }
}

variable "admin_password_version" {
  description = "Raise this number to make Terraform send a new admin_password to Azure."
  type        = number
  default     = 1
}

variable "admin_login" {
  description = "MySQL administrator login."
  type        = string
  default     = "pfadmin"

  validation {
    condition     = can(regex("^[a-z][a-z0-9_]{2,31}$", var.admin_login)) && !contains(["admin", "administrator", "root", "guest", "azure_superuser"], var.admin_login)
    error_message = "admin_login is 3 to 32 characters, lower case, starts with a letter, and is not a reserved name."
  }
}

variable "sql_mode" {
  description = "Server-wide sql_mode. The default is the WordPress value (WP_SQL_MODE in deploy/provision/provider-caps.mjs): it drops the strict modes so WordPress zero dates work."
  type        = string
  default     = "ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION"
}

variable "max_connections" {
  description = "Server-wide max_connections. null (the default) keeps the server's own default (171 on B1ms) and makes no configuration resource. The sum of the site users' MAX_USER_CONNECTIONS plus the admin margin must stay under it (site_db.py checks that before it makes a user)."
  type        = number
  default     = null

  validation {
    condition     = var.max_connections == null || (var.max_connections >= 10 && var.max_connections == floor(var.max_connections))
    error_message = "max_connections must be null or a whole number of at least 10. Azure checks the SKU's own top (341 on B1ms, read with az mysql flexible-server parameter show -n max_connections)."
  }
}

variable "tags" {
  description = "Tags on the resource group and the server."
  type        = map(string)
  default     = {}
}
