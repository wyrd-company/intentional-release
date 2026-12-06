#!/usr/bin/env bash
# Download named assets from the one staged GitHub Release at this tag.
# A draft is visible only to a token with push access. The caller supplies
# that token in GH_TOKEN and hands only the downloaded bytes to publishers.
set -euo pipefail

tag="${1:?release tag is required}"
directory="${2:?destination directory is required}"
shift 2
if [[ "$#" -eq 0 ]]; then
  echo "At least one staged asset name is required." >&2
  exit 1
fi

repo="repos/${GITHUB_REPOSITORY:?repository is required}"
release_id="$(gh api --paginate "$repo/releases?per_page=100" | jq -es --arg tag "$tag" '
  [.[][] | select(.tag_name == $tag)]
  | if length == 1 then .[0].id else error("expected exactly one release for " + $tag) end
')"
assets="$(gh api --paginate "$repo/releases/$release_id/assets?per_page=100" | jq -ec -s 'add')"
mkdir -p -- "$directory"
for name in "$@"; do
  if [[ "$name" == . || "$name" == .. || "$name" == *[/\\]* || "$name" =~ [[:space:][:cntrl:]] ]]; then
    echo "Invalid staged asset name." >&2
    exit 1
  fi
  asset="$(jq -ce --arg name "$name" '
    [.[] | select(.name == $name and .state == "uploaded")]
    | if length == 1 then .[0] else error("expected exactly one uploaded asset named " + $name) end
  ' <<<"$assets")"
  id="$(jq -er '.id' <<<"$asset")"
  digest="$(jq -r '.digest // ""' <<<"$asset")"
  gh api -H 'Accept: application/octet-stream' "$repo/releases/assets/$id" >"$directory/$name"
  if [[ -n "$digest" ]]; then
    hash="$(sha256sum <"$directory/$name")"
    if [[ "$digest" != "sha256:${hash%% *}" ]]; then
      echo "GitHub Release asset $name differs from the digest GitHub recorded." >&2
      exit 1
    fi
  fi
done
