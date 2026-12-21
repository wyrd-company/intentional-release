---
service: major
---

Replace the four legacy service-chain Workers and queue with the single approval-only intentional-release Worker serving POST /v1/approvals, POST /v1/approvals/abandon, and POST /webhooks/github with fail-closed account allowlist enforcement, request body size caps, OIDC workflow binding, write-ahead dispatch recovery, and Intentional Release check-run synchronization.
