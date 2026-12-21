#!/usr/bin/env bash
# Verifies that the configured GitHub environment exists and has a
# required_reviewers protection rule with at least one reviewer.
#
# Because GitHub silently creates a missing or mistyped environment with no
# protection rules when a job references it, both version.yml (cut, before
# pushing any tag) and release.yml (claim, before approve is reached) run
# this check using actions: read.
#
# Usage: check-environment.sh <environment>
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=/dev/null
source "$here/../branch-refs.sh"

environment="${1:?the approval environment name is required}"
repository="${GITHUB_REPOSITORY:?the repository is required}"
encoded="$(jq --null-input --raw-output --arg name "$environment" '$name | @uri')"

if ! response="$(gh api --method GET "repos/$repository/environments/$encoded" 2>&1)"; then
  printf '%s\n' "$response" >&2
  case "$response" in
    *"HTTP 404"* | *"Not Found"*)
      release_notice error "GitHub environment '$environment' does not exist in $repository. Create '$environment' under Settings -> Environments with at least one required reviewer and administrator bypass disabled (can_admins_bypass: false) before releasing."
      ;;
    *)
      release_notice error "Could not verify GitHub environment '$environment' in $repository. See the GitHub API error above."
      ;;
  esac
  exit 1
fi

if ! jq --exit-status '
  type == "object" and
  ((.protection_rules // [])
    | any(type == "object" and .type == "required_reviewers" and ((.reviewers // []) | type == "array" and length > 0)))
' <<<"$response" >/dev/null 2>&1; then
  release_notice error "GitHub environment '$environment' in $repository has no required_reviewers protection rule with at least one reviewer. Add at least one required reviewer and disable administrator bypass (can_admins_bypass: false) under Settings -> Environments before releasing."
  exit 1
fi

echo "Verified GitHub environment '$environment' has required reviewers."
