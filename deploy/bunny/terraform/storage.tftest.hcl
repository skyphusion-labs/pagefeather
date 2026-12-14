mock_provider "bunnynet" {}

variables {
  site_name = "pf-edge-0123456789abcdef"
}

run "separate_public_assets_and_private_media" {
  command = plan

  assert {
    condition = (
      bunnynet_storage_zone.assets.name == "pf-edge-0123456789abcdef-assets" &&
      bunnynet_storage_zone.media.name == "pf-edge-0123456789abcdef-media" &&
      bunnynet_pullzone.assets.name == bunnynet_storage_zone.assets.name &&
      bunnynet_pullzone.assets.origin.type == "StorageZone"
    )
    error_message = "The only CDN origin must be the release asset Storage zone."
  }

  assert {
    condition     = bunnynet_pullzone.assets.cache_expiration_time == 3600 && !bunnynet_pullzone.assets.cache_errors
    error_message = "Release assets must use a one-hour CDN TTL without caching errors."
  }
}

run "reject_unexpected_site_name" {
  command = plan

  variables {
    site_name = "existing-site"
  }

  expect_failures = [var.site_name]
}
