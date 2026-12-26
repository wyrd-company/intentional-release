---
release-chain: patch
---

The release now fails when an AUR package's install script fails. pacman reports success in that case, so the check after publication used to pass.
