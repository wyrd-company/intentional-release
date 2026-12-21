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
# Usage: npm-directory.sh <folder> <version>
set -euo pipefail

folder="${1:?the folder of npm tarballs is required}"
version="${2:?the version of the npm packages is required}"

names="$(jq -er '.targets.npm.consumer_path.packages[]' .github/intentional/plan.json)"
packages='[]'
while IFS= read -r name; do
  file="${name#@}"
  file="${file/\//-}-$version.tgz"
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
done <<<"$names"
jq '{packages: .}' <<<"$packages" >"$folder/intentional-release-npm.json"
cat "$folder/intentional-release-npm.json"
