#!/usr/bin/env bash
# Shared by the claim and end jobs of the release's run on the standalone
# chain: the refs that keep one release in flight, and Git that sends
# GH_TOKEN to the repository server on its remote calls only.

# shellcheck source=/dev/null
source "$(dirname "${BASH_SOURCE[0]}")/../branch-refs.sh"

in_flight_mark_ref() {
  printf '%s\n' refs/heads/intentional-release/in-flight
}

# The claim of the release at the commit given, keyed by that commit, so every
# version tag of a release of several units names the same claim.
claim_ref() {
  printf '%s\n' "refs/intentional-release/claim/$1"
}

release_auth="$(printf 'x-access-token:%s' "${GH_TOKEN:?a token with contents write is required}" | base64 -w0)"
echo "::add-mask::$release_auth"
git_remote() {
  GIT_CONFIG_COUNT=1 \
    GIT_CONFIG_KEY_0="http.${GITHUB_SERVER_URL:-https://github.com}/.extraheader" \
    GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $release_auth" \
    git "$@"
}

summary() {
  printf '%s\n\n' "$1" >>"${GITHUB_STEP_SUMMARY:-/dev/null}"
  printf '%s\n' "$1"
}
