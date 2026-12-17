# Plan-only checks of the conformance principal (no credential, no network: both providers mocked).
# Run by deploy/conformance-azure/tests/tf-test.sh.

mock_provider "azurerm" {}
mock_provider "azuread" {}

variables {
  subscription_id = "11111111-2222-3333-4444-555555555555"
  server_ids = [
    "/subscriptions/11111111-2222-3333-4444-555555555555/resourceGroups/rg-sprint-a/providers/Microsoft.DBforMySQL/flexibleServers/mr1214p-mysql-1",
    "/subscriptions/11111111-2222-3333-4444-555555555555/resourceGroups/rg-sprint-b/providers/Microsoft.DBforMySQL/flexibleServers/mr1214w-mysql-1",
  ]
}

run "the_one_federated_credential_is_exact" {
  command = plan

  assert {
    condition     = azuread_application_federated_identity_credential.conformance.issuer == "https://token.actions.githubusercontent.com"
    error_message = "Issuer is the GitHub Actions OIDC issuer."
  }
  assert {
    condition     = azuread_application_federated_identity_credential.conformance.subject == "repo:skyphusion-labs@292604280/pagefeather@1444877808:environment:conformance"
    error_message = "Subject is exactly the immutable environment form for conformance (MUST 12)."
  }
  assert {
    condition     = azuread_application_federated_identity_credential.conformance.audiences == tolist(["api://AzureADTokenExchange"])
    error_message = "Audience is api://AzureADTokenExchange."
  }
}

run "role_holds_only_the_four_actions" {
  command = plan

  assert {
    condition = (
      toset(azurerm_role_definition.firewall_rules.permissions[0].actions) == toset([
        "Microsoft.DBforMySQL/flexibleServers/read",
        "Microsoft.DBforMySQL/flexibleServers/firewallRules/read",
        "Microsoft.DBforMySQL/flexibleServers/firewallRules/write",
        "Microsoft.DBforMySQL/flexibleServers/firewallRules/delete",
      ])
      && length(azurerm_role_definition.firewall_rules.permissions[0].actions) == 4
    )
    error_message = "The role has exactly the four actions (MUST 13)."
  }
  assert {
    condition = (
      length(azurerm_role_definition.firewall_rules.permissions[0].not_actions) == 0
      && length(azurerm_role_definition.firewall_rules.permissions[0].data_actions) == 0
      && length(azurerm_role_definition.firewall_rules.permissions[0].not_data_actions) == 0
    )
    error_message = "No not_actions or data actions."
  }
  assert {
    condition     = toset(azurerm_role_definition.firewall_rules.assignable_scopes) == toset(var.server_ids)
    error_message = "The role is assignable on the sprint servers only."
  }
}

run "one_assignment_per_server_by_exact_id" {
  command = plan

  assert {
    condition     = toset(keys(azurerm_role_assignment.sprint_server)) == toset(var.server_ids)
    error_message = "One assignment for each id in server_ids, scope equal to the id."
  }
}
