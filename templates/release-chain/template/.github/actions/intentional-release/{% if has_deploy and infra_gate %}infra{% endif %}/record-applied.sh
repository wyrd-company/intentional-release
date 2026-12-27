#!/usr/bin/env bash
# Records the outcome of an infrastructure plan or apply in
# refs/intentional-release/infra/<environment> and manages the
# refs/intentional-release/infra-applying/<environment> lease with atomic
# compare-and-swap fencing.
#
# Usage:
#   record-applied.sh <environment> <infra-path> [commit] \
#     --mode=<applied|zero-diff|release-lease|mark-failed> \
#     [--lease-oid <oid>] [--expected-infra-oid <oid>] [--run-url <url>]
set -euo pipefail

# shellcheck source=/dev/null
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

env_name="${1:?environment name is required}"
infra_path="${2:?infrastructure path is required}"
shift 2

commit_ref="HEAD"
mode=""
lease_oid=""
has_expected_infra_oid=false
expected_infra_oid=""
run_url=""

while (($#)); do
  case "$1" in
    --mode)
      mode="${2:?--mode requires a value}"
      shift
      ;;
    --mode=*)
      mode="${1#--mode=}"
      ;;
    --lease-oid)
      lease_oid="${2:?--lease-oid requires a value}"
      shift
      ;;
    --lease-oid=*)
      lease_oid="${1#--lease-oid=}"
      ;;
    --expected-infra-oid)
      has_expected_infra_oid=true
      expected_infra_oid="${2-}"
      shift
      ;;
    --expected-infra-oid=*)
      has_expected_infra_oid=true
      expected_infra_oid="${1#--expected-infra-oid=}"
      ;;
    --run-url)
      run_url="${2:?--run-url requires a value}"
      shift
      ;;
    --run-url=*)
      run_url="${1#--run-url=}"
      ;;
    --*)
      release_notice error "Unknown option for record-applied.sh: $1"
      exit 2
      ;;
    *)
      if [[ "$commit_ref" == "HEAD" ]]; then
        commit_ref="$1"
      else
        release_notice error "Unexpected argument for record-applied.sh: $1"
        exit 2
      fi
      ;;
  esac
  shift
done

infra_validate_env_name "$env_name"
infra_validate_path "$infra_path"

case "$mode" in
  applied | zero-diff | release-lease | mark-failed) ;;
  *)
    release_notice error "Missing or invalid --mode '${mode}': expected applied, zero-diff, release-lease, or mark-failed."
    exit 2
    ;;
esac

resolved="$(infra_resolve_commit_and_tree "$commit_ref" "$infra_path")"
read -r commit tree <<<"$resolved"
default_branch="${DEFAULT_BRANCH:-main}"
infra_ref="$(infra_applied_ref "$env_name")"
lease_ref="$(infra_applying_ref "$env_name")"
run_id="${GITHUB_RUN_ID:-local}"
if [[ -z "$run_url" && -n "${GITHUB_REPOSITORY:-}" && -n "${GITHUB_RUN_ID:-}" ]]; then
  run_url="${GITHUB_SERVER_URL:-https://github.com}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}"
fi
recorded_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

emit_out() {
  printf '%s=%s\n' "$1" "$2" >>"${GITHUB_OUTPUT:-/dev/null}"
}

case "$mode" in
  zero-diff)
    if [[ "$has_expected_infra_oid" != true ]]; then
      release_notice error "--mode=zero-diff requires --expected-infra-oid <oid> (pass an empty string when no marker existed before planning)."
      exit 2
    fi
    held_lease="$(remote_oid infra_git_remote "$lease_ref")"
    if [[ -n "$held_lease" ]]; then
      release_notice warning "Cannot record zero-diff for $env_name while apply lease $lease_ref is held ($held_lease)."
      emit_out recorded false
      emit_out lease-cleared false
      exit 1
    fi
    conflict_line="$(infra_detect_release "$default_branch")"
    if [[ -n "$conflict_line" ]]; then
      read -r rel_commit rel_kind <<<"$conflict_line"
      rel_tree="$(infra_tree_at_commit "$rel_commit" "$infra_path" || true)"
      if [[ "$rel_tree" != "$tree" ]]; then
        release_notice warning "Cannot record zero-diff for $env_name at $commit ($tree) while $rel_kind release $rel_commit carries different $infra_path tree (${rel_tree:-missing})."
        emit_out recorded false
        emit_out lease-cleared false
        exit 1
      fi
    fi
    prev_infra_oid="$(remote_oid infra_git_remote "$infra_ref")"
    if [[ "$prev_infra_oid" != "$expected_infra_oid" ]]; then
      release_notice warning "Refusing stale zero-diff recording for $env_name: $infra_ref moved from '${expected_infra_oid:-absent}' to '${prev_infra_oid:-absent}' since the plan ran."
      emit_out recorded false
      emit_out lease-cleared false
      exit 1
    fi
    body="$(printf 'commit: %s\ninfra_path: %s\ntree: %s\nmode: zero-diff\nrecorded_at: %s\nrun_id: %s\nrun_url: %s' \
      "$commit" "$infra_path" "$tree" "$recorded_at" "$run_id" "$run_url")"
    new_oid="$(infra_create_record_commit "Record zero-diff infrastructure for $env_name at $commit" "$body")"
    if ! output="$(infra_git_remote push --force-with-lease="$infra_ref:$prev_infra_oid" origin "$new_oid:$infra_ref" 2>&1)"; then
      printf '%s\n' "$output" >&2
      release_notice error "Could not update $infra_ref with compare-and-swap lease."
      exit 1
    fi
    printf '%s\n' "$output"
    emit_out recorded true
    emit_out lease-cleared true
    infra_summary "Recorded zero-diff $infra_ref at $commit ($tree)."
    ;;

  applied)
    if [[ -z "$lease_oid" ]]; then
      release_notice error "--mode=applied requires --lease-oid <oid>."
      exit 2
    fi
    body="$(printf 'commit: %s\ninfra_path: %s\ntree: %s\nmode: applied\nrecorded_at: %s\nrun_id: %s\nrun_url: %s' \
      "$commit" "$infra_path" "$tree" "$recorded_at" "$run_id" "$run_url")"
    new_oid="$(infra_create_record_commit "Record applied infrastructure for $env_name at $commit" "$body")"

    for attempt in 1 2; do
      prev_infra_oid="$(remote_oid infra_git_remote "$infra_ref")"
      if output="$(infra_git_remote push --atomic \
        --force-with-lease="$lease_ref:$lease_oid" \
        --force-with-lease="$infra_ref:$prev_infra_oid" \
        origin "$new_oid:$infra_ref" ":$lease_ref" 2>&1)"; then
        printf '%s\n' "$output"
        emit_out recorded true
        emit_out lease-cleared true
        infra_summary "Recorded applied $infra_ref at $commit ($tree) and cleared $lease_ref."
        exit 0
      fi
      printf '%s\n' "$output" >&2
      current_lease="$(remote_oid infra_git_remote "$lease_ref")"
      if [[ "$current_lease" == "$lease_oid" && "$attempt" -eq 1 ]]; then
        # Only prev_infra_oid raced while we still own the lease; retry once.
        continue
      fi
      if [[ -z "$current_lease" ]]; then
        current_infra="$(remote_oid infra_git_remote "$infra_ref")"
        if [[ -n "$current_infra" ]] && infra_git_remote fetch --quiet --no-tags origin "$infra_ref" 2>/dev/null; then
          recorded_commit="$(infra_ref_field FETCH_HEAD commit)"
          recorded_tree="$(infra_ref_field FETCH_HEAD tree)"
          recorded_path="$(infra_ref_field FETCH_HEAD infra_path)"
          if [[ "$recorded_commit" == "$commit" && "$recorded_tree" == "$tree" && "$recorded_path" == "$infra_path" ]]; then
            emit_out recorded true
            emit_out lease-cleared true
            emit_out recovered true
            infra_summary "Recovered already-recorded $infra_ref at $commit ($tree); $lease_ref is already cleared."
            exit 0
          fi
        fi
      fi
      if [[ "$current_lease" == "$lease_oid" ]]; then
        release_notice error "Failed to update $infra_ref and clear $lease_ref while this run still holds lease $lease_oid; retry the recorder job."
        emit_out recorded false
        emit_out lease-cleared false
        exit 1
      fi
      release_notice warning "Stale apply lease $lease_oid for $lease_ref (current: '${current_lease:-absent}'); leaving $infra_ref untouched."
      emit_out recorded false
      emit_out lease-cleared false
      exit 0
    done
    ;;

  release-lease)
    if [[ -z "$lease_oid" ]]; then
      release_notice error "--mode=release-lease requires --lease-oid <oid>."
      exit 2
    fi
    if output="$(infra_git_remote push --force-with-lease="$lease_ref:$lease_oid" origin ":$lease_ref" 2>&1)"; then
      printf '%s\n' "$output"
      emit_out recorded false
      emit_out lease-cleared true
      infra_summary "Released apply lease $lease_ref ($lease_oid) without modifying $infra_ref."
      exit 0
    fi
    printf '%s\n' "$output" >&2
    current_lease="$(remote_oid infra_git_remote "$lease_ref")"
    if [[ -z "$current_lease" ]]; then
      emit_out recorded false
      emit_out lease-cleared true
      emit_out recovered true
      infra_summary "Apply lease $lease_ref is already absent; continuing without modifying $infra_ref."
      exit 0
    fi
    if [[ "$current_lease" == "$lease_oid" ]]; then
      release_notice error "Failed to delete apply lease $lease_ref while this run still holds lease $lease_oid; retry the recorder job."
      emit_out recorded false
      emit_out lease-cleared false
      exit 1
    fi
    release_notice warning "Apply lease $lease_ref is now held by a different run ($current_lease != $lease_oid); leaving refs untouched and skipping wakeup."
    emit_out recorded false
    emit_out lease-cleared false
    exit 0
    ;;

  mark-failed)
    if [[ -z "$lease_oid" ]]; then
      release_notice error "--mode=mark-failed requires --lease-oid <oid>."
      exit 2
    fi
    body="$(printf 'commit: %s\ninfra_path: %s\ntree: %s\nrun_id: %s\nrun_url: %s\nfailed_at: %s\nstate: failed' \
      "$commit" "$infra_path" "$tree" "$run_id" "$run_url" "$recorded_at")"
    failed_oid="$(infra_create_record_commit "Mark infrastructure apply failed for $env_name at $commit" "$body")"
    if output="$(infra_git_remote push --force-with-lease="$lease_ref:$lease_oid" origin "$failed_oid:$lease_ref" 2>&1)"; then
      printf '%s\n' "$output"
    else
      printf '%s\n' "$output" >&2
      release_notice error "Could not mark $lease_ref as failed (expected $lease_oid). Inspect $lease_ref before deploying."
    fi
    emit_out recorded false
    emit_out lease-cleared false
    release_notice error "Infrastructure apply for $env_name at $commit did not complete cleanly. $lease_ref is marked state: failed and blocks deployments until repaired and re-applied with --allow-supersede and --mode=applied."
    exit 1
    ;;
esac
