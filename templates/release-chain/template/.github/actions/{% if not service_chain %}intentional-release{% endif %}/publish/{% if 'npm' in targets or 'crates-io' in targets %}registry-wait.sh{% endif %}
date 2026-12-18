# Sourced by npm.sh and crates.sh. A registry accepts a version and serves it
# a little later, so a job that waits for a registry reads it again every
# POLL_SECONDS until it serves the version, within one bound of WAIT_SECONDS
# for the whole job: from its first read to its last, across all its
# packages and all its requests. A request never runs past the bound.
#
# publish-npm.yml and publish-crates-io.yml set WAIT_SECONDS and POLL_SECONDS.

: "${WAIT_SECONDS:?the bound of the waits, in seconds, is required}"
: "${POLL_SECONDS:?the seconds between reads are required}"

# The longest one request may take while time is left.
request_seconds=60
# Microseconds since the epoch at which the job's waits end, set by its first
# read.
deadline=""

now_us() {
  local now="${EPOCHREALTIME/[.,]/}"
  echo "$((10#$now))"
}

start_waiting() {
  if [[ -z "$deadline" ]]; then
    deadline=$(($(now_us) + WAIT_SECONDS * 1000000))
  fi
}

# Reads the URL $2 into the file $3, with any further curl options, and sets
# the variable named $1 to the HTTP status: 000 when no answer came before the
# request's own limit or the job's bound, whichever is sooner. It runs in the
# job's shell, not a subshell, so the bound its first read sets holds for all
# the job's reads.
fetch() {
  # Named so that no caller's variable it sets is one of its own.
  local fetch_into="$1" fetch_url="$2" fetch_output="$3" fetch_left fetch_status=""
  shift 3
  start_waiting
  fetch_left=$((deadline - $(now_us)))
  if ((fetch_left > request_seconds * 1000000)); then
    fetch_left=$((request_seconds * 1000000))
  fi
  if ((fetch_left > 0)); then
    fetch_status="$(curl --silent --show-error --location \
      --max-time "$(printf '%d.%06d' $((fetch_left / 1000000)) $((fetch_left % 1000000)))" \
      --header 'Cache-Control: no-cache' "$@" \
      --output "$fetch_output" --write-out '%{http_code}' -- "$fetch_url")" || true
  fi
  printf -v "$fetch_into" '%s' "${fetch_status:-000}"
}

# Waits until the next read, or returns 1 when the next read would come after
# the bound.
pause() {
  if ((deadline - $(now_us) < POLL_SECONDS * 1000000)); then
    return 1
  fi
  sleep "$POLL_SECONDS"
}

# Seconds since the job's first read, to two decimals.
waited() {
  local spent=$(($(now_us) - deadline + WAIT_SECONDS * 1000000))
  printf '%d.%02d' $((spent / 1000000)) $((spent % 1000000 / 10000))
}
