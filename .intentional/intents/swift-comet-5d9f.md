---
release-chain: major
---

The Homebrew tap push now authenticates with an Actions secret named FORMULAE_PUBLISH_KEY instead of HOMEBREW_TAP_DEPLOY_KEY. Before the next release, set FORMULAE_PUBLISH_KEY in the repository or share it from the organization; HOMEBREW_TAP_DEPLOY_KEY is no longer used.
