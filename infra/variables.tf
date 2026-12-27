variable "environment" {
  description = "Deployment environment name (staging or production)."
  type        = string

  validation {
    condition     = contains(["staging", "production"], var.environment)
    error_message = "environment must be either staging or production."
  }
}

variable "cloudflare_account_id" {
  description = "Cloudflare account ID that hosts the intentional-release Worker."
  type        = string

  validation {
    condition     = length(trimspace(var.cloudflare_account_id)) > 0
    error_message = "cloudflare_account_id must not be empty."
  }
}

variable "cloudflare_zone_name" {
  description = "Cloudflare DNS zone name that owns the custom domain."
  type        = string
  default     = "intentional.foo"
}

variable "worker_service_name" {
  description = "Cloudflare Worker script name for this environment."
  type        = string
}

variable "custom_domain_hostname" {
  description = "Public custom domain routed to the Worker for this environment."
  type        = string
}

variable "secrets_store_id" {
  description = "Shared account-level Cloudflare Secrets Store ID referenced by the Worker."
  type        = string
  default     = "1002d15e68ed44b3aecd652c42d99752"
}
