data "cloudflare_zone" "primary" {
  filter = {
    account = {
      id = var.cloudflare_account_id
    }
    name = var.cloudflare_zone_name
  }
}

resource "cloudflare_workers_custom_domain" "service" {
  account_id = var.cloudflare_account_id
  zone_id    = data.cloudflare_zone.primary.zone_id
  hostname   = var.custom_domain_hostname
  service    = var.worker_service_name
}
