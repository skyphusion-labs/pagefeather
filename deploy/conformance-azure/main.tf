# The conformance principal (ca1216, #2759; MUSTs 12, 13, 30a). No secret and no certificate exist anywhere in
# this file: the app has no password and no key credential, and the ONE federated credential below is its only way in.

data "azurerm_client_config" "current" {}

locals {
  # Pin GitHub's immutable subject with the owner and repo IDs. A renamed repo or a repo re-created
  # under the same name cannot match this subject. Only the conformance environment can exchange it (MUST 12).
  # Read the repo's subject settings with gh api repos/skyphusion-labs/pagefeather/actions/oidc/customization/sub.
  oidc_subject  = "repo:skyphusion-labs@292604280/pagefeather@1444877808:environment:conformance"
  oidc_issuer   = "https://token.actions.githubusercontent.com"
  oidc_audience = "api://AzureADTokenExchange"
}

resource "azuread_application" "conformance" {
  display_name     = "pagefeather-conformance"
  sign_in_audience = "AzureADMyOrg"
  # No `password` block, no `key_credential`: an app registration with no way to log in by secret.
}

resource "azuread_application_federated_identity_credential" "conformance" {
  application_id = azuread_application.conformance.id
  display_name   = "pagefeather-conformance-environment"
  description    = "GitHub Actions OIDC, environment conformance only (ca1216 MUST 12)"
  issuer         = local.oidc_issuer
  subject        = local.oidc_subject
  audiences      = [local.oidc_audience]
}

resource "azuread_service_principal" "conformance" {
  client_id = azuread_application.conformance.client_id
}

# The role: read the server and manage its firewall rules. Nothing else (MUST 13).
resource "azurerm_role_definition" "firewall_rules" {
  name        = "pagefeather-conformance-firewall"
  scope       = "/subscriptions/${var.subscription_id}"
  description = "Read a flexible server; read, write and delete its firewall rules. Nothing else."

  permissions {
    actions = [
      "Microsoft.DBforMySQL/flexibleServers/read",
      "Microsoft.DBforMySQL/flexibleServers/firewallRules/read",
      "Microsoft.DBforMySQL/flexibleServers/firewallRules/write",
      "Microsoft.DBforMySQL/flexibleServers/firewallRules/delete",
    ]
    not_actions      = []
    data_actions     = []
    not_data_actions = []
  }

  # Assignable on the exact servers only: the definition cannot be assigned to the subscription or a group.
  assignable_scopes = var.server_ids
}

resource "azurerm_role_assignment" "sprint_server" {
  for_each           = toset(var.server_ids)
  scope              = each.value
  role_definition_id = azurerm_role_definition.firewall_rules.role_definition_resource_id
  principal_id       = azuread_service_principal.conformance.object_id
}
