#!/usr/bin/env bash
# Neither the adopter's package manager nor its node_modules supplies Wrangler.
set -euo pipefail
tools="$(mktemp -d "$RUNNER_TEMP/worker-tools.XXXXXXXX")"
cp "$(dirname "$0")"/{package.json,package-lock.json,build.mjs} "$tools/"
(cd "$tools" && npm ci --ignore-scripts --no-audit --no-fund)
echo "tools=$tools" >>"$GITHUB_OUTPUT"
