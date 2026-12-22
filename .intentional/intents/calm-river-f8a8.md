---
release-chain: major
---

Add the devcontainer-feature publish target, which stages a Dev Container Feature and its collection metadata on ghcr.io, passes both digest-pinned references to your Feature smoke action, tags the verified Feature digest with the release version on publish, and moves floating tags and the collection metadata latest tag on stable releases when floating tags are enabled. With seven built-in publishers, the maximum number of release hooks is now 40 (down from 41). The ghcr and devcontainer-feature targets can also follow npm: the chain then packs the npm packages first, hands your build action the exact tarballs with their SHA-256 and SHA-512 digests, and publishes the image or Feature once npm serves the packages.
