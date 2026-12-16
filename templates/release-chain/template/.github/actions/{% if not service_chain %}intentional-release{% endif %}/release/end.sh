#!/usr/bin/env bash
# The end job of the release's run on the standalone chain. Once every other
# job of the run has succeeded, it ends the release, in order:
#
# 1. It deletes the in-flight mark with a lease on the release's commit. A
#    mark already gone has nothing to delete, and a mark at another commit
#    belongs to another release, so it is left, with a warning.
# 2. It deletes the release's claim with a lease, when there is one.
# 3. It dispatches version.yml on the default branch, so the intents that
#    merged while the release was in flight are cut into the next release.
#
# A deletion GitHub refuses, or a dispatch that fails, fails the job, and
# re-running the run's failed jobs repeats it: each step finds an earlier
# attempt's work done and goes on.
#
# Runs in a checkout of the release's version tag, with GH_TOKEN holding a
# token with contents write and actions write.
#
# Usage: end.sh <release> <default branch>
set -euo pipefail

# shellcheck source=/dev/null
source "$(dirname "${BASH_SOURCE[0]}")/refs.sh"

release="${1:?the version tag of the release is required}"
default_branch="${2:?the default branch is required}"
commit="${GITHUB_SHA:?the release commit is required}"
repository="${GITHUB_REPOSITORY:?the repository is required}"
mark="$(in_flight_mark_ref)"
claim="$(claim_ref "$commit")"

at="$(remote_oid git_remote "$mark")"
if [[ -z "$at" ]]; then
  echo "${mark#refs/heads/} is already deleted."
elif [[ "$at" != "$commit" ]]; then
  release_notice warning "${mark#refs/heads/} points at $at, not at this release's commit $commit, so it marks another release, and this run leaves it."
elif output="$(git_remote push --force-with-lease="$mark:$commit" origin ":$mark" 2>&1)"; then
  printf '%s\n' "$output"
  echo "Deleted ${mark#refs/heads/}: the release $release is no longer in flight."
else
  printf '%s\n' "$output" >&2
  release_notice error "Could not delete ${mark#refs/heads/}, which marks the release $release in flight. If a GitHub rule refused it, allow GitHub Actions to delete intentional-release/in-flight in the branch rules and rulesets. Then re-run the failed jobs of this run."
  exit 1
fi

at="$(remote_oid git_remote "$claim")"
if [[ -n "$at" ]]; then
  if output="$(git_remote push --force-with-lease="$claim:$at" origin ":$claim" 2>&1)"; then
    printf '%s\n' "$output"
    echo "Deleted the release's claim, $claim."
  else
    printf '%s\n' "$output" >&2
    release_notice error "Could not delete the release's claim, $claim. It is a custom ref, which GitHub's branch list does not show. Re-run the failed jobs of this run, or delete it with git push origin :$claim."
    exit 1
  fi
fi

if ! dispatched="$(gh api --method POST "repos/$repository/actions/workflows/version.yml/dispatches" \
  -f ref="$default_branch" -F return_run_details=true)"; then
  release_notice error "Could not start version.yml on $default_branch to cut the next release. Re-run the failed jobs of this run."
  exit 1
fi
run_url="$(jq --raw-output '.html_url // empty' <<<"${dispatched:-null}" 2>/dev/null || true)"
summary "The release $release ended. Started version.yml on $default_branch to cut the intents that merged meanwhile${run_url:+: $run_url}."
