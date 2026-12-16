terraform {
  required_version = ">= 1.11.0"

  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "~> 4.0"
    }
    azuread = {
      source  = "hashicorp/azuread"
      version = "~> 3.0"
    }
  }

  # Partial backend, as deploy/azure-mysql: the bucket, key and endpoint come from an uncommitted backend.hcl
  # (backend.hcl.example). The state holds ids and names only. No secret exists in this module.
  backend "s3" {}
}

# Credentials come from the environment (an `az login` session or the Terraform principal), never from a file here.
# Provider registration is off: Microsoft.DBforMySQL must already be registered.
provider "azurerm" {
  features {}
  subscription_id                 = var.subscription_id
  resource_provider_registrations = "none"
}

provider "azuread" {}
