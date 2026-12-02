#!/usr/bin/env bash
# 01-deploy-platform.sh
#
# Deploys all CDK stacks EXCEPT MicrovmImageStack.
#
# MicrovmImageStack enables Lambda MicroVMs and permanently closes the
# one-time Slide 3 evidence capture window. Never deploy it until
# demo/talk-evidence/capture-slide3-broken-state.py has run and screenshot is confirmed.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

# Load .env if present
if [ -f "$REPO_ROOT/.env" ]; then
  set -o allexport
  # shellcheck source=/dev/null
  source "$REPO_ROOT/.env"
  set +o allexport
fi

PROFILE="${AWS_PROFILE:-}"
REGION="${AWS_REGION:-us-west-2}"

echo "=== Deploying platform stacks (without MicroVM image) ==="
echo "  AWS_PROFILE: $PROFILE"
echo ""

cd "$REPO_ROOT/src/infra"
npm install --silent

npx cdk deploy \
  StorageStack \
  GatewayStack \
  AgentCoreStack \
  LifecycleStack \
  ObservabilityStack \
  ${PROFILE:+--profile "$PROFILE"} \
  --require-approval never \
  --outputs-file "$SCRIPT_DIR/stack-outputs.json"

echo ""
echo "✓ Platform stacks deployed:"
echo "    StorageStack         — DynamoDB, S3, SSM"
echo "    GatewayStack         — session-manager Lambda"
echo "    AgentCoreStack       — Cedar PolicyEngine + Policy + Gateway + 3 targets"
echo "    LifecycleStack       — EventBridge + lifecycle-handler Lambda"
echo "    ObservabilityStack   — CloudWatch + X-Ray + dashboard"
echo ""
echo "NEXT: Capture the one-time hook screenshot BEFORE deploying MicroVMs:"
echo "    ./demo/talk-evidence/capture-slide3-broken-state.py"
echo ""
echo "Do NOT run 03-deploy-microvms.sh until the screenshot is confirmed saved."
