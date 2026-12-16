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

  # Allow list (ernst note 5): each id names one of the five sprint servers, in the subscription given by subscription_id.
  # A new sprint adds its server names here, in a PR. This is the third copy of the five names (the others: tests/conformance/round/kinds.py
  # and tests/conformance/broker/parallel.py); a new sprint changes all three.
  validation {
    condition = alltrue([
      for id in var.server_ids :
      contains(
        ["mr1214p-mysql-1", "mr1214p-mysql-2", "mr1214w-mysql-1", "mr1214w-mysql-2", "mr1214w-mysql-3"],
        lower(element(split("/", id), length(split("/", id)) - 1))
      )
    ])
    error_message = "Each server id must name one of the five sprint servers: mr1214p-mysql-1, mr1214p-mysql-2, mr1214w-mysql-1, mr1214w-mysql-2, mr1214w-mysql-3."
  }

  validation {
    condition = alltrue([
      for id in var.server_ids :
      startswith(lower(id), lower("/subscriptions/${var.subscription_id}/resourceGroups/"))
    ])
    error_message = "Each server id must be in the subscription given by subscription_id."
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
