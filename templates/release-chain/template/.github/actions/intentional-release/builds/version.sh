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
# unknown.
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
mapfile -t drifted < <(jq -r --arg unit "$unit" '.drift[]? | select(.release_unit == $unit) | .actual' <<<"$status")
if [[ ${#drifted[@]} -eq 0 ]]; then
  echo "$current"
  exit 0
fi
committed="$(jq -er --arg unit "$unit" '[.release_units[$unit].projections[]? | select(.mode == "committed")] | length' .intentional/release-model.json)"
mapfile -t versions < <(printf '%s\n' "${drifted[@]}" | LC_ALL=C sort -u)
if [[ ${#versions[@]} -ne 1 || ${#drifted[@]} -ne $committed ]]; then
  echo "::error::The committed versions of $unit disagree: its latest release is $current, and its manifests carry $(printf '%s ' "${drifted[@]}")across ${#drifted[@]} of its $committed committed projections."
  exit 1
fi
echo "${versions[0]}"
