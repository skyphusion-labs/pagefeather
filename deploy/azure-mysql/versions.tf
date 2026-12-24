terraform {
  required_version = ">= 1.11.0" # write-only arguments (1.11), ephemeral variables (1.10), R2 lock file (1.10)

  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "~> 4.0"
    }
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "~> 5.28"
    }
  }

  # State lives in an R2 bucket (proposed name: pf-azure-mysql-tfstate). The state holds no password
  # (a write-only argument), but it does hold names and ids, so the bucket is private and never shared with a site. The backend is
  # partial on purpose: the bucket, key and endpoint come from a backend config file that is NOT
  # committed. See README.md ("Init") and backend.hcl.example.
  backend "s3" {}
}

# Credentials come from the environment, never from a file in this directory:
#   ARM_SUBSCRIPTION_ID (the pay-as-you-go subscription), and an `az login` session or the
#   ARM_CLIENT_ID / ARM_CLIENT_SECRET / ARM_TENANT_ID of a service principal.
# Provider registration is off: the resource provider Microsoft.DBforMySQL must already be
# registered (README.md, "Before you start"). Terraform does not register it.
# The Cloudflare provider is here only for the public data source cloudflare_ip_ranges (the firewall list).
# That endpoint needs no token; CLOUDFLARE_API_TOKEN is not read for it (README.md, "Verification").
provider "cloudflare" {}

provider "azurerm" {
  features {
    # #4317: a destroyed audit log workspace is otherwise kept for 14 days, with its client addresses.
    log_analytics_workspace {
      permanently_delete_on_destroy = true
    }
  }
  resource_provider_registrations = "none"
}
