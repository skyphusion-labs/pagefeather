variable "run_name" {
  description = "Unique, short name for this disposable pair."
  type        = string

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{2,20}$", var.run_name))
    error_message = "Use 3 to 21 lowercase letters, digits, or hyphens, starting with a letter."
  }
}

variable "region" {
  description = "Vultr region for both VPSes. Check plan availability there before apply."
  type        = string
  default     = "lax"
}

variable "plan" {
  description = "The same Vultr plan is used for both VPSes."
  type        = string
  default     = "vc2-2c-4gb"
}

variable "linux_os_id" {
  description = "Vultr Ubuntu 24.04 LTS x64 OS ID, checked against /v2/os before apply."
  type        = number
  default     = 2284
}

variable "freebsd_os_id" {
  description = "Vultr FreeBSD 14 x64 OS ID, checked against /v2/os before apply."
  type        = number
  default     = 2212
}
