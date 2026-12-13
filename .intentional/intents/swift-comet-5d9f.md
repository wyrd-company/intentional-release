---
release-chain: major
---

The Homebrew tap push now authenticates with the organization secret FORMULAE_PUBLISH_KEY instead of a deploy key in each repository. Share that secret with the repository before its next release; the repository's own tap deploy key and HOMEBREW_TAP_DEPLOY_KEY secret are no longer used.
