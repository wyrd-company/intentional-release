---
release-chain: major
---

Add PyPI and NuGet publish targets with local reusable Trusted Publishing workflows (publish-pypi.yml and publish-nuget.yml), isolated local smoke tests, and a 13-slot reserved reusable-workflow budget (37 hooks without a deploy target, 36 with one).
