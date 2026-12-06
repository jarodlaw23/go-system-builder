#!/usr/bin/env bash
# Copy to scripts/ci/remote-verify.sh in an isolated project and register its fixed checks.
# Both SSH and CI enter at the root of a clean, isolated checkout of the exact candidate.
# Usage: bash scripts/ci/remote-verify.sh <candidate_sha> <client_request_id>
set -u

if [[ $# -ne 2 || ! ${1:-} =~ ^[0-9a-f]{40}$ || ! ${2:-} =~ ^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$ ]]; then
  printf 'Usage: %s <40-character candidate SHA> <client request ID>\n' "$0" >&2
  exit 64
fi

candidate_sha=$1
client_request_id=$2
checkout_root=$(git rev-parse --show-toplevel) || exit 65
if [[ $(pwd -P) != "$checkout_root" ]]; then
  printf 'Run from the root of the isolated checkout.\n' >&2
  exit 65
fi

checkout_sha=$(git rev-parse --verify HEAD) || exit 65
if [[ "$checkout_sha" != "$candidate_sha" ]]; then
  printf 'Candidate SHA does not match checkout HEAD.\n' >&2
  exit 65
fi

checkout_changes=$(GIT_OPTIONAL_LOCKS=0 git -c core.fsmonitor=false status --porcelain --untracked-files=normal) || exit 65
if [[ -n "$checkout_changes" ]]; then
  printf 'The candidate checkout must start clean.\n' >&2
  exit 65
fi

verify_candidate() {
  # Replace this body with literal, allowlisted project commands for the build,
  # isolated integration tests and fixed browser checks. Check their exit codes
  # and the running environment identity before reporting any AC as verified.
  printf 'Project verification commands are not configured.\n' >&2
  return 69
}

verify_candidate
verification_status=$?
printf 'candidate_sha=%s\nclient_request_id=%s\nexit_code=%s\n' \
  "$candidate_sha" "$client_request_id" "$verification_status"
exit "$verification_status"
