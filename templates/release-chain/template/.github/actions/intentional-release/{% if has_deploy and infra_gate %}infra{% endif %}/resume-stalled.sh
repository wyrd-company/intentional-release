#!/usr/bin/env bash
# Claim-anchored resume helper for stalled infrastructure gates.
# Resolves the exact owning workflow run ID from refs/intentional-release/promote/<sha>
# or refs/intentional-release/claim/<sha> (never "latest run for SHA") and
# re-runs failed jobs once the gate fails, polling across the finalization race.
#
# Usage: resume-stalled.sh <environment>
set -euo pipefail

# shellcheck source=/dev/null
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

env_name="${1:?environment name is required}"
infra_validate_env_name "$env_name"

repository="${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is required}"
server="${GITHUB_SERVER_URL:-https://github.com}"
poll_interval="${INFRA_RESUME_POLL_SECONDS:-5}"
timeout_seconds="${INFRA_RESUME_TIMEOUT_SECONDS:-120}"

mark_ref="$(in_flight_mark_ref)"
release_sha="$(remote_oid infra_git_remote "$mark_ref")"
if [[ -z "$release_sha" ]]; then
  echo "No release is in flight; nothing to resume for $env_name."
  exit 0
fi

# Resolve exact owning run_id: promote claim takes precedence over release claim.
claim_to_read=""
for candidate in "$(promote_ref "$release_sha")" "$(claim_ref "$release_sha")"; do
  if [[ -n "$(remote_oid infra_git_remote "$candidate")" ]]; then
    claim_to_read="$candidate"
    break
  fi
done
if [[ -z "$claim_to_read" ]]; then
  echo "No workflow run has claimed release $release_sha yet; infra-gate-$env_name will read the updated ref when it starts."
  exit 0
fi
if ! infra_git_remote fetch --quiet --no-tags origin "$claim_to_read"; then
  release_notice warning "Could not fetch $claim_to_read to resume any stalled run for $env_name."
  exit 0
fi
run_id="$(recorded_run_id FETCH_HEAD)"
if [[ -z "$run_id" ]]; then
  release_notice warning "$claim_to_read does not record a workflow run ID; skipping automatic resume for $env_name."
  exit 0
fi
run_url="$server/$repository/actions/runs/$run_id"

gate_job_pattern="infra-gate-$env_name"
deploy_job_pattern="deploy-$env_name"
elapsed=0

while true; do
  if ! run_json="$(gh api "repos/$repository/actions/runs/$run_id" 2>&1)"; then
    release_notice warning "Could not query owning run $run_url to resume $env_name ($run_json). Re-run failed jobs manually if stalled."
    exit 0
  fi
  if ! jobs_json="$(gh api --paginate "repos/$repository/actions/runs/$run_id/jobs?per_page=100" | jq -sc '{jobs: [.[].jobs[]]}' 2>&1)"; then
    release_notice warning "Could not query jobs of owning run $run_url to resume $env_name ($jobs_json). Re-run failed jobs manually if stalled."
    exit 0
  fi

  run_status="$(jq -r '.status // ""' <<<"$run_json")"
  run_conclusion="$(jq -r '.conclusion // ""' <<<"$run_json")"

  gate_state="$(jq -r --arg gate "$gate_job_pattern" --arg env "$env_name" '
    [.jobs[] | select(.name == $gate or .name == ("Check " + $env + " infrastructure"))]
    | last // empty
    | "\(.status // ""):\(.conclusion // "")"
  ' <<<"$jobs_json")"
  deploy_failed="$(jq -r --arg dep "$deploy_job_pattern" '
    [.jobs[] | select(
      (.name == ($dep + " / deploy") or .name == ($dep + " / Deploy to GitHub Pages"))
      and .conclusion == "failure"
      and (([.steps[]? | select(.conclusion == "failure")] | length == 1)
           and ([.steps[]? | select(.conclusion == "failure")][0].name == "Re-check applied infrastructure before deploying"))
    )]
    | length > 0
  ' <<<"$jobs_json")"

  if [[ "$run_status" == "completed" ]]; then
    if [[ "$run_conclusion" == "failure" && ("$gate_state" == *":failure" || "$deploy_failed" == "true") ]]; then
      if rerun_out="$(gh api --method POST "repos/$repository/actions/runs/$run_id/rerun-failed-jobs" 2>&1)"; then
        infra_summary "Triggered Re-run failed jobs on stalled release run $run_url for $env_name."
        exit 0
      fi
      release_notice warning "Could not trigger Re-run failed jobs on $run_url ($rerun_out). Re-run failed jobs manually."
      exit 0
    fi
    echo "Owning run $run_url is already completed ($run_conclusion) without a failed $gate_job_pattern; nothing to resume."
    exit 0
  fi

  # Run is still queued or in_progress.
  if [[ -z "$gate_state" || "$gate_state" == "queued:" || "$gate_state" == "waiting:" ]]; then
    echo "Owning run $run_url has not started $gate_job_pattern yet; it will read the updated ref automatically."
    exit 0
  fi
  if [[ "$gate_state" == "completed:success" && "$deploy_failed" != "true" ]]; then
    echo "$gate_job_pattern in owning run $run_url already succeeded; no rerun needed."
    exit 0
  fi

  if ((elapsed >= timeout_seconds)); then
    release_notice warning "Timed out after ${timeout_seconds}s waiting for owning run $run_url to finalize $gate_job_pattern ($gate_state). Click Re-run failed jobs on $run_url manually."
    exit 0
  fi
  sleep "$poll_interval"
  elapsed=$((elapsed + poll_interval))
done
