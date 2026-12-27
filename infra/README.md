# Infrastructure (`infra/`)

This directory declares the Cloudflare resources owned solely by `intentional-release` (its staging and production Worker custom domains), while referencing shared account resources such as the Cloudflare Secrets Store as input variables.

## Backend and state isolation

Remote state uses Terraform's `azurerm` backend with Entra ID OIDC (`use_oidc = true`, `use_azuread_auth = true`) and dedicated per-environment Azure Blob Storage containers (`tfstate-intentional-release-staging` and `tfstate-intentional-release-production`), provisioned by `wyrd-company/.github`'s Terraform bootstrap script.

## Local validation

```sh
terraform -chdir=infra fmt -check -recursive
terraform -chdir=infra init -backend=false
terraform -chdir=infra validate
```

## Importing live custom domains

Before removing `routes` from `src/wrangler.json`, import each live custom domain into its environment state container and verify a zero-diff plan:

```sh
export TF_VAR_cloudflare_account_id="<account-id>"
terraform -chdir=infra init \
  -backend-config="resource_group_name=<rg>" \
  -backend-config="storage_account_name=<sa>" \
  -backend-config="container_name=tfstate-intentional-release-production" \
  -backend-config="key=terraform.tfstate"
terraform -chdir=infra import -var-file=production.tfvars \
  cloudflare_workers_custom_domain.service "<account-id>/<custom-domain-id>"
terraform -chdir=infra plan -var-file=production.tfvars -detailed-exitcode
```
