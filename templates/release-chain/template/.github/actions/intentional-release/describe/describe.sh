#!/usr/bin/env bash
# Describes the release release.yml was started for, from Git alone, after
# `intentional verify` checks it: the release units it carries, the publish
# targets of the plan data whose release unit it carries, and the release
# notes of its first unit. Runs in a checkout of the release's version tag,
# with its tags and Intentional on PATH.
#
# Usage: describe.sh <release> <work directory>
#
# Writes these step outputs to $GITHUB_OUTPUT:
#   units    the release units it carries, as JSON, in the order of their ids
#   versions each release unit's version, as a JSON object keyed by its id
#   staging-tag  the tag of the draft GitHub Release
#   targets  the names of the publish targets it carries, as JSON
#   notes    a file holding the release notes of its first unit

set -euo pipefail

release="${1:?the version tag of the release is required}"
work="${2:?a work directory is required}"
plan_data=".github/intentional/plan.json"
model=".intentional/release-model.json"
mkdir -p "$work"
for file in "$plan_data" "$model"; do
  if [[ ! -f "$file" ]]; then
    echo "$file is missing at $release. Release from a commit that holds the release chain template's files." >&2
    exit 1
  fi
done

output() {
  local delimiter="ghadelimiter_$RANDOM$RANDOM$RANDOM"
  printf '%s<<%s\n%s\n%s\n' "$1" "$delimiter" "$2" "$delimiter" >>"${GITHUB_OUTPUT:-/dev/null}"
}

if ! tagged="$(git rev-parse --quiet --verify "refs/tags/$release^{commit}")"; then
  echo "$release is not a tag of this repository." >&2
  exit 1
fi
if [[ "$tagged" != "$(git rev-parse HEAD)" ]]; then
  echo "This run is at $(git rev-parse HEAD), not at $release ($tagged). Run it at the release's tag." >&2
  exit 1
fi

intentional verify "$release" --json >"$work/verify.json" || true
if ! jq --exit-status '.verified == true' "$work/verify.json" >/dev/null; then
  echo "intentional verify refuses $release:" >&2
  jq --raw-output '.diagnostics[]? | "  \(.code): \(.message)"' "$work/verify.json" >&2
  exit 1
fi

# Each of the release's tags carries a tag record that names its tag id and
# version. A release unit's primary tag names the unit.
units='[]'
while IFS= read -r tag; do
  record="$(git cat-file tag "refs/tags/$tag")"
  tag_id="$(sed -n 's/^tag-id: //p' <<<"$record")"
  version="$(sed -n 's/^version: //p' <<<"$record")"
  if [[ "$tag_id" =~ ^release-unit/(.+)/primary$ ]]; then
    units="$(jq --compact-output --arg id "${BASH_REMATCH[1]}" --arg version "$version" --arg tag "$tag" \
      '. + [{id: $id, version: $version, tag: $tag}] | sort_by(.id)' <<<"$units")"
  fi
done < <(jq --raw-output '.identity_tags[]' "$work/verify.json")

first="$(jq --raw-output '.[0].tag // empty' <<<"$units")"
if [[ "$first" != "$release" ]]; then
  echo "$release is not this release's version tag: that is the tag of its first release unit, ${first:-none}." >&2
  exit 1
fi

targets="$(jq --compact-output --argjson units "$units" \
  '($units | map(.id)) as $carried | [.targets | to_entries[] | select(.value.release_unit as $unit | $carried | index($unit)) | .key]' \
  "$plan_data")"

# The draft becomes the public release at the GitHub Release target's tag.
# With no GitHub Release target, the draft remains under the dispatch tag.
staging_tag="$(jq --raw-output --arg release "$release" --argjson units "$units" '
  .targets["github-release"].release_unit as $unit
  | ([$units[] | select(.id == $unit) | .tag] | first) // $release
' "$plan_data")"

# The release notes: the section of the first unit's changelog headed by its
# version.
first_unit="$(jq --raw-output '.[0].id' <<<"$units")"
first_version="$(jq --raw-output '.[0].version' <<<"$units")"
changelog="$(jq --raw-output --arg id "$first_unit" '.release_units[$id].changelog // empty' "$model")"
: >"$work/release-notes.md"
if [[ -n "$changelog" && -f "$changelog" ]]; then
  awk -v version="$first_version" '
    /^## / {
      if (found) exit
      heading = $0
      sub(/^## \[?/, "", heading)
      sub(/\]?([ \t].*)?$/, "", heading)
      if (heading == version) { found = 1; next }
    }
    found && (started || NF) { started = 1; print }
  ' "$changelog" >"$work/release-notes.md"
fi

versions="$(jq --compact-output 'map({key: .id, value: .version}) | from_entries' <<<"$units")"
echo "$release carries $(jq --raw-output 'map("\(.id) \(.version)") | join(", ")' <<<"$units"), and the publish targets $(jq --raw-output 'if length == 0 then "none" else join(", ") end' <<<"$targets")."
output units "$units"
output versions "$versions"
output staging-tag "$staging_tag"
output targets "$targets"
output notes "$work/release-notes.md"
