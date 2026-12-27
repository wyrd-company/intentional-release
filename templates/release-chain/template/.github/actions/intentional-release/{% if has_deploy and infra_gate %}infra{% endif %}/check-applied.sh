#!/usr/bin/env bash
# Pre-deploy and post-approval pre-mutate infrastructure stall gate.
# Runs with contents: read alone and zero cloud credentials.
#
# Usage: check-applied.sh <environment> <infra-path>
set -euo pipefail

# shellcheck source=/dev/null
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

env_name="${1:?environment name is required}"
infra_path="${2:?infrastructure path is required}"

infra_validate_env_name "$env_name"
infra_validate_path "$infra_path"

# 1. Resolve release_tree at HEAD:<infra_path>.
resolved="$(infra_resolve_commit_and_tree HEAD "$infra_path")"
read -r release_commit release_tree <<<"$resolved"

# 2. Reject if refs/intentional-release/infra-applying/<env> exists.
lease_ref="$(infra_applying_ref "$env_name")"
lease_oid="$(remote_oid infra_git_remote "$lease_ref")"
if [[ -n "$lease_oid" ]]; then
  lease_state="unknown"
  lease_commit="unknown"
  lease_tree="unknown"
  lease_url=""
  if infra_git_remote fetch --quiet --no-tags origin "$lease_ref" 2>/dev/null; then
    lease_state="$(infra_ref_field FETCH_HEAD state)"
    lease_commit="$(infra_ref_field FETCH_HEAD commit)"
    lease_tree="$(infra_ref_field FETCH_HEAD tree)"
    lease_url="$(infra_ref_field FETCH_HEAD run_url)"
  fi
  release_notice error "Infrastructure apply lease $lease_ref is active for $env_name (state: ${lease_state:-unknown}, commit: ${lease_commit:-unknown}, tree: ${lease_tree:-unknown}${lease_url:+, run: $lease_url}). Wait for infrastructure to finish applying (or repair a failed apply), then re-run failed jobs."
  exit 1
fi

# 3. Fetch refs/intentional-release/infra/<env>.
applied_ref="$(infra_applied_ref "$env_name")"
applied_oid="$(remote_oid infra_git_remote "$applied_ref")"
if [[ -z "$applied_oid" ]]; then
  release_notice error "No applied infrastructure record found at $applied_ref for $env_name ($infra_path at $release_commit, tree $release_tree). Run a read-only zero-diff plan (record-applied.sh --mode=zero-diff) or apply infrastructure with begin-apply.sh and record-applied.sh --mode=applied, then re-run failed jobs."
  exit 1
fi
if ! infra_git_remote fetch --quiet --no-tags origin "$applied_ref"; then
  release_notice error "Could not fetch $applied_ref from origin."
  exit 1
fi

# 4. Validate recorded metadata.
applied_commit="$(infra_ref_field FETCH_HEAD commit)"
applied_path="$(infra_ref_field FETCH_HEAD infra_path)"
applied_tree="$(infra_ref_field FETCH_HEAD tree)"
if [[ -z "$applied_commit" || -z "$applied_path" || -z "$applied_tree" ]]; then
  release_notice error "Malformed infrastructure record at $applied_ref (missing commit, infra_path, or tree)."
  exit 1
fi
if [[ "$applied_path" != "$infra_path" ]]; then
  release_notice error "Infrastructure record $applied_ref tracks '$applied_path', not '$infra_path'."
  exit 1
fi

# 5. Fast-path match.
if [[ "$applied_tree" == "$release_tree" ]]; then
  infra_summary "Infrastructure gate passed for $env_name: $applied_ref matches $infra_path tree $release_tree (applied at $applied_commit)."
  exit 0
fi

# 6. Stall with diagnostic summary and diff stat when available.
diff_stat=""
if git cat-file -e "${applied_commit}^{commit}" 2>/dev/null; then
  diff_stat="$(git diff --stat "$applied_commit" HEAD -- "$infra_path" || true)"
fi
summary_msg="Infrastructure gate stalled for $env_name: $infra_path at release commit $release_commit (tree $release_tree) differs from $applied_ref (commit $applied_commit, tree $applied_tree)."
if [[ -n "$diff_stat" ]]; then
  summary_msg+=$'\n\n```text\n'"$diff_stat"$'\n```'
fi
release_notice error "$summary_msg Apply infrastructure for $env_name and re-run failed jobs to continue."
exit 1
