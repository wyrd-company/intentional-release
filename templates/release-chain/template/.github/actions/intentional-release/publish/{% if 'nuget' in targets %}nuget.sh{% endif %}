#!/usr/bin/env bash
# The NuGet publisher helper of the release's run on the standalone chain, as
# publish-nuget.yml runs it.
#
# nuget.sh check <staged-dir> <plan-dir>
#   Discovers PackageBaseAddress/3.0.0 from consumer_path.registry and checks
#   every declared package in order before signing in. If a version is already
#   listed on v3-flatcontainer, downloads the served .nupkg and compares all
#   uncompressed ZIP entries excluding .signature.p7s against the staged .nupkg:
#   identical skips re-pushing that .nupkg; any difference fails closed.
#   Writes nupkgs.txt and snupkgs.txt into <plan-dir> and has-pushes to
#   $GITHUB_OUTPUT.
#
# nuget.sh publish <staged-dir> <plan-dir>
#   Pushes planned .nupkg files (--no-symbols --skip-duplicate) and .snupkg
#   files (without --skip-duplicate, retrying HTTP 409 pending-validation
#   conflicts boundedly up to SNUPKG_WAIT_SECONDS every SNUPKG_POLL_SECONDS)
#   against consumer_path.registry (V3 service index).
#
# nuget.sh served <staged-dir>
#   Polls v3-flatcontainer within WAIT_SECONDS every POLL_SECONDS until every
#   declared package lists the version and downloads cleanly, runs
#   `dotnet nuget verify --all`, and compares every uncompressed ZIP entry
#   excluding .signature.p7s against the staged .nupkg.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=/dev/null
source "$here/registry-wait.sh"

command="${1:?check, publish or served is required}"
: "${VERSION:?the version of the NuGet packages is required}"
plan="$(jq -ec '.targets.nuget | select(.kind == "nuget") | .consumer_path' .github/intentional/plan.json)"
registry="$(jq -er '.registry' <<<"$plan")"
mapfile -t packages < <(jq -er '.packages[]' <<<"$plan")
dotnet_bin="${DOTNET_BIN:-dotnet}"
nuget_helper="$here/../builds/nuget.py"

norm_version="$(python3 "$nuget_helper" normalize-version "$VERSION")"
version_lower="${norm_version,,}"

find_staged_file() {
  local dir="$1" package="$2" ext="$3"
  local expected_lower="${package,,}.${version_lower}.${ext}"
  local f base
  shopt -s nullglob
  for f in "$dir"/*."$ext"; do
    base="$(basename -- "$f")"
    if [[ "${base,,}" == "$expected_lower" ]]; then
      echo "$f"
      return 0
    fi
  done
  return 1
}

extract_flat_container() {
  jq -er '
    [.resources[]?
     | select(
         (."@type" | type == "string" and . == "PackageBaseAddress/3.0.0")
         or (."@type" | type == "array" and index("PackageBaseAddress/3.0.0") != null)
       )
     | ."@id"] | first // empty | rtrimstr("/")
  ' "$1"
}

extract_symbol_publish() {
  jq -er '
    [.resources[]?
     | select(
         (."@type" | type == "string" and . == "SymbolPackagePublish/4.9.0")
         or (."@type" | type == "array" and index("SymbolPackagePublish/4.9.0") != null)
       )
     | ."@id"] | first // empty
  ' "$1"
}

discover_flat_container_once() {
  local index_doc="$1" status base
  read_once status "$registry" "$index_doc" --location --retry 3 --max-time 60
  if [[ "$status" != 200 ]]; then
    echo "::error::NuGet V3 service index $registry $(answered "$status"). Re-run the failed jobs of the release's run."
    exit 1
  fi
  if ! base="$(extract_flat_container "$index_doc")" || [[ -z "$base" ]]; then
    echo "::error::NuGet V3 service index $registry did not advertise PackageBaseAddress/3.0.0."
    exit 1
  fi
  echo "$base"
}

check() {
  local staged_dir="${1:?the folder of staged NuGet files is required}"
  local plan_dir="${2:?the push plan directory is required}"

  rm -rf -- "$plan_dir"
  mkdir -p -- "$plan_dir"
  : >"$plan_dir/nupkgs.txt"
  : >"$plan_dir/snupkgs.txt"

  local work flat_container
  work="$(mktemp -d)"
  trap 'rm -rf -- "${work:-}"; trap - RETURN' RETURN
  flat_container="$(discover_flat_container_once "$work/service-index.json")"

  local pkg id_lower staged_nupkg staged_snupkg status idx_doc dl_nupkg dl_status pushes=0
  for pkg in "${packages[@]}"; do
    id_lower="${pkg,,}"
    if ! staged_nupkg="$(find_staged_file "$staged_dir" "$pkg" nupkg)"; then
      echo "::error::Missing staged .nupkg for declared NuGet package $pkg at version $norm_version."
      exit 1
    fi

    idx_doc="$work/$id_lower-index.json"
    read_once status "$flat_container/$id_lower/index.json" "$idx_doc" --location --retry 3 --max-time 60
    case "$status" in
      200)
        if jq -e --arg v "$version_lower" '(.versions // []) | map(ascii_downcase) | index($v) != null' "$idx_doc" >/dev/null; then
          dl_nupkg="$work/$id_lower-$version_lower.nupkg"
          read_once dl_status "$flat_container/$id_lower/$version_lower/$id_lower.$version_lower.nupkg" "$dl_nupkg" --location --retry 3 --max-time 60
          if [[ "$dl_status" != 200 ]]; then
            echo "::error::NuGet lists $pkg $norm_version, but downloading $id_lower.$version_lower.nupkg $(answered "$dl_status"). Re-run the failed jobs of the release's run."
            exit 1
          fi
          python3 "$nuget_helper" compare-entries "$staged_nupkg" "$dl_nupkg"
          echo "$pkg $norm_version is already served on NuGet with matching package entries, so the .nupkg is not pushed again."
        else
          echo "$staged_nupkg" >>"$plan_dir/nupkgs.txt"
          pushes=$((pushes + 1))
        fi
        ;;
      404)
        echo "$staged_nupkg" >>"$plan_dir/nupkgs.txt"
        pushes=$((pushes + 1))
        ;;
      *)
        echo "::error::NuGet flat-container index for $pkg $(answered "$status"), so the job cannot tell whether $pkg $norm_version is published. Re-run the failed jobs of the release's run."
        exit 1
        ;;
    esac

    if staged_snupkg="$(find_staged_file "$staged_dir" "$pkg" snupkg)"; then
      echo "$staged_snupkg" >>"$plan_dir/snupkgs.txt"
      pushes=$((pushes + 1))
    fi
  done

  local has_pushes=false
  if ((pushes > 0)); then
    has_pushes=true
  fi
  echo "Planned $pushes NuGet push(es) for version $norm_version."
  if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
    echo "has-pushes=$has_pushes" >>"$GITHUB_OUTPUT"
  fi
}

format_ms_as_seconds() {
  local ms="$1"
  printf '%d.%03d' $((ms / 1000)) $((ms % 1000))
}

push_snupkg_with_retry() {
  local snupkg="$1"
  local snupkg_wait="${SNUPKG_WAIT_SECONDS:-300}"
  local snupkg_poll="${SNUPKG_POLL_SECONDS:-15}"
  local snupkg_name work index_doc out_file deadline_ms now_ms rem_ms rem_sec
  local idx_status symbol_url status escaped_key elapsed_sec
  snupkg_name="$(basename -- "$snupkg")"
  deadline_ms=$(($(date +%s%3N) + snupkg_wait * 1000))
  work="$(mktemp -d)"
  trap 'rm -rf -- "${work:-}"; trap - RETURN' RETURN
  index_doc="$work/service-index.json"
  out_file="$work/response.txt"

  now_ms="$(date +%s%3N)"
  rem_ms=$((deadline_ms - now_ms))
  if ((rem_ms <= 0)); then
    echo "::error::NuGet symbol push for $snupkg_name exceeded the ${snupkg_wait}s retry deadline before discovering SymbolPackagePublish/4.9.0."
    return 1
  fi
  rem_sec="$(format_ms_as_seconds "$rem_ms")"
  read_once idx_status "$registry" "$index_doc" --location --max-time "$rem_sec"
  if [[ "$idx_status" != 200 ]]; then
    echo "::error::NuGet V3 service index $registry $(answered "$idx_status") while discovering SymbolPackagePublish/4.9.0 for $snupkg_name."
    return 1
  fi
  if ! symbol_url="$(extract_symbol_publish "$index_doc")" || [[ -z "$symbol_url" ]]; then
    echo "::error::NuGet V3 service index $registry did not advertise SymbolPackagePublish/4.9.0 for $snupkg_name."
    return 1
  fi

  escaped_key="${NUGET_API_KEY//\\/\\\\}"
  escaped_key="${escaped_key//\"/\\\"}"

  while :; do
    now_ms="$(date +%s%3N)"
    rem_ms=$((deadline_ms - now_ms))
    if ((rem_ms <= 0)); then
      echo "::error::NuGet symbol push for $snupkg_name (version $norm_version) exceeded the ${snupkg_wait}s retry deadline."
      return 1
    fi
    rem_sec="$(format_ms_as_seconds "$rem_ms")"

    : >"$out_file"
    status="$(
      printf 'header = "X-NuGet-ApiKey: %s"\n' "$escaped_key" |
        curl -sS -X PUT \
          -H "X-NuGet-Protocol-Version: 4.1.0" \
          --config - \
          -F "package=@${snupkg};filename=${snupkg_name};type=application/octet-stream" \
          --max-time "$rem_sec" \
          --output "$out_file" \
          --write-out '%{http_code}' \
          "$symbol_url" || true
    )"
    if [[ -s "$out_file" ]]; then
      cat "$out_file"
      echo
    fi

    case "$status" in
      201)
        echo "NuGet accepted symbol package $snupkg_name (HTTP 201 Created)."
        return 0
        ;;
      202)
        echo "::error::NuGet symbol push for $snupkg_name returned HTTP 202 Accepted instead of HTTP 201 Created; refusing to treat unconfirmed symbol upload as accepted."
        return 1
        ;;
      409)
        now_ms="$(date +%s%3N)"
        rem_ms=$((deadline_ms - now_ms))
        if ((rem_ms > snupkg_poll * 1000)); then
          elapsed_sec=$(((snupkg_wait * 1000 - rem_ms) / 1000))
          echo "NuGet returned HTTP 409 Conflict for $snupkg_name (likely pending symbol validation); retrying in ${snupkg_poll}s (${elapsed_sec}s/${snupkg_wait}s elapsed)."
          sleep "$snupkg_poll"
          continue
        fi
        echo "::error::NuGet symbol push for $snupkg_name (version $norm_version) remained in HTTP 409 Conflict (pending symbol validation) after ${snupkg_wait} seconds. Inspect NuGet.org and re-run failed jobs once validation clears."
        return 1
        ;;
      *)
        echo "::error::NuGet symbol push for $snupkg_name to $symbol_url failed ($(answered "$status")) within the ${snupkg_wait}s budget."
        return 1
        ;;
    esac
  done
}

publish() {
  local _staged_dir="${1:?the folder of staged NuGet files is required}"
  local plan_dir="${2:?the push plan directory is required}"
  : "${NUGET_API_KEY:?NUGET_API_KEY from NuGet/login is required}"

  local file
  while IFS= read -r file; do
    [[ -n "$file" ]] || continue
    echo "Pushing $(basename -- "$file") to $registry..."
    "$dotnet_bin" nuget push "$file" \
      --api-key "$NUGET_API_KEY" \
      --source "$registry" \
      --no-symbols \
      --skip-duplicate
  done <"$plan_dir/nupkgs.txt"

  while IFS= read -r file; do
    [[ -n "$file" ]] || continue
    echo "Pushing symbol package $(basename -- "$file") to $registry..."
    push_snupkg_with_retry "$file"
  done <"$plan_dir/snupkgs.txt"
}

served() {
  local staged_dir="${1:?the folder of staged NuGet files is required}"
  : "${STAGED:?the staged files, as build.yml outputs them, are required}"

  local work index_doc flat_container status
  work="$(mktemp -d)"
  trap 'rm -rf -- "${work:-}"; trap - RETURN' RETURN
  index_doc="$work/service-index.json"

  while :; do
    fetch status "$registry" "$index_doc"
    if [[ "$status" == 200 ]]; then
      if flat_container="$(extract_flat_container "$index_doc")" && [[ -n "$flat_container" ]]; then
        break
      fi
    fi
    echo "Waiting for NuGet V3 service index $registry ($(answered "$status"))."
    if ! pause; then
      echo "::error::NuGet V3 service index $registry did not advertise PackageBaseAddress/3.0.0 within $WAIT_SECONDS seconds ($(answered "$status")). Re-run the failed jobs of the release's run to wait again."
      exit 1
    fi
  done

  local pkg id_lower staged_nupkg staged_name pkg_index_url pkg_nupkg_url idx_doc dl_nupkg listed dl_status path last
  idx_doc="$work/pkg-index.json"
  dl_nupkg="$work/served.nupkg"

  for pkg in "${packages[@]}"; do
    id_lower="${pkg,,}"
    if ! staged_nupkg="$(find_staged_file "$staged_dir" "$pkg" nupkg)"; then
      echo "::error::Missing staged .nupkg for declared NuGet package $pkg at version $norm_version."
      exit 1
    fi
    staged_name="$(basename -- "$staged_nupkg")"
    if ! jq -e --arg name "$staged_name" '.targets.nuget.files[]? | select(.name == $name)' <<<"$STAGED" >/dev/null; then
      echo "::error::The build staged no $staged_name under targets.nuget."
      exit 1
    fi

    pkg_index_url="$flat_container/$id_lower/index.json"
    pkg_nupkg_url="$flat_container/$id_lower/$version_lower/$id_lower.$version_lower.nupkg"

    while :; do
      fetch status "$pkg_index_url" "$idx_doc"
      listed=false
      dl_status=""
      if [[ "$status" == 200 ]] &&
        jq -e --arg v "$version_lower" '(.versions // []) | map(ascii_downcase) | index($v) != null' "$idx_doc" >/dev/null; then
        listed=true
        fetch dl_status "$pkg_nupkg_url" "$dl_nupkg"
      fi
      if [[ "$dl_status" == 200 ]]; then
        break
      fi
      if [[ "$listed" == true ]]; then
        path="$pkg_nupkg_url"
        last="$(answered "$dl_status")"
        echo "NuGet lists $pkg $norm_version, and $path $last."
      else
        path="$pkg_index_url"
        last="$(answered "$status")"
        echo "NuGet does not list $pkg $norm_version yet: $path $last."
      fi
      if ! pause; then
        echo "::error::NuGet did not serve $pkg $norm_version within $WAIT_SECONDS seconds of the first read: $path $last. Re-run the failed jobs of the release's run to wait again."
        exit 1
      fi
    done

    if ! "$dotnet_bin" nuget verify --all "$dl_nupkg"; then
      echo "::error::dotnet nuget verify --all failed for served package $pkg $norm_version from $pkg_nupkg_url."
      exit 1
    fi
    python3 "$nuget_helper" compare-entries "$staged_nupkg" "$dl_nupkg"
    echo "NuGet serves $pkg $norm_version with verified signature and matching entries, $(waited) seconds after the first read."
  done
}

case "$command" in
  check) check "${2:-}" "${3:-}" ;;
  publish) publish "${2:-}" "${3:-}" ;;
  served) served "${2:-}" ;;
  *)
    echo "::error::Unknown command $command."
    exit 1
    ;;
esac
