#!/usr/bin/env bash
# Prints the version of one release unit that the checked-out commit's
# manifests carry, which is the version its build reports.
#
# Usage: version.sh RELEASE_UNIT
#
# intentional status reports the version of the unit's latest release tag.
# A version commit that is not tagged yet, such as the release pull
# request's, already carries the next version in its manifests, and status
# lists each of those committed projections as drift. Every committed
# projection must then carry the same version, or the build's version is
# unknown. Status lists injected projections as drift too, whose files hold
# a placeholder the build stamps; they say nothing of this version.
set -euo pipefail

if [[ $# -ne 1 ]]; then
  echo "::error::Usage: version.sh RELEASE_UNIT"
  exit 2
fi
unit="$1"
status="$(intentional status --json)"
current="$(jq -er --arg unit "$unit" '.release_units[] | select(.id == $unit) | .current' <<<"$status")" || {
  echo "::error::intentional status names no release unit $unit."
  exit 1
}
if ! jq -e --arg unit "$unit" 'any(.drift[]?; .release_unit == $unit)' <<<"$status" >/dev/null; then
  echo "$current"
  exit 0
fi
# The files of the unit's committed projections, as status names them: with
# no leading slash.
files="$(jq -ec --arg unit "$unit" '[.release_units[$unit].projections[]? | select(.mode == "committed") | .file | ltrimstr("/")]' .intentional/release-model.json)"
committed="$(jq -er 'length' <<<"$files")"
mapfile -t drifted < <(jq -r --arg unit "$unit" --argjson files "$files" '.drift[]? | select(.release_unit == $unit and ((.file | ltrimstr("/")) as $file | $files | index($file))) | .actual' <<<"$status")
if [[ ${#drifted[@]} -eq 0 ]]; then
  echo "$current"
  exit 0
fi
mapfile -t versions < <(printf '%s\n' "${drifted[@]}" | LC_ALL=C sort -u)
if [[ ${#versions[@]} -ne 1 || ${#drifted[@]} -ne $committed ]]; then
  echo "::error::The committed versions of $unit disagree: its latest release is $current, and its manifests carry $(printf '%s ' "${drifted[@]}")across ${#drifted[@]} of its $committed committed projections."
  exit 1
fi
echo "${versions[0]}"
