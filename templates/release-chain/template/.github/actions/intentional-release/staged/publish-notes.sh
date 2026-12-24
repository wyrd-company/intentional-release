#!/usr/bin/env bash
# Publishes the GitHub Release of a release that does not carry the
# github-release target: its notes, without the files the build staged on the
# draft. Those were for the smoke tests, deployments and publishers, which
# have all succeeded by now, so it deletes them and makes the draft public. It
# leaves a file of any other name, which a release hook or a person added. A
# GitHub Release that is already public, because an earlier attempt or a hook
# published it, only loses the staged files it still holds.
#
# Usage: publish-notes.sh <tag>
# PLAN holds the release's plan, and STAGED the build's staged files, as
# build.yml outputs them. GH_TOKEN holds a token with contents write.
set -euo pipefail

tag="${1:?the tag of the draft is required}"
repo="${GITHUB_REPOSITORY:?the repository is required}"

version="$(jq -er --arg tag "$tag" '.units[] | select(.tag == $tag) | .version' <<<"$PLAN")"
release="$(gh release view --repo "$repo" --json isDraft,assets -- "$tag")"
remove="$(jq -r --argjson staged "$STAGED" '
  [$staged.targets[].files[].name] as $names
  | .assets[].name | select(. as $name | $names | index($name))
' <<<"$release")"
while IFS= read -r name; do
  [[ -n "$name" ]] || continue
  gh release delete-asset --repo "$repo" --yes -- "$tag" "$name"
done <<<"$remove"
if [[ "$(jq -r .isDraft <<<"$release")" == false ]]; then
  echo "GitHub Release $tag is already public."
  exit 0
fi

prerelease=false
if [[ "${version%%+*}" == *-* ]]; then prerelease=true; fi
flags=(--verify-tag --draft=false --prerelease="$prerelease")

# GitHub's Latest label stays with the release unit that has it: this release
# takes the label only when it carries that unit, whose tags differ in nothing
# but their version. The first release published takes it.
if latest="$(gh release view --repo "$repo" --json tagName --jq .tagName)" &&
  ! jq -e --arg latest "$latest" '
    def unit: sub("[0-9]+[.][0-9]+[.][0-9]+.*"; "");
    any(.units[].tag; unit == ($latest | unit))
  ' <<<"$PLAN" >/dev/null; then
  flags+=(--latest=false)
fi
gh release edit --repo "$repo" "${flags[@]}" -- "$tag"
