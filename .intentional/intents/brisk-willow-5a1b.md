---
release-chain: major
service: minor
---

Add the ghcr publish target to build and push a candidate container image to ghcr.io, attest its build provenance on public repositories, smoke test it by digest, and tag that exact verified digest on publish without rebuilding; support ghcr targets in the approval service. With six built-in publishers, the maximum number of release hooks is now 41 (down from 42).
