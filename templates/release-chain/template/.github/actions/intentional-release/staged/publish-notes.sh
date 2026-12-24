#!/usr/bin/env bash
# Publishes the GitHub Release of a release that does not carry the
# github-release target: its notes, without the files the build staged on the
# draft. Those were for the smoke tests, deployments and publishers, which
# have all succeeded by now, so it deletes them and makes the draft public. It
# leaves a file that a release hook or a person added. A GitHub Release that
# is already public has nothing left to do, so a re-run can finish.
#
# Usage: publish-notes.sh <tag> [gh release edit flag...]
# PLAN holds the release's plan, and STAGED the build's staged files, as
# build.yml outputs them. GH_TOKEN holds a token with contents write.
set -euo pipefail

tag="${1:?the tag of the draft is required}"
shift
repo="${GITHUB_REPOSITORY:?the repository is required}"

version="$(jq -er --arg tag "$tag" '.units[] | select(.tag == $tag) | .version' <<<"$PLAN")"
release="$(gh release view --repo "$repo" --json isDraft,assets -- "$tag")"
if [[ "$(jq -r .isDraft <<<"$release")" == false ]]; then
  echo "GitHub Release $tag is already public."
  exit 0
fi

remove="$(jq -r --argjson staged "$STAGED" '
  [$staged.targets[].files[].name] as $names
  | .assets[].name | select(. as $name | $names | index($name))
' <<<"$release")"
while IFS= read -r name; do
  [[ -n "$name" ]] || continue
  gh release delete-asset --repo "$repo" --yes -- "$tag" "$name"
done <<<"$remove"

prerelease=false
if [[ "${version%%+*}" == *-* ]]; then prerelease=true; fi
gh release edit --repo "$repo" --verify-tag --draft=false --prerelease="$prerelease" "$@" -- "$tag"
