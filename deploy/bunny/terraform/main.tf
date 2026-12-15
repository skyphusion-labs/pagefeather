variable "site_name" {
  description = "Unique site name shared by Terraform and the Bunny deployment script."
  type        = string

  validation {
    condition     = can(regex("^pf-edge-[0-9a-f]{16}$", var.site_name))
    error_message = "Use pf-edge- followed by 16 lowercase hexadecimal characters."
  }
}

variable "storage_region" {
  description = "Bunny Storage region for the release artifacts and private uploads."
  type        = string
  default     = "NY"
}

resource "bunnynet_storage_zone" "assets" {
  name      = "${var.site_name}-assets"
  region    = var.storage_region
  zone_tier = "Standard"
}

resource "bunnynet_storage_zone" "media" {
  name      = "${var.site_name}-media"
  region    = var.storage_region
  zone_tier = "Standard"

  lifecycle {
    prevent_destroy = true
  }
}

resource "bunnynet_pullzone" "assets" {
  name                  = bunnynet_storage_zone.assets.name
  cache_expiration_time = 3600
  cache_errors          = false

  origin {
    type        = "StorageZone"
    storagezone = bunnynet_storage_zone.assets.id
  }

  routing {
    tier = "Standard"
  }
}

output "deployment" {
  description = "Resource identities used by the Pagefeather fixture deployment."
  value = {
    site_name     = var.site_name
    asset_id      = bunnynet_storage_zone.assets.id
    asset_zone_id = bunnynet_pullzone.assets.id
    media_id      = bunnynet_storage_zone.media.id
  }
}
