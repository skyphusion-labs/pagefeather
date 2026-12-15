variable "site_name" {
  description = "Site name shared with the Bunny deployment."
  type        = string

  validation {
    condition     = can(regex("^pf-edge-[0-9a-f]{16}$", var.site_name))
    error_message = "Use pf-edge- followed by 16 lowercase hexadecimal characters."
  }
}

variable "enable_redis" {
  description = "Create a Redis database for the site's disposable object cache."
  type        = bool
  default     = true
}

variable "redis_primary_region" {
  description = "Upstash AWS primary region closest to the Bunny site."
  type        = string
  default     = "us-east-1"

  validation {
    condition     = contains(["us-east-1", "us-west-1", "us-west-2", "eu-central-1", "eu-west-1", "sa-east-1", "ap-southeast-1", "ap-southeast-2"], var.redis_primary_region)
    error_message = "Use an Upstash AWS primary region."
  }
}

variable "qstash" {
  description = "Optional schedules for a Bunny site with its QStash receiver already configured."
  type = object({
    origin   = string
    backend  = string
    cron     = optional(string, "*/2 * * * *")
    snapshot = optional(bool, false)
  })
  default = null

  validation {
    condition = var.qstash == null ? true : (
      can(regex("^https://[a-z0-9-]+\\.bunny\\.run$", var.qstash.origin)) &&
      contains(["mysql", "sqlite"], var.qstash.backend) &&
      (!var.qstash.snapshot || var.qstash.backend == "sqlite")
    )
    error_message = "Use the HTTPS Bunny system origin without a path and select MySQL or SQLite. Snapshots require SQLite."
  }

  validation {
    condition     = var.qstash == null ? true : length(regexall("\\S+", var.qstash.cron)) == 5
    error_message = "Specify a five-field QStash cron expression."
  }
}
