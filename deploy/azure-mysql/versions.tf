terraform {
  required_version = ">= 1.5.0"

  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "~> 4.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.6"
    }
  }

  # State lives in an R2 bucket (proposed name: pf-azure-mysql-tfstate). The state HOLDS THE ADMIN
  # PASSWORD in clear text, so the bucket is private and never shared with a site. The backend is
  # partial on purpose: the bucket, key and endpoint come from a backend config file that is NOT
  # committed. See README.md ("Init") and backend.hcl.example.
  backend "s3" {}
}

# Credentials come from the environment, never from a file in this directory:
#   ARM_SUBSCRIPTION_ID (the pay-as-you-go subscription), and an `az login` session or the
#   ARM_CLIENT_ID / ARM_CLIENT_SECRET / ARM_TENANT_ID of a service principal.
# Provider registration is off: the resource provider Microsoft.DBforMySQL must already be
# registered (README.md, "Before you start"). Terraform does not register it.
provider "azurerm" {
  features {}
  resource_provider_registrations = "none"
}
