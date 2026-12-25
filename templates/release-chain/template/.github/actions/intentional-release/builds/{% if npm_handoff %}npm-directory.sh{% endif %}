#!/usr/bin/env bash
# Lists the npm packages a release publishes, beside their staged tarballs, for
# the actions of a target that follows npm. The packages are not on npm yet, so
# the action installs them from this folder and pins them by these digests.
# Writes intentional-release-npm.json:
#
#   {"packages": [{"name", "version", "file", "sha256", "integrity"}]}
#
# integrity is the SHA-512 digest as npm records it, sha512-<base64>.
#
# Usage: npm-directory.sh <folder>, with TARGETS and VERSIONS from describe
set -euo pipefail

folder="${1:?the folder of npm tarballs is required}"
rows="$(jq -c -L "$(dirname "${BASH_SOURCE[0]}")" --argjson targets "$TARGETS" --argjson versions "$VERSIONS" '
  include "npm-packages";
  npm_packages($targets; $versions)
' .github/intentional/plan.json)"
packages='[]'
while IFS=$'\t' read -r name version file; do
  if [[ ! -f "$folder/$file" ]]; then
    echo "::error::The npm package $name has no tarball $file."
    exit 1
  fi
  sha256="$(sha256sum <"$folder/$file")"
  integrity="sha512-$(openssl dgst -sha512 -binary "$folder/$file" | base64 -w0)"
  packages="$(jq --compact-output \
    --arg name "$name" \
    --arg version "$version" \
    --arg file "$file" \
    --arg sha256 "${sha256%% *}" \
    --arg integrity "$integrity" \
    '. + [{name: $name, version: $version, file: $file, sha256: $sha256, integrity: $integrity}]' \
    <<<"$packages")"
done < <(jq -r '.[] | [.name, .version, .file] | @tsv' <<<"$rows")
jq '{packages: .}' <<<"$packages" >"$folder/intentional-release-npm.json"
cat "$folder/intentional-release-npm.json"
