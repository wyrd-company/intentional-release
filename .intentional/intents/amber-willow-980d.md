---
release-chain: major
---

Deploy a Cloudflare Worker through ordered environments, verify each deployment and gate production with GitHub or service approval. Worker deployments reserve one reusable workflow slot, reducing the release hook limit from 40 to 39 when enabled.
