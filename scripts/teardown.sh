#!/usr/bin/env bash
# teardown.sh — destroy everything with one command
#
# Destroys all CloudFormation stacks in reverse dependency order.
# Safe to run at any time. Idempotent.
#
# What is preserved (not deleted):
#   - SSM SecureString parameters (Langfuse keys — re-used on next up.sh)
#   - demo/evidence/ screenshots (local only, never committed)
#   - Langfuse project and traces (external — langfuse.com)
#   - Local code and configuration files
#
# After teardown, run ./up.sh to redeploy from scratch.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "================================================="
echo "  lambda-microvms-multi-tenant-agents — Teardown"
echo "================================================="
echo ""
echo "This will destroy all CloudFormation stacks."
echo "Langfuse keys in SSM and local files are preserved."
echo ""
read -r -p "Confirm teardown? [yes/no]: " confirm
if [ "$confirm" != "yes" ]; then
  echo "Aborted."
  exit 0
fi

export AWS_PROFILE="${AWS_PROFILE:-reinvent-2026}"
export AWS_REGION="${AWS_REGION:-us-west-2}"

if [ -f "$REPO_ROOT/.env" ]; then
  set -o allexport
  # shellcheck source=/dev/null
  source "$REPO_ROOT/.env"
  set +o allexport
fi

cd "$REPO_ROOT/src/infra"
npm install --silent

echo ""
echo "→ Destroying all stacks (reverse dependency order)..."

# AgentCoreStack must be destroyed before GatewayStack (Lambda invoke permission)
npx cdk destroy \
  MicrovmImageStack \
  ObservabilityStack \
  LifecycleStack \
  AgentCoreStack \
  GatewayStack \
  StorageStack \
  --profile "$AWS_PROFILE" \
  --force 2>&1

echo ""
echo "→ Removing CDK synthesised output..."
rm -rf "$REPO_ROOT/src/infra/cdk.out"

echo ""
echo "→ Removing stack outputs..."
rm -f "$REPO_ROOT/demo/stack-outputs.json"

echo ""
echo "================================================="
echo "  ✓ All infrastructure destroyed"
echo ""
echo "  To redeploy: ./up.sh"
echo "================================================="
