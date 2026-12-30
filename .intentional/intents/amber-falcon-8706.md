---
release-chain: major
---

Sign the Windows programs in the GitHub Release with Azure Artifact Signing (Trusted Signing). Set windows_signing to azure-trusted-signing. No certificate or key is stored, checksums and packages are made from the signed files, and every signature is checked on Windows before anything is published.
