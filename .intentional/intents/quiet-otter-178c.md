---
release-chain: minor
---

Publish a GitHub Release for every completed release. When a release does not carry the github-release target, the chain now deletes the staged files from the draft and makes it public with its notes, once every publish target and release hook has succeeded. A release of several release units shows each one's notes under its own heading. GitHub's Latest label stays with the release unit that has it. The announcement action always receives the GitHub Release's address in release-url.
