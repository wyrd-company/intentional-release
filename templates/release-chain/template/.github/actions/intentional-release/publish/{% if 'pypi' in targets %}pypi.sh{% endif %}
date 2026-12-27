#!/usr/bin/env bash
# The PyPI publisher helper of the release's run on the standalone chain, as
# publish-pypi.yml runs it.
#
# pypi.sh check <staged-dir> <upload-dir>
#   Reads each declared package's PEP 691 JSON Simple API document before
#   signing in. Files already listed unyanked with matching SHA-256 are
#   skipped; yanked entries or differing digests fail closed before upload.
#   Remaining files are copied into <upload-dir>. Writes has-uploads and
#   repository-url outputs to $GITHUB_OUTPUT.
#
# pypi.sh served
#   Polls PEP 691 JSON Simple API within WAIT_SECONDS every POLL_SECONDS until
#   every staged file in STAGED.targets.pypi.files is listed unyanked with
#   matching hashes.sha256 and its download URL serves matching bytes.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=/dev/null
source "$here/registry-wait.sh"

command="${1:?check or served is required}"
plan="$(jq -ec '.targets.pypi | select(.kind == "pypi") | .consumer_path' .github/intentional/plan.json)"
registry="$(jq -er '.registry | rtrimstr("/")' <<<"$plan")"
accept=(--header 'Accept: application/vnd.pypi.simple.v1+json')

case "$registry" in
  https://pypi.org) repository_url="https://upload.pypi.org/legacy/" ;;
  https://test.pypi.org) repository_url="https://test.pypi.org/legacy/" ;;
  *) repository_url="$registry/legacy/" ;;
esac

sha256_of() {
  local digest
  digest="$(sha256sum <"$1")"
  echo "${digest%% *}"
}

package_of_file() {
  python3 - "$1" <<'PY'
import re, sys
name = sys.argv[1]
if name.endswith(".whl"):
    dist = name.split("-", 1)[0]
elif name.endswith(".tar.gz"):
    stem = name[:-7]
    dist = stem.rsplit("-", 1)[0]
else:
    raise SystemExit(f"Unexpected PyPI file: {name}")
print(re.sub(r"[-_.]+", "-", dist).lower())
PY
}

resolve_url() {
  python3 - "$1" "$2" <<'PY'
from urllib.parse import urljoin
import sys
print(urljoin(sys.argv[1], sys.argv[2]))
PY
}

check() {
  local staged_dir="${1:?the folder of staged PyPI files is required}"
  local upload_dir="${2:?the upload directory is required}"
  : "${PEP440_VERSION:?the canonical PEP 440 version is required}"

  rm -rf -- "$upload_dir"
  mkdir -p -- "$upload_dir"

  local -A pkg_docs=()
  local -A pkg_statuses=()
  local work
  work="$(mktemp -d)"
  trap 'rm -rf -- "${work:-}"' RETURN

  local file name pkg doc status entry yanked listed_sha staged_sha uploads=0
  shopt -s nullglob
  local files=("$staged_dir"/*)
  if ((${#files[@]} == 0)); then
    echo "::error::No staged PyPI files found in $staged_dir."
    exit 1
  fi

  for file in "${files[@]}"; do
    [[ -f "$file" ]] || continue
    name="$(basename -- "$file")"
    pkg="$(package_of_file "$name")"
    if [[ -z "${pkg_statuses[$pkg]+present}" ]]; then
      doc="$work/$pkg.json"
      read_once status "$registry/simple/$pkg/" "$doc" "${accept[@]}" --location --retry 3 --max-time 60
      case "$status" in
        200 | 404)
          pkg_statuses["$pkg"]="$status"
          pkg_docs["$pkg"]="$doc"
          ;;
        *)
          echo "::error::PyPI Simple API for $pkg $(answered "$status"), so the job cannot tell whether $name is published. Re-run the failed jobs of the release's run."
          exit 1
          ;;
      esac
    fi

    staged_sha="$(sha256_of "$file")"
    status="${pkg_statuses[$pkg]}"
    if [[ "$status" == 200 ]]; then
      entry="$(jq -c --arg name "$name" '[.files[]? | select(.filename == $name)] | first // empty' "${pkg_docs[$pkg]}")"
      if [[ -n "$entry" ]]; then
        yanked="$(jq -r 'if (.yanked // false) == false then "false" else (.yanked | tostring) end' <<<"$entry")"
        if [[ "$yanked" != false ]]; then
          echo "::error::PyPI already lists $name as yanked ($yanked), so nothing was uploaded. Abandon the release with abandon.yml and release under a newer version."
          exit 1
        fi
        listed_sha="$(jq -r '.hashes.sha256 // ""' <<<"$entry")"
        if [[ "$listed_sha" == "$staged_sha" ]]; then
          echo "$name is already on PyPI with the staged SHA-256 ($staged_sha), so it is not uploaded again."
          continue
        fi
        echo "::error::PyPI already lists $name with SHA-256 ${listed_sha:-none}, not the staged $staged_sha, so nothing was uploaded. Abandon the release with abandon.yml and release under a newer version."
        exit 1
      fi
    fi

    cp -- "$file" "$upload_dir/$name"
    uploads=$((uploads + 1))
  done

  local has_uploads=false
  if ((uploads > 0)); then
    has_uploads=true
  fi
  echo "Prepared $uploads PyPI distribution(s) for upload (repository-url: $repository_url)."
  if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
    {
      echo "has-uploads=$has_uploads"
      echo "repository-url=$repository_url"
    } >>"$GITHUB_OUTPUT"
  fi
}

served() {
  : "${STAGED:?the staged files, as build.yml outputs them, are required}"
  local work doc downloaded
  work="$(mktemp -d)"
  trap 'rm -rf -- "${work:-}"' RETURN
  doc="$work/simple.json"
  downloaded="$work/dist"

  local rows
  rows="$(jq -r '.targets.pypi.files[]? | [.name, .sha256] | @tsv' <<<"$STAGED")"
  if [[ -z "$rows" ]]; then
    echo "::error::The build staged no files under targets.pypi."
    exit 1
  fi

  local name staged_sha pkg index_url status entry yanked listed_sha raw_url file_url download_status actual_sha path last
  while IFS=$'\t' read -r name staged_sha; do
    [[ -n "$name" ]] || continue
    pkg="$(package_of_file "$name")"
    index_url="$registry/simple/$pkg/"

    while :; do
      fetch status "$index_url" "$doc" "${accept[@]}"
      entry=""
      raw_url=""
      download_status=""
      if [[ "$status" == 200 ]]; then
        entry="$(jq -c --arg name "$name" '[.files[]? | select(.filename == $name)] | first // empty' "$doc")"
      fi
      if [[ -n "$entry" ]]; then
        yanked="$(jq -r 'if (.yanked // false) == false then "false" else (.yanked | tostring) end' <<<"$entry")"
        if [[ "$yanked" != false ]]; then
          echo "::error::PyPI lists $name as yanked ($yanked). Abandon the release with abandon.yml and release under a newer version."
          exit 1
        fi
        listed_sha="$(jq -r '.hashes.sha256 // ""' <<<"$entry")"
        if [[ "$listed_sha" != "$staged_sha" ]]; then
          echo "::error::PyPI lists $name with SHA-256 ${listed_sha:-none}, not the staged $staged_sha. Yank the release on PyPI, abandon the release with abandon.yml, and release under a newer version."
          exit 1
        fi
        raw_url="$(jq -r '.url // ""' <<<"$entry")"
        if [[ -n "$raw_url" ]]; then
          file_url="$(resolve_url "$index_url" "$raw_url")"
          fetch download_status "$file_url" "$downloaded"
        fi
      fi
      if [[ "$download_status" == 200 ]]; then
        break
      fi
      if [[ -n "$raw_url" ]]; then
        path="$file_url"
        last="$(answered "$download_status")"
        echo "PyPI lists $name, and $path $last."
      else
        path="$index_url"
        last="$(answered "$status")"
        echo "PyPI does not list $name yet: $path $last."
      fi
      if ! pause; then
        echo "::error::PyPI did not serve $name within $WAIT_SECONDS seconds of the first read: $path $last. Re-run the failed jobs of the release's run to wait again."
        exit 1
      fi
    done

    actual_sha="$(sha256_of "$downloaded")"
    if [[ "$actual_sha" != "$staged_sha" ]]; then
      echo "::error::PyPI serves $name from $file_url with SHA-256 $actual_sha, not the staged $staged_sha. Yank the release on PyPI, abandon the release with abandon.yml, and release under a newer version."
      exit 1
    fi
    echo "PyPI serves $name with the staged SHA-256 ($staged_sha), $(waited) seconds after the first read."
  done <<<"$rows"
}

case "$command" in
  check) check "${2:-}" "${3:-}" ;;
  served) served ;;
  *)
    echo "::error::Unknown command $command."
    exit 1
    ;;
esac
