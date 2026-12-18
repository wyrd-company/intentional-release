---
release-chain: minor
---

On the standalone chain, publish to npm and crates.io in the release's run: build.yml stages the npm tarballs and crates, smoke.yml tests them, and publish-npm.yml and publish-crates-io.yml publish them through trusted publishers that name release.yml. Each registry's publish ends only once the registry serves the version with the staged bytes, read every five seconds for up to ten minutes, so release hooks, the announcement and the end of the release can install what was published. Crates publish in dependency order, each served before the next. Re-run failed jobs never publishes a version twice: a version the registry lists with the staged bytes, or refuses as already published, counts as published.
