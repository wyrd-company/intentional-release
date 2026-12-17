---
release-chain: major
---

The interview allows at most 42 release hooks for every repository, whatever its targets, and refuses a 43rd: a release's run can call at most 50 reusable workflows, and its build, smoke test, five publishers and announcement take eight of them. A repository with 43 or 44 hooks names fewer when it applies the template again.
