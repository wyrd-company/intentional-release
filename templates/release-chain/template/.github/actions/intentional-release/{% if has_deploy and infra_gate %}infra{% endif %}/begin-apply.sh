#!/usr/bin/env bash
# Acquires the per-environment infrastructure apply lease
# (refs/intentional-release/infra-applying/<environment>) before a CI or
# attended local infrastructure apply runs, then checks for any conflicting
# in-flight or untagged landed release.
#
# Usage:
#   begin-apply.sh <environment> <infra-path> [commit] [--ci] [--allow-supersede]
set -euo pipefail

# shellcheck source=/dev/null
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

env_name="${1:?environment name is required}"
infra_path="${2:?infrastructure path is required}"
shift 2

commit_ref="HEAD"
ci_mode=false
allow_supersede=false
while (($#)); do
  case "$1" in
    --ci) ci_mode=true ;;
    --allow-supersede) allow_supersede=true ;;
    --*)
      release_notice error "Unknown option for begin-apply.sh: $1"
      exit 2
      ;;
    *)
      if [[ "$commit_ref" == "HEAD" ]]; then
        commit_ref="$1"
      else
        release_notice error "Unexpected argument for begin-apply.sh: $1"
        exit 2
      fi
      ;;
  esac
  shift
done

infra_validate_env_name "$env_name"
infra_validate_path "$infra_path"

resolved="$(infra_resolve_commit_and_tree "$commit_ref" "$infra_path")"
read -r commit tree <<<"$resolved"
default_branch="${DEFAULT_BRANCH:-main}"
lease_ref="$(infra_applying_ref "$env_name")"

emit_result() {
  local proceed="$1" oid="$2"
  {
    printf 'proceed=%s\n' "$proceed"
    printf 'lease-oid=%s\n' "$oid"
  } >>"${GITHUB_OUTPUT:-/dev/null}"
}

existing_oid="$(remote_oid infra_git_remote "$lease_ref")"
expected_lease=""
if [[ -n "$existing_oid" ]]; then
  if [[ "$allow_supersede" != true ]]; then
    state="unknown"
    if infra_git_remote fetch --quiet --no-tags origin "$lease_ref" 2>/dev/null; then
      state="$(infra_ref_field FETCH_HEAD state)"
    fi
    msg="Infrastructure apply lease $lease_ref is already held at $existing_oid (state: ${state:-unknown}). Deferring apply for $env_name ($commit)."
    if [[ "$ci_mode" == true ]]; then
      release_notice warning "$msg"
      emit_result false ""
      exit 0
    fi
    release_notice error "$msg"
    exit 1
  fi
  if ! infra_git_remote fetch --quiet --no-tags origin "$lease_ref" 2>/dev/null; then
    release_notice error "Could not fetch existing lease $lease_ref to verify failed state."
    exit 1
  fi
  existing_state="$(infra_ref_field FETCH_HEAD state)"
  if [[ "$existing_state" != "failed" ]]; then
    release_notice error "Refusing --allow-supersede because $lease_ref is currently in state '${existing_state:-unknown}', not 'failed'."
    exit 1
  fi
  expected_lease="$existing_oid"
fi

run_id="${GITHUB_RUN_ID:-local}"
run_url=""
if [[ -n "${GITHUB_REPOSITORY:-}" && -n "${GITHUB_RUN_ID:-}" ]]; then
  run_url="${GITHUB_SERVER_URL:-https://github.com}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}"
fi
started_by="${GITHUB_ACTOR:-${USER:-operator}}"
started_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
lease_nonce="$(od -An -tx1 -N8 /dev/urandom | tr -d ' \n')"

body="$(printf 'commit: %s\ninfra_path: %s\ntree: %s\nrun_id: %s\nrun_url: %s\nstarted_at: %s\nstarted_by: %s\nnonce: %s\nstate: applying' \
  "$commit" "$infra_path" "$tree" "$run_id" "$run_url" "$started_at" "$started_by" "$lease_nonce")"
lease_oid="$(infra_create_record_commit "Begin infrastructure apply for $env_name at $commit" "$body")"

if ! output="$(infra_git_remote push --force-with-lease="$lease_ref:$expected_lease" origin "$lease_oid:$lease_ref" 2>&1)"; then
  printf '%s\n' "$output" >&2
  held="$(remote_oid infra_git_remote "$lease_ref")"
  if [[ -n "$held" && "$ci_mode" == true ]]; then
    release_notice warning "Another apply acquired $lease_ref ($held) concurrently. Deferring apply for $env_name ($commit)."
    emit_result false ""
    exit 0
  fi
  release_notice error "Could not acquire apply lease $lease_ref."
  exit 1
fi
printf '%s\n' "$output"

# Write-then-read ordering: AFTER the lease is durably on origin, check for
# any active in-flight release or untagged landed release on the default branch.
if [[ "$allow_supersede" != true ]]; then
  conflict_line="$(infra_detect_release "$default_branch")"
  if [[ -n "$conflict_line" ]]; then
    read -r rel_commit rel_kind <<<"$conflict_line"
    rel_tree="$(infra_tree_at_commit "$rel_commit" "$infra_path" || true)"
    if [[ "$rel_tree" != "$tree" ]]; then
      if ! del_out="$(infra_git_remote push --force-with-lease="$lease_ref:$lease_oid" origin ":$lease_ref" 2>&1)"; then
        printf '%s\n' "$del_out" >&2
        release_notice error "Failed to release transient lease $lease_ref after detecting conflicting $rel_kind release $rel_commit."
        exit 1
      fi
      printf '%s\n' "$del_out"
      if [[ "$ci_mode" == true ]]; then
        bash "$(dirname "${BASH_SOURCE[0]}")/resume-stalled.sh" "$env_name" || true
        release_notice notice "Deferred $env_name infrastructure apply for $commit ($tree) because $rel_kind release $rel_commit carries different $infra_path tree (${rel_tree:-missing})."
        emit_result false ""
        exit 0
      fi
      release_notice error "Cannot apply $env_name infrastructure for $commit ($tree) while $rel_kind release $rel_commit carries different $infra_path tree (${rel_tree:-missing}). Wait for the release to finish or pass --allow-supersede for an emergency apply."
      exit 1
    fi
  fi
fi

emit_result true "$lease_oid"
infra_summary "Acquired infrastructure apply lease $lease_ref ($lease_oid) for $env_name at $commit ($tree)."
