resource "upstash_redis_database" "object_cache" {
  count = var.enable_redis ? 1 : 0

  database_name  = "${var.site_name}-cache"
  region         = "global"
  primary_region = var.redis_primary_region
  tls            = true
  eviction       = true
  auto_scale     = false
}

locals {
  schedules = var.qstash == null ? {} : merge(
    { "wp-cron" = { path = "/_jobs/tick", cron = var.qstash.cron } },
    var.qstash.snapshot ? { snapshot = { path = "/_jobs/snapshot", cron = "17 7 * * *" } } : {},
  )
}

resource "upstash_qstash_schedule_v2" "jobs" {
  for_each = local.schedules

  destination  = "${var.qstash.origin}${each.value.path}"
  method       = "POST"
  content_type = "application/json"
  body         = jsonencode({ job = each.key })
  cron         = each.value.cron
  retries      = 1
}
