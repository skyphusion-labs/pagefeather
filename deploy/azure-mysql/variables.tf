variable "environment" {
  description = "The environment this server belongs to. One server per environment."
  type        = string

  validation {
    condition     = contains(["test", "prod"], var.environment)
    error_message = "environment must be test or prod."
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

variable "location" {
  description = "Azure region. eastus is next to the Worker placement aws:us-east-1 used by approach A sites."
  type        = string
  default     = "eastus"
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

# Network access (child B, #2304). Default: the public endpoint, with TLS required and a generated
# admin password, and a firewall that allows every address. Hyperdrive egress has no fixed IP range,
# so an IP allowlist cannot work. Child B (the ernst threat model) may change this shape, for example
# to a private path behind an Access tunnel. Keep it a variable until then: an empty list means no
# firewall rule is made, and the server then accepts no client at all on the public endpoint.
variable "firewall_rules" {
  description = "Firewall rules for the public endpoint: a map of rule name to start and end IPv4 address."
  type = map(object({
    start_ip_address = string
    end_ip_address   = string
  }))
  default = {
    allow-all = {
      start_ip_address = "0.0.0.0"
      end_ip_address   = "255.255.255.255"
    }
  }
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
  description = "Server-wide sql_mode. The default is the value deploy/onboard/onboard.mjs sets with az (AZURE_SQL_MODE_VALUE = WP_SQL_MODE): it drops the strict modes so WordPress zero dates work."
  type        = string
  default     = "ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION"
}

variable "tags" {
  description = "Tags on the resource group and the server."
  type        = map(string)
  default     = {}
}
