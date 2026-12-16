---
release-chain: minor
---

On the standalone chain, version.yml cuts a release after CI succeeds, or when the release before it ends, and starts its run: the release's tags, the in-flight mark intentional-release/in-flight and the run's cut record refs/intentional-release/cut/<run ID> land in one atomic push, and the start job dispatches release.yml at the release's tag with its plan, links the run and deletes the record. While a release is in flight, a cut tags nothing and names the release and its run; intents that merge meanwhile go into the next release.
