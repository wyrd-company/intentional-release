---
release-chain: minor
---

On the standalone chain, carry each release in one run of release.yml: it claims the release, builds it once in build.yml with build provenance in a public repository, smoke tests and publishes each target in called workflows that check their files against the build's digests, and ends the release. Retry a failed release with Re-run failed jobs.
