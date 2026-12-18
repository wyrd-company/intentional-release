---
release-chain: major
---

Every repository renders the standalone chain, and the interview asks no accountability level and no reach question: an answers document that names reaches_users, reaches_pipelines or reaches_accounts is refused, and an update drops them from the record. A repository an earlier version rendered on the service chain moves to the standalone chain in its next update, and the update's setup list gives the move in order: add release.yml as each crate's trusted publisher, disable version.yml, confirm by hand that the service chain has no release active or queued and no run of its workflows waiting, merge and remove any run-<hook>.yml and service-chain action the update leaves, set up the in-flight mark's branch rule and retention, add release.yml as each npm package's trusted publisher, enable version.yml again, and once the first release has published, uninstall the Intentional Release GitHub App and remove what only the service chain used.
