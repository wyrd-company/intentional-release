---
release-chain: minor
---

A release chain that publishes to Homebrew now rehearses the formula on pull requests and weekly: it writes the formula from the rehearsal's own archives, then installs and tests it with brew on the runners the release's smoke test uses, so a broken formula fails before a release publishes it. A formula that downloads from outside the GitHub Release is written but not installed or tested.
