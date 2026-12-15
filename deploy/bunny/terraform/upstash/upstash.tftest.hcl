mock_provider "upstash" {}

variables {
  site_name = "pf-edge-0123456789abcdef"
}

run "redis_without_schedules" {
  command = apply

  override_resource {
    target = upstash_redis_database.object_cache[0]
    values = {
      endpoint   = "example.upstash.io"
      rest_token = "test-redis-rest-token"
    }
  }

  assert {
    condition = (
      upstash_redis_database.object_cache[0].database_name == "pf-edge-0123456789abcdef-cache" &&
      upstash_redis_database.object_cache[0].tls &&
      upstash_redis_database.object_cache[0].eviction &&
      !upstash_redis_database.object_cache[0].auto_scale &&
      output.redis_environment.UPSTASH_REDIS_REST_URL == "https://example.upstash.io" &&
      length(output.qstash_schedule_ids) == 0
    )
    error_message = "Redis should use the cache-only configuration and export the runtime URL without enabling QStash."
  }
}

run "qstash_sqlite" {
  command = plan

  variables {
    enable_redis = false
    qstash = {
      origin   = "https://fixture.bunny.run"
      backend  = "sqlite"
      snapshot = true
    }
  }

  assert {
    condition = (
      output.redis_environment == null &&
      upstash_qstash_schedule_v2.jobs["wp-cron"].destination == "https://fixture.bunny.run/_jobs/tick" &&
      upstash_qstash_schedule_v2.jobs["wp-cron"].method == "POST" &&
      upstash_qstash_schedule_v2.jobs["wp-cron"].cron == "*/2 * * * *" &&
      jsondecode(upstash_qstash_schedule_v2.jobs["wp-cron"].body).job == "wp-cron" &&
      upstash_qstash_schedule_v2.jobs["snapshot"].destination == "https://fixture.bunny.run/_jobs/snapshot" &&
      jsondecode(upstash_qstash_schedule_v2.jobs["snapshot"].body).job == "snapshot"
    )
    error_message = "The QStash jobs must send the expected JSON and request paths without requiring Redis."
  }
}

run "mysql_tick_without_snapshot" {
  command = plan

  variables {
    qstash = {
      origin  = "https://fixture.bunny.run"
      backend = "mysql"
    }
  }

  assert {
    condition     = toset(keys(upstash_qstash_schedule_v2.jobs)) == toset(["wp-cron"])
    error_message = "A MySQL site gets the tick only."
  }
}

run "reject_mysql_snapshot" {
  command = plan

  variables {
    qstash = {
      origin   = "https://fixture.bunny.run"
      backend  = "mysql"
      snapshot = true
    }
  }

  expect_failures = [var.qstash]
}
