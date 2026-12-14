#!/usr/bin/env bash
# Copy to scripts/ci/remote-verify.sh in an isolated project and register its fixed checks.
# Both SSH and CI enter at the root of a clean, isolated checkout of the exact candidate.
# Usage: bash scripts/ci/remote-verify.sh <candidate_sha> <client_request_id> <command_id>
set -u

if [[ $# -ne 3 || ! ${1:-} =~ ^[0-9a-f]{40}$ || ! ${2:-} =~ ^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$ ||
      ! ${3:-} =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$ ]]; then
  printf 'Usage: %s <40-character candidate SHA> <client request ID> <command ID>\n' "$0" >&2
  exit 64
fi

candidate_sha=$1
client_request_id=$2
command_id=$3
case "$command_id" in
  verify|self-check|fixed-e2e|ci-verify) ;;
  *) printf 'Project verification command is not allowlisted.\n' >&2; exit 64 ;;
esac
build_id=${WORKFLOW_BUILD_ID:-}
if [[ ${#build_id} -gt 1024 || $build_id =~ [[:cntrl:]] ]]; then
  printf 'Invalid WORKFLOW_BUILD_ID.\n' >&2
  exit 64
fi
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
  # Register literal project commands selected by "$command_id" for the build,
  # isolated integration tests and fixed browser checks. Keep the command list
  # in sync with the protected CI template. Never evaluate the ID as shell code.
  # Example project mapping after registering web-unit in both allowlists:
  # case "$command_id" in
  #   web-unit) npm --prefix web run test:unit; return $? ;;
  # esac
  # Keep this failure for every ID without a real implementation.
  printf 'Project verification commands are not configured.\n' >&2
  return 69
}

(verify_candidate) >&2
verification_status=$?
build_id=${build_id//\\/\\\\}
build_id=${build_id//\"/\\\"}
printf '{"candidate_sha":"%s","client_request_id":"%s","verify_command_id":"%s","build_id":"%s","exit_code":%s}\n' \
  "$candidate_sha" "$client_request_id" "$command_id" "$build_id" "$verification_status"
exit "$verification_status"
