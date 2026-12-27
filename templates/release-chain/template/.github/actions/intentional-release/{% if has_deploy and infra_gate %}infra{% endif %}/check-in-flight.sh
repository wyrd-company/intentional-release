#!/usr/bin/env bash
# Pre-apply verification run with contents: read alone inside the cloud-
# credentialed apply job (or locally) immediately before terraform apply:
# verifies the held apply lease OID (when provided) and re-checks for any
# conflicting active in-flight or untagged landed release.
#
# Usage:
#   check-in-flight.sh <infra-path> [commit] [--environment <env>] [--lease-oid <oid>] [--ci] [--allow-supersede]
set -euo pipefail

# shellcheck source=/dev/null
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

infra_path="${1:?infrastructure path is required}"
shift

commit_ref="HEAD"
env_name=""
lease_oid=""
ci_mode=false
allow_supersede=false
while (($#)); do
  case "$1" in
    --environment)
      env_name="${2:?--environment requires a value}"
      shift
      ;;
    --environment=*)
      env_name="${1#--environment=}"
      ;;
    --lease-oid)
      lease_oid="${2:?--lease-oid requires a value}"
      shift
      ;;
    --lease-oid=*)
      lease_oid="${1#--lease-oid=}"
      ;;
    --ci) ci_mode=true ;;
    --allow-supersede) allow_supersede=true ;;
    --*)
      release_notice error "Unknown option for check-in-flight.sh: $1"
      exit 2
      ;;
    *)
      if [[ "$commit_ref" == "HEAD" ]]; then
        commit_ref="$1"
      else
        release_notice error "Unexpected argument for check-in-flight.sh: $1"
        exit 2
      fi
      ;;
  esac
  shift
done

infra_validate_path "$infra_path"
resolved="$(infra_resolve_commit_and_tree "$commit_ref" "$infra_path")"
read -r commit tree <<<"$resolved"
default_branch="${DEFAULT_BRANCH:-main}"

if [[ -n "$env_name" || -n "$lease_oid" ]]; then
  if [[ -z "$env_name" || -z "$lease_oid" ]]; then
    release_notice error "Both --environment and --lease-oid must be provided together."
    exit 2
  fi
  infra_validate_env_name "$env_name"
  lease_ref="$(infra_applying_ref "$env_name")"
  current_oid="$(remote_oid infra_git_remote "$lease_ref")"
  if [[ "$current_oid" != "$lease_oid" ]]; then
    release_notice error "Expected apply lease $lease_ref at $lease_oid, found '${current_oid:-absent}'. Refusing to apply."
    exit 1
  fi
fi

if [[ "$allow_supersede" != true ]]; then
  conflict_line="$(infra_detect_release "$default_branch")"
  if [[ -n "$conflict_line" ]]; then
    read -r rel_commit rel_kind <<<"$conflict_line"
    rel_tree="$(infra_tree_at_commit "$rel_commit" "$infra_path" || true)"
    if [[ "$rel_tree" != "$tree" ]]; then
      if [[ "$ci_mode" == true ]]; then
        printf 'conflict=true\n' >>"${GITHUB_OUTPUT:-/dev/null}"
        release_notice notice "Conflicting $rel_kind release $rel_commit (${rel_tree:-missing}) appeared before applying $infra_path at $commit ($tree); deferring cleanly before cloud write."
        exit 0
      fi
      release_notice error "Conflicting $rel_kind release $rel_commit (${rel_tree:-missing}) is active; refusing to apply $infra_path at $commit ($tree)."
      exit 1
    fi
  fi
fi

printf 'conflict=false\n' >>"${GITHUB_OUTPUT:-/dev/null}"
echo "Pre-apply check passed for $infra_path at $commit ($tree)."
