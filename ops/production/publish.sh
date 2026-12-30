#!/usr/bin/env bash
set -euo pipefail
test -n "$ROLE"
test -n "$BUCKET"
if [[ "$(gh api "repos/$GITHUB_REPOSITORY/commits/main" --jq .sha)" != "$GITHUB_SHA" ]]; then
  echo "Newer main superseded this release"
  exit 0
fi
unset GH_TOKEN
export AWS_ROLE_ARN="$ROLE" AWS_ROLE_SESSION_NAME="resonant-$GITHUB_RUN_ID"
export AWS_WEB_IDENTITY_TOKEN_FILE="$RUNNER_TEMP/identity"
umask 077
trap 'rm -f "$AWS_WEB_IDENTITY_TOKEN_FILE"' EXIT
curl -fsS -H "Authorization: bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" \
  "$ACTIONS_ID_TOKEN_REQUEST_URL&audience=sts.amazonaws.com" | jq -er .value | tr -d '\n' > "$AWS_WEB_IDENTITY_TOKEN_FILE"
run="r$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
machine="arn:aws:states:$AWS_REGION:$(cut -d: -f5 <<<"$ROLE"):stateMachine:resonant-release"
bundle="$RUNNER_TEMP/source.zip"
hash=$(sha256sum "$bundle" | cut -d' ' -f1)
aws s3api put-object --bucket "$BUCKET" --key "production/inbox/$run.zip" --body "$bundle" \
  --if-none-match '*' --server-side-encryption AES256 --checksum-algorithm SHA256 >/dev/null
input=$(jq -cn --arg sha "$GITHUB_SHA" --arg digest "$hash" '{sha:$sha,digest:$digest}')
arn=$(aws stepfunctions start-execution --state-machine-arn "$machine" --name "$run" --input "$input" --query executionArn --output text)
echo "AWS is staging $GITHUB_SHA, switching production and verifying access. Run $run"
while true; do
  status=$(aws stepfunctions describe-execution --execution-arn "$arn" --query status --output text)
  case "$status" in
    SUCCEEDED) echo "Verified production $GITHUB_SHA" | tee -a "$GITHUB_STEP_SUMMARY"; exit 0 ;;
    RUNNING) sleep 8 ;;
    FAILED)
      reason=$(aws stepfunctions describe-execution --execution-arn "$arn" --query error --output text)
      case "$reason" in
        ReleaseRejected) echo "::error::Production rejected the release. Previous version retained or restored ($run)." ;;
        *) echo "::error::Production recovery needs inspection. Check execution $run before retrying." ;;
      esac
      exit 1 ;;
    *) echo "::error::Check production and recovery for execution $run"; exit 1 ;;
  esac
done
