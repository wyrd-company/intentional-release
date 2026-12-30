#!/usr/bin/env bash
# Works out a release's trace context. The trace ID comes from the repository,
# the release's commit and its version tag, and the run's span ID from the
# run and its attempt, so each workflow of a release, and otel-trace.yml after
# it, work out the same IDs with nothing passed between them. None is secret.
#
# Usage: context.sh release RELEASE COMMIT
#          Writes the step outputs trace-id and traceparent, and the file
#          $RUNNER_TEMP/otel-trace-context/otel-trace-context.json, which says
#          what the run released. It holds nothing of the run's attempt, so it
#          stays true when failed jobs are re-run.
#        context.sh job TRACE_ID
#          Sets TRACEPARENT for the later steps of the job, from this attempt
#          of the run. Without a trace ID it sets nothing.
set -euo pipefail

# The first characters of a text's SHA-256 digest. W3C Trace Context refuses
# an ID of zeros.
hash_id() {
  local length="$1" text="$2" id
  if command -v sha256sum >/dev/null; then
    id="$(printf '%s' "$text" | sha256sum)"
  else
    id="$(printf '%s' "$text" | shasum -a 256)"
  fi
  id="${id:0:$length}"
  if [[ ! "$id" =~ [1-9a-f] ]]; then id="${id%?}1"; fi
  printf '%s' "$id"
}

repository="${GITHUB_REPOSITORY_ID:?the repository ID is required}"
run="${GITHUB_RUN_ID:?the run ID is required}"
traceparent() {
  printf '00-%s-%s-01' "$1" "$(hash_id 16 "intentional-release:span:run:v1:$repository:$run:${GITHUB_RUN_ATTEMPT:?the attempt is required}")"
}

case "${1:-}" in
  release)
    release="${2:?the release is required}"
    commit="${3:?the commit is required}"
    trace_id="$(hash_id 32 "intentional-release:trace:v1:$repository:$commit:$release")"
    folder="${RUNNER_TEMP:?}/otel-trace-context"
    mkdir -p "$folder"
    jq --null-input --arg repository_id "$repository" --arg run_id "$run" --arg release "$release" --arg commit "$commit" \
      '{$repository_id, $run_id, $release, $commit}' >"$folder/otel-trace-context.json"
    printf 'trace-id=%s\ntraceparent=%s\n' "$trace_id" "$(traceparent "$trace_id")" >>"${GITHUB_OUTPUT:-/dev/null}"
    ;;
  job)
    if [[ "${2:-}" =~ ^[0-9a-f]{32}$ ]]; then
      echo "TRACEPARENT=$(traceparent "$2")" >>"${GITHUB_ENV:-/dev/null}"
    fi
    ;;
  *)
    echo "Usage: context.sh release RELEASE COMMIT | context.sh job TRACE_ID" >&2
    exit 2
    ;;
esac
