output "zone_id" {
  description = "Resolved Cloudflare zone ID for the custom domain."
  value       = data.cloudflare_zone.primary.zone_id
}

output "custom_domain_id" {
  description = "Cloudflare Workers Custom Domain identifier."
  value       = cloudflare_workers_custom_domain.service.id
}

output "custom_domain_hostname" {
  description = "Hostname routed to the approval service Worker."
  value       = cloudflare_workers_custom_domain.service.hostname
}

output "worker_service_name" {
  description = "Cloudflare Worker script name bound to the custom domain."
  value       = var.worker_service_name
}

output "secrets_store_id" {
  description = "Shared Cloudflare Secrets Store ID referenced by the Worker."
  value       = var.secrets_store_id
}
