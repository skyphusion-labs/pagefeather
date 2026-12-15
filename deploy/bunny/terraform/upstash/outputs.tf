output "site_name" {
  description = "The Bunny site name expected by the fixture installer."
  value       = var.site_name
}

output "redis_database_id" {
  description = "The cache database ID, or null when Redis is disabled."
  value       = one(upstash_redis_database.object_cache[*].database_id)
}

output "redis_environment" {
  description = "Copy these runtime settings to the Bunny Edge Script as secrets."
  sensitive   = true
  value = var.enable_redis ? {
    UPSTASH_REDIS_REST_URL   = "https://${trimprefix(upstash_redis_database.object_cache[0].endpoint, "https://")}"
    UPSTASH_REDIS_REST_TOKEN = upstash_redis_database.object_cache[0].rest_token
  } : null
}

output "qstash_schedule_ids" {
  description = "The Terraform-owned schedule IDs by Bunny job name."
  value       = { for job, schedule in upstash_qstash_schedule_v2.jobs : job => schedule.schedule_id }
}
