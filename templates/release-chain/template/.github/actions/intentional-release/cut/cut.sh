#!/usr/bin/env bash
# One cut of version.yml. Applies the pending intents and lands the version
# commit by the repository's route, and tags a landed release once no intent
# is pending, with `intentional tag --plan`. Runs in a checkout of the default
# branch's tip with its full history and tags, with Intentional on PATH and
# Git signed in to push to origin.
#
# Usage: cut.sh <direct|pull-request> <default branch> <work directory>
#
# When AFTER_APPLY is set, cut.sh runs it with bash after intentional apply,
# to bring files that follow the versions, such as a lockfile, up to date,
# and commits what it changes with the version commit.
#
# Writes these step outputs to $GITHUB_OUTPUT:
#   release      the release's version tag, once its tags are pushed
#   units        the release units it carries, as JSON
#   event-body   the body of ReleaseStarted, with the release plan
#   pull-request true when intentional-release/next holds a release to merge
#   title        the release pull request's title
#   pull-request-body  a file holding the release pull request's description
#   base         the default branch commit intentional-release/next is built on
#   hooks-refused  true when hooks.sh refused a release hook of intentional-release/next
#
# Before it tags a commit, cut.sh checks the release hooks of that commit
# with hooks.sh, and on the release pull request route it checks
# intentional-release/next's version commit each time it rebuilds the branch.

set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

route="${1:?route is required: direct or pull-request}"
default_branch="${2:?the default branch is required}"
work="${3:?a work directory is required}"
release_branch="intentional-release/next"
plan_data=".github/intentional/plan.json"
model=".intentional/release-model.json"

case "$route" in
  direct | pull-request) ;;
  *)
    echo "Unknown route $route: use direct or pull-request." >&2
    exit 2
    ;;
esac
mkdir -p "$work"

output() {
  local delimiter="ghadelimiter_$RANDOM$RANDOM$RANDOM"
  printf '%s<<%s\n%s\n%s\n' "$1" "$delimiter" "$2" "$delimiter" >>"${GITHUB_OUTPUT:-/dev/null}"
}

for file in "$plan_data" "$model"; do
  if [[ ! -f "$file" ]]; then
    echo "$file is missing. Apply the release chain template and commit what it writes." >&2
    exit 1
  fi
done

# The release units a plan of Intentional's carries, in the order of their
# ids, each with its version and primary tag. The first unit's tag is the
# release's version tag.
units_of() {
  jq --compact-output '
    . as $plan
    | [$plan.release_units | sort_by(.id)[]
      | . as $unit
      | {
          id: .id,
          version: .new_version,
          tag: ([$plan.tags[] | select(.release_unit == $unit.id and .role == "primary") | .name] | first)
        }]
    | if any(.[]; .tag == null) then error("a release unit has no primary tag") else . end' "$1"
}

# The release plan ReleaseStarted carries: the plan data in the file given,
# with the release's units, and only the publish targets and release hooks
# whose release unit the release carries, with their steps. A target or a
# hook follows only targets the plan keeps, and publish-verification is a gate
# only when a target is kept.
release_plan() {
  jq -L "$(dirname "${BASH_SOURCE[0]}")/.." --compact-output --argjson units "$2" '
    include "release-targets";
    release_targets($units) as $kept
    | ($units | map(.id)) as $carried
    | ([.targets | keys[] | select(. as $name | $kept | has($name) | not)]) as $dropped
    | ((.hooks // {}) | with_entries(select(.value.release_unit as $unit | $carried | index($unit)))) as $hooks
    | ([(.hooks // {}) | keys[] | select(. as $name | $hooks | has($name) | not)]) as $dropped_hooks
    | (if .hooks == null then . else . + {hooks: ($hooks | map_values(.follows |= map(select(. as $followed | $kept | has($followed)))))} end)
    | . + {
        units: $units,
        targets: ($kept | map_values(.follows |= map(select(. as $followed | $kept | has($followed))))),
        gates: [.gates[] | select(. != "publish-verification" or ($kept | length > 0))],
        workflows: (.workflows | with_entries(select(
          .key as $step
          | [($dropped[] | "smoked:\(.)", "published:\(.)"), ($dropped_hooks[] | "ran:\(.)")]
          | index($step)
          | not)))
      }' "$1"
}

# Tags the release a plan names at the commit checked out in the directory
# given, pushes its tags with the branch updates given, all or none, and
# writes the step outputs that report it. The plan data comes from that
# commit too, as release.yml reads it at the tag.
tag_and_push() {
  local plan="$1" directory="$2"
  shift 2
  local units release_plan_json event_body release tags=()
  # Everything the report needs is worked out before anything is pushed.
  units="$(units_of "$plan")"
  release="$(jq --raw-output '.[0].tag' <<<"$units")"
  release_plan_json="$(release_plan "$directory/$plan_data" "$units")"
  event_body="$(jq --compact-output --null-input --argjson plan "$release_plan_json" '{plan: $plan}')"
  intentional --directory "$directory" tag --plan "$plan"
  while IFS= read -r tag; do
    tags+=("refs/tags/$tag")
  done < <(jq --raw-output '.tags[].name' "$plan")
  git push --atomic origin "$@" "${tags[@]}"
  output release "$release"
  output units "$units"
  output event-body "$event_body"
}

summary() {
  jq --raw-output '[.release_units | sort_by(.id)[] | "\(.id) \(.new_version)"] | join(", ")' "$1"
}

# The newest commit on the default branch's first-parent history that
# applied a release: it deletes intents and changes a changelog. Its first
# parent is the commit the release was planned from.
version_commit() {
  local intents commit
  local changelogs=()
  intents="$(jq --raw-output '.paths.intents' "$model")"
  while IFS= read -r changelog; do
    changelogs+=("$changelog")
  done < <(jq --raw-output '.release_units[].changelog // empty' "$model")
  while IFS= read -r commit; do
    if ! git rev-parse --quiet --verify "$commit^1" >/dev/null; then
      continue
    fi
    if ((${#changelogs[@]})) && ! git diff --quiet "$commit^1" "$commit" -- "${changelogs[@]}"; then
      echo "$commit"
      return 0
    fi
  done < <(git log --first-parent --diff-filter=D --format=%H --max-count=50 HEAD -- "$intents")
  return 1
}

# A cut runs only at the tip of the default branch. When the branch has moved
# on, the run for its newer commit cuts instead.
git fetch --quiet origin "refs/heads/$default_branch"
if [[ "$(git rev-parse HEAD)" != "$(git rev-parse FETCH_HEAD)" ]]; then
  echo "$default_branch has moved on from $(git rev-parse HEAD) to $(git rev-parse FETCH_HEAD); the run for its newer commit cuts instead."
  exit 0
fi

# intentional-release/next as this cut found it. The cut updates it only if no one else
# has since.
release_branch_was=""
if [[ "$route" == pull-request ]]; then
  release_branch_was="$(git ls-remote origin "refs/heads/$release_branch" | cut -f1)"
fi

pending="$(intentional status --json | jq '.intents | length')"

if ((pending > 0)); then
  echo "Applying $pending pending intents."
  intentional plan >"$work/intentional-plan.json"
  intentional apply
  if [[ -n "${AFTER_APPLY:-}" ]]; then
    echo "Running: $AFTER_APPLY"
    bash -c "$AFTER_APPLY"
  fi
  git add --all
  subject="chore(release): $(summary "$work/intentional-plan.json")"
  git commit --quiet --message "$subject"
  case "$route" in
    direct)
      # The release hooks of the version commit are checked before it lands.
      bash "$here/hooks.sh" . direct
      # The version commit and its tags land together, or not at all.
      tag_and_push "$work/intentional-plan.json" . "HEAD:refs/heads/$default_branch"
      echo "Released: $subject"
      ;;
    pull-request)
      {
        echo "Merge this pull request when you want to release. The next run of version.yml then tags the merged commit and starts the release. Until then, version.yml rebuilds this branch from $default_branch on each push."
        jq --raw-output '.release_units | sort_by(.id)[] | "\n### \(.id) \(.new_version)\n\n\(.release_notes | sub("^## [^\n]*\n+"; ""))"' "$work/intentional-plan.json"
      } >"$work/pull-request.md"
      # intentional-release/next's version commit is the release pull request's
      # candidate. A refused release hook still updates the branch, puts the
      # problem at the top of the pull request and fails version.yml's run,
      # but does not block the merge.
      hooks_refused=false
      : >"$work/hooks-refused.md"
      if ! HOOKS_REFUSALS="$work/hooks-refused.md" bash "$here/hooks.sh" . candidate; then
        hooks_refused=true
        if [[ ! -s "$work/hooks-refused.md" ]]; then
          echo "- The release hook check failed without naming a problem. version.yml's log for this run says where it stopped." >>"$work/hooks-refused.md"
        fi
        {
          echo "> [!WARNING]"
          echo "> version.yml will not tag this release once it is merged, because a release hook's workflow is refused. Fix it before you merge:"
          echo ">"
          sed 's/^/> /' "$work/hooks-refused.md"
          echo
          cat "$work/pull-request.md"
        } >"$work/pull-request-checked.md"
        mv "$work/pull-request-checked.md" "$work/pull-request.md"
      fi
      # The default branch must still be the base, or the run for its newer
      # commit rebuilds intentional-release/next instead.
      git fetch --quiet origin "refs/heads/$default_branch"
      if [[ "$(git rev-parse FETCH_HEAD)" != "$(git rev-parse 'HEAD^1')" ]]; then
        echo "$default_branch has moved on from $(git rev-parse 'HEAD^1') to $(git rev-parse FETCH_HEAD); the run for its newer commit cuts instead."
        exit 0
      fi
      release_branch_is="$(git ls-remote origin "refs/heads/$release_branch" | cut -f1)"
      if [[ "$release_branch_is" != "$release_branch_was" ]]; then
        echo "$release_branch changed while this cut ran, from ${release_branch_was:-nothing} to ${release_branch_is:-nothing}. The next cut rebuilds it." >&2
        exit 1
      fi
      if [[ -n "$release_branch_was" ]] &&
        git fetch --quiet origin "refs/heads/$release_branch" &&
        [[ "$(git rev-parse FETCH_HEAD)" == "$release_branch_was" ]] &&
        [[ "$(git rev-parse "$release_branch_was^{tree}")" == "$(git rev-parse 'HEAD^{tree}')" ]] &&
        [[ "$(git rev-parse "$release_branch_was^1")" == "$(git rev-parse 'HEAD^1')" ]]; then
        echo "$release_branch already holds this release."
      else
        # The lease refuses the push if intentional-release/next changed since the cut
        # found it.
        git push --force-with-lease="refs/heads/$release_branch:$release_branch_was" origin "HEAD:refs/heads/$release_branch"
        echo "Pushed $release_branch: $subject"
      fi
      output pull-request true
      output title "$subject"
      output pull-request-body "$work/pull-request.md"
      output base "$(git rev-parse 'HEAD^1')"
      output hooks-refused "$hooks_refused"
      ;;
  esac
  exit 0
fi

if ! commit="$(version_commit)"; then
  echo "No intent is pending and no release waits for its tags."
  exit 0
fi
planned_from="$(git rev-parse "$commit^1")"
rm -rf "$work/planned-from"
git worktree add --quiet --detach "$work/planned-from" "$planned_from"
intentional --directory "$work/planned-from" plan >"$work/intentional-plan.json"
git worktree remove --force "$work/planned-from"

if jq --exit-status '.release_units | length == 0' "$work/intentional-plan.json" >/dev/null; then
  echo "No intent is pending and no release waits for its tags."
  exit 0
fi
missing=0
while IFS= read -r tag; do
  if ! git rev-parse --quiet --verify "refs/tags/$tag" >/dev/null; then
    missing=$((missing + 1))
  fi
done < <(jq --raw-output '.tags[].name' "$work/intentional-plan.json")
if ((missing == 0)); then
  echo "No intent is pending, and the last release, $(summary "$work/intentional-plan.json"), is tagged."
  exit 0
fi
# The tag goes on the commit that landed the release, not on a later commit
# of the default branch.
echo "Tagging $(summary "$work/intentional-plan.json") at $commit, which landed it, planned from $planned_from."
rm -rf "$work/landed"
git worktree add --quiet --detach "$work/landed" "$commit"
# The release hooks of the landed commit are checked before it is tagged.
if ! bash "$here/hooks.sh" "$work/landed" landed; then
  git worktree remove --force "$work/landed"
  exit 1
fi
tag_and_push "$work/intentional-plan.json" "$work/landed"
git worktree remove --force "$work/landed"
