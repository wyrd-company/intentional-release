---
release-chain: patch
---

Guard Homebrew formulas, GitHub Action major tags, GHCR tags, and Dev Container Feature tags against rollback when re-running older releases; disable artifact-metadata storage records on GHCR attestations; derive Cargo toolchain versions from the installed toolchain output and upgrade the shared Cargo pin to 1.101.0; align Homebrew unit validation and rehearsal guidance; and harden npm publishing and Cloudflare Wrangler workflows against ambient configuration and secret files.
