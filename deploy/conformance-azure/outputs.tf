# Not secrets: ids that the lead sets as environment values in `conformance` (AZURE_CLIENT_ID, AZURE_TENANT_ID,
# AZURE_SUBSCRIPTION_ID). The repo is public: never paste them into a file.
output "client_id" {
  value = azuread_application.conformance.client_id
}

output "tenant_id" {
  value = data.azurerm_client_config.current.tenant_id
}

output "subscription_id" {
  value = var.subscription_id
}

output "assigned_server_ids" {
  value = sort(keys(azurerm_role_assignment.sprint_server))
}
