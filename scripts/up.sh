#!/usr/bin/env bash
# up.sh — deploy everything with one command
#
# Deploys all CDK stacks and builds the Lambda MicroVM image.
# Run this on a fresh account or after ./teardown.sh.
#
# What gets deployed:
#   StorageStack       — DynamoDB (sessions + cost), S3 artifacts, SSM
#   GatewayStack       — session-manager Lambda (NodejsFunction/esbuild)
#   AgentCoreStack     — Cedar PolicyEngine + Policy + Gateway + 3 GatewayTargets
#   LifecycleStack     — EventBridge + lifecycle-handler Lambda
#   ObservabilityStack — CloudWatch log groups, X-Ray, session dashboard
#   MicrovmImageStack  — IAM roles + Lambda MicroVM image build
#
# Prerequisites:
#   export AWS_PROFILE=reinvent-2026
#   export LANGFUSE_PUBLIC_KEY=pk-lf-...
#   export LANGFUSE_SECRET_KEY=sk-lf-...
#   export AWS_REGION=us-west-2
#
# Or put those in a .env file at the repo root.
#
# Total deploy time: ~10-15 minutes (MicroVM image build is the slow step).

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "================================================="
echo "  lambda-microvms-multi-tenant-agents — Deploy"
echo "================================================="
echo ""

# Load .env if present
if [ -f "$REPO_ROOT/.env" ]; then
  set -o allexport
  # shellcheck source=/dev/null
  source "$REPO_ROOT/.env"
  set +o allexport
  echo "✓ Loaded .env"
fi

export AWS_PROFILE="${AWS_PROFILE:-}"
export AWS_REGION="${AWS_REGION:-us-west-2}"

if [ -z "${LANGFUSE_PUBLIC_KEY:-}" ] || [ -z "${LANGFUSE_SECRET_KEY:-}" ]; then
  echo "✗ Langfuse keys required."
  echo "  export LANGFUSE_PUBLIC_KEY=pk-lf-..."
  echo "  export LANGFUSE_SECRET_KEY=sk-lf-..."
  exit 1
fi

# ── Step 0a: Install Lambda MicroVMs CLI service model ───────────────────────
echo "Step 0a — Install Lambda MicroVMs CLI service model"
SERVICE_MODEL_SRC="$REPO_ROOT/src/lambdas/session-manager/service-models/lambda-microvms.json"
SERVICE_MODEL_DST=~/.aws/models/lambda-microvms/2025-09-09/service-2.json
mkdir -p "$(dirname "$SERVICE_MODEL_DST")"
cp "$SERVICE_MODEL_SRC" "$SERVICE_MODEL_DST"
echo "✓ Lambda MicroVMs CLI service model installed"
echo ""

# ── Step 0b: Set up Python venv for demo scripts ─────────────────────────────
echo "Step 0b — Set up Python venv (demo scripts + microvm agent)"
cd "$REPO_ROOT/src/microvm"
uv sync --extra test --quiet
cd "$REPO_ROOT"
echo "✓ Python venv ready at src/microvm/.venv"
echo ""

# ── Step 1: Pre-flight ────────────────────────────────────────────────────
echo "Step 1/4 — Pre-flight"
"$REPO_ROOT/demo/preflight.sh"
echo ""

# ── Step 2: Deploy CDK stacks ────────────────────────────────────────────
echo "Step 2/4 — Deploy CDK stacks"
cd "$REPO_ROOT/src/infra"
npm install --silent

npx cdk deploy \
  StorageStack \
  GatewayStack \
  AgentCoreStack \
  LifecycleStack \
  ObservabilityStack \
  --profile "$AWS_PROFILE" \
  --require-approval never \
  --outputs-file "$REPO_ROOT/demo/stack-outputs.json"

echo ""
echo "✓ CDK stacks deployed:"
echo "    StorageStack         DynamoDB + S3 + SSM"
echo "    GatewayStack         session-manager Lambda"
echo "    AgentCoreStack       Cedar PolicyEngine + Policy + Gateway + 3 targets"
echo "    LifecycleStack       EventBridge + lifecycle-handler Lambda"
echo "    ObservabilityStack   CloudWatch + X-Ray + dashboard"
echo ""

# ── Step 3: Build and deploy MicroVM image ───────────────────────────────
echo "Step 3/4 — Build Lambda MicroVM image"
echo "  (This takes 5-10 minutes — builds the Firecracker image)"
# CDK_DEPLOY_ACCOUNT must be set for build-microvm-image.ts.
# 00-preflight.sh exports it in its own subprocess — re-derive it here.
export CDK_DEPLOY_ACCOUNT="$(aws sts get-caller-identity --query Account --output text --profile "$AWS_PROFILE" --region "$AWS_REGION")"
export CDK_DEPLOY_REGION="$AWS_REGION"
# Use ts-node from src/infra/node_modules — avoids stale globally-cached
# ts-node that is incompatible with Node.js 26.
cd "$REPO_ROOT"
src/infra/node_modules/.bin/ts-node scripts/build-microvm-image.ts
echo ""

# ── Step 4: Deploy MicroVM image stack ───────────────────────────────────
echo "Step 4/4 — Deploy MicrovmImageStack"
cd "$REPO_ROOT/src/infra"
npx cdk deploy MicrovmImageStack \
  --profile "$AWS_PROFILE" \
  --require-approval never \
  --outputs-file "$REPO_ROOT/demo/stack-outputs.json"

echo ""
echo "================================================="
echo "  ✓ All infrastructure deployed"
echo ""
echo "  AgentCore Gateway:  see demo/stack-outputs.json → AgentCoreStack.GatewayUrl"
echo "  Langfuse project:   https://us.cloud.langfuse.com (reinvent-2026-microvms)"
echo "  CloudWatch:         https://us-west-2.console.aws.amazon.com/cloudwatch"
echo ""
echo "  Run evidence capture:"
echo "    ./demo/run-workspace-42.sh"
echo "    ./demo/run-workspace-17.sh  (separate terminal)"
echo "    ./demo/prove-isolation.sh"
echo ""
echo "  Tear down:"
echo "    ./teardown.sh"
echo "================================================="
