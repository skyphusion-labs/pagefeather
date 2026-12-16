variable "subscription_id" {
  description = "The Azure subscription that holds the sprint servers. Used for the role definition scope only. Never an assignment scope."
  type        = string

  validation {
    condition     = can(regex("^[0-9a-fA-F]{8}-([0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$", var.subscription_id))
    error_message = "subscription_id is a GUID."
  }
}

variable "server_ids" {
  description = "Exact resource ids of the sprint MySQL flexible servers the conformance principal may manage firewall rules on. One role assignment each. Refused: a subscription or group scope, anything under rg-pf-mysql-test or wpref-rg, any server named pf-mysql-test (MUST 13, 30a)."
  type        = list(string)

  validation {
    condition     = length(var.server_ids) > 0
    error_message = "server_ids needs at least one sprint server id."
  }

  validation {
    condition = alltrue([
      for id in var.server_ids :
      can(regex("^/subscriptions/[0-9a-fA-F-]{36}/resourceGroups/[A-Za-z0-9_().-]+/providers/Microsoft\\.DBforMySQL/flexibleServers/[A-Za-z0-9-]+$", id))
    ])
    error_message = "Each server id is a full flexibleServers resource id (/subscriptions/<id>/resourceGroups/<rg>/providers/Microsoft.DBforMySQL/flexibleServers/<name>). A subscription or resource group scope is refused."
  }

  validation {
    condition = alltrue([
      for id in var.server_ids :
      !can(regex("(?i)/resourceGroups/(rg-pf-mysql-test|wpref-rg)/", id))
    ])
    error_message = "A server id under rg-pf-mysql-test or wpref-rg is refused: those groups hold the live database."
  }

  validation {
    condition = alltrue([
      for id in var.server_ids :
      !can(regex("(?i)/flexibleServers/pf-mysql-test$", id))
    ])
    error_message = "The server pf-mysql-test is refused: it is the live database."
  }

  validation {
    condition = alltrue([
      for id in var.server_ids :
      !can(regex("(?i)(/resourceGroups/rg-pf-mysql-|/flexibleServers/pf-mysql-)", id))
    ])
    error_message = "The pf-mysql- and rg-pf-mysql- prefixes belong to the test and prod servers, and are refused for a sprint server."
  }
}
