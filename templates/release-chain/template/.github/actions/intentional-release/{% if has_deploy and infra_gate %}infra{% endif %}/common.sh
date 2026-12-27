#!/usr/bin/env bash
# Shared helpers for Intentional Release's infrastructure stall gate.
# Supports both GitHub Actions (GH_TOKEN set) and attended local runs
# (plain git using the operator's normal credentials).

# shellcheck source=/dev/null
source "$(dirname "${BASH_SOURCE[0]}")/../branch-refs.sh"
# shellcheck source=/dev/null
source "$(dirname "${BASH_SOURCE[0]}")/../standalone-refs.sh"

# Compute and mask the Git HTTP Basic auth header once at source time (on the
# step's real stdout, outside any command substitution) so infra_git_remote()
# never pollutes command-captured stdout (such as infra_detect_release or
# remote_oid) with ::add-mask:: directives.
INFRA_GIT_AUTH=""
if [[ -n "${GH_TOKEN:-}" ]]; then
  INFRA_GIT_AUTH="$(printf 'x-access-token:%s' "$GH_TOKEN" | base64 -w0)"
  echo "::add-mask::$INFRA_GIT_AUTH"
fi

infra_git_remote() {
  if [[ -n "${GH_TOKEN:-}" ]]; then
    local auth="$INFRA_GIT_AUTH"
    if [[ -z "$auth" ]]; then
      auth="$(printf 'x-access-token:%s' "$GH_TOKEN" | base64 -w0)"
    fi
    GIT_CONFIG_COUNT=1 \
      GIT_CONFIG_KEY_0="http.${GITHUB_SERVER_URL:-https://github.com}/.extraheader" \
      GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $auth" \
      git "$@"
  else
    git "$@"
  fi
}

infra_summary() {
  if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
    printf '%s\n\n' "$1" >>"$GITHUB_STEP_SUMMARY" || true
  fi
  printf '%s\n' "$1"
}

infra_validate_env_name() {
  if [[ ! "$1" =~ ^[a-z][a-z0-9-]{0,62}$ ]]; then
    release_notice error "Invalid deployment environment name: $1"
    return 1
  fi
}

infra_validate_path() {
  local path="$1"
  if [[ -z "$path" || "$path" == /* || "$path" == */ || "$path" == *\\* || "$path" == *//* ]]; then
    release_notice error "Invalid infrastructure path: $path"
    return 1
  fi
  local IFS=/ segment
  read -r -a segments <<<"$path"
  for segment in "${segments[@]}"; do
    if [[ -z "$segment" || "$segment" == "." || "$segment" == ".." ]]; then
      release_notice error "Invalid infrastructure path component in: $path"
      return 1
    fi
  done
  if [[ "${segments[0]}" == *:* ]]; then
    release_notice error "Invalid infrastructure path: $path"
    return 1
  fi
}

infra_resolve_commit_and_tree() {
  local ref="$1" path="$2" commit tree
  if ! commit="$(git rev-parse --quiet --verify "${ref}^{commit}")"; then
    release_notice error "Could not resolve commit '$ref'."
    return 1
  fi
  if ! tree="$(git rev-parse --quiet --verify "${commit}:${path}")" ||
    [[ "$(git cat-file -t "$tree" 2>/dev/null || true)" != "tree" ]]; then
    release_notice error "Directory '$path' does not exist at commit $commit."
    return 1
  fi
  printf '%s %s\n' "$commit" "$tree"
}

# Reads key=value / "key: value" fields from a custom ref commit body.
infra_ref_field() {
  local ref_oid="$1" key="$2"
  git show --no-patch --format=%B "$ref_oid" | awk -v k="$key" '
    index($0, k ": ") == 1 {
      print substr($0, length(k) + 3)
      exit
    }
  '
}

infra_create_record_commit() {
  local subject="$1" body="$2" empty_tree
  empty_tree="$(git mktree </dev/null)"
  git -c user.name="${INFRA_COMMIT_NAME:-github-actions[bot]}" \
    -c user.email="${INFRA_COMMIT_EMAIL:-41898282+github-actions[bot]@users.noreply.github.com}" \
    commit-tree "$empty_tree" -m "$subject" -m "$body"
}

# Detects either an active in-flight release (intentional-release/in-flight)
# or an untagged landed release commit on origin/<default_branch> (on the
# release-PR route before version.yml tags it).
# Prints "<commit> <in-flight|landed-untagged>" on stdout when found, or
# nothing when no release is active or waiting to be tagged.
infra_detect_release() {
  local default_branch="$1" mark_ref mark_oid
  mark_ref="$(in_flight_mark_ref)"
  mark_oid="$(remote_oid infra_git_remote "$mark_ref")"
  if [[ -n "$mark_oid" ]]; then
    printf '%s %s\n' "$mark_oid" "in-flight"
    return 0
  fi

  local branch_ref="refs/heads/$default_branch"
  local branch_oid
  branch_oid="$(remote_oid infra_git_remote "$branch_ref")"
  if [[ -z "$branch_oid" ]]; then
    return 0
  fi
  if ! infra_git_remote fetch --quiet --no-tags origin "$branch_ref" >/dev/null; then
    return 0
  fi
  local tip
  tip="$(git rev-parse --quiet --verify FETCH_HEAD)" || return 0
  if ! git cat-file -e "${tip}:.intentional/release-model.json" 2>/dev/null; then
    return 0
  fi
  local model_json intents
  model_json="$(git show "${tip}:.intentional/release-model.json")"
  intents="$(jq --raw-output '.paths.intents // empty' <<<"$model_json")"
  if [[ -z "$intents" ]]; then
    return 0
  fi
  # If any pending intent files remain under .paths.intents, no landed release
  # is waiting to be tagged yet.
  local pending_count
  pending_count="$(git ls-tree -r --name-only "$tip" -- "$intents" | awk '/\.(ya?ml|json|md)$/ && !/\/README\.md$/ && !/^README\.md$/ { c++ } END { print c + 0 }')"
  if ((pending_count > 0)); then
    return 0
  fi

  local changelogs=() changelog
  while IFS= read -r changelog; do
    [[ -n "$changelog" ]] && changelogs+=("$changelog")
  done < <(jq --raw-output '.release_units[].changelog // empty' <<<"$model_json")
  if ((${#changelogs[@]} == 0)); then
    return 0
  fi

  local candidate="" commit
  while IFS= read -r commit; do
    if ! git rev-parse --quiet --verify "${commit}^1" >/dev/null 2>&1; then
      continue
    fi
    if ! git diff --quiet "${commit}^1" "$commit" -- "${changelogs[@]}"; then
      candidate="$commit"
      break
    fi
  done < <(git log --first-parent --diff-filter=D --format=%H --max-count=50 "$tip" -- "$intents")
  if [[ -z "$candidate" ]]; then
    return 0
  fi

  # Check whether any tag on origin already points at the candidate commit.
  local tagged
  tagged="$(infra_git_remote ls-remote --tags origin | awk -v sha="$candidate" '$1 == sha { print $2; exit }')"
  if [[ -z "$tagged" ]]; then
    printf '%s %s\n' "$candidate" "landed-untagged"
  fi
}

# Resolves the tree SHA of <infra_path> at a remote commit, fetching it if
# needed so comparing against an in-flight or landed release works even in a
# shallow checkout.
infra_tree_at_commit() {
  local commit="$1" path="$2" tree
  if ! git cat-file -e "${commit}^{commit}" 2>/dev/null; then
    infra_git_remote fetch --quiet --no-tags origin "$commit" >/dev/null 2>&1 || return 1
  fi
  tree="$(git rev-parse --quiet --verify "${commit}:${path}" 2>/dev/null)" || return 1
  [[ "$(git cat-file -t "$tree" 2>/dev/null || true)" == "tree" ]] || return 1
  printf '%s\n' "$tree"
}
