---
release-chain: minor
---

Release npm launchers with platform packages. A custom npm build recipe can receive the GitHub Release's built files and put those exact programs in platform packages. The npm smoke test now always installs through the stand-in registry using npm and pnpm, and the old npm stand-in question is gone. The run reports any untested platform package and waits for npm to serve the platform packages before it publishes their launcher.
