variable "name" {
  description = "Name of the disposable FastEdge app."
  type        = string

  validation {
    condition     = can(regex("^pagefeather-wasi-[a-f0-9]{12}$", var.name))
    error_message = "Use pagefeather-wasi- followed by 12 lowercase hexadecimal digits."
  }
}

variable "artifact" {
  description = "Path to the built WASI HTTP component."
  type        = string
}

variable "environment" {
  description = "Non-secret FastEdge environment variables."
  type        = map(string)
  default     = {}
}

variable "secret_ids" {
  description = "Existing FastEdge Secrets Manager IDs to bind by name."
  type        = map(number)
  default     = {}
}

resource "terraform_data" "artifact" {
  triggers_replace = filesha256(var.artifact)
}

resource "gcore_fastedge_binary" "runtime" {
  filename = abspath(var.artifact)

  lifecycle {
    create_before_destroy = true
    replace_triggered_by  = [terraform_data.artifact]
  }
}

resource "gcore_fastedge_app" "site" {
  name    = var.name
  binary  = gcore_fastedge_binary.runtime.id
  status  = "enabled"
  env     = var.environment
  secrets = var.secret_ids
}

output "app_id" {
  value = gcore_fastedge_app.site.id
}

output "binary_id" {
  value = gcore_fastedge_binary.runtime.id
}

output "artifact_sha256" {
  value = filesha256(var.artifact)
}
