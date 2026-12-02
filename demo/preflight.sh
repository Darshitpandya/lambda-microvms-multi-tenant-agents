#!/usr/bin/env bash
# 00-preflight.sh — pre-flight checks before any deployment
# Safe to run multiple times.
#
# Reads credentials from your .env file (or environment).
# Copy .env.example to .env and fill in your values before running.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

# Load .env from repo root if present (and not already loaded by up.sh)
if [ -f "$REPO_ROOT/.env" ]; then
  set -o allexport
  # shellcheck source=/dev/null
  source "$REPO_ROOT/.env"
  set +o allexport
fi

PROFILE="${AWS_PROFILE:-}"
REGION="${AWS_REGION:-us-west-2}"

echo "=== Lambda MicroVMs Multi-Tenant Agents — Pre-flight Checks ==="
echo "  AWS_PROFILE: $PROFILE"
echo "  AWS_REGION:  $REGION"
echo ""

# 1. AWS credentials
echo "→ Checking AWS credentials..."
IDENTITY=$(aws sts get-caller-identity ${PROFILE:+--profile "$PROFILE"} --output json 2>&1) || {
  echo "✗ AWS credentials not found for profile '$PROFILE'"
  echo "  Run: aws configure --profile $PROFILE"
  echo "  Or set AWS_PROFILE in your .env file."
  exit 1
}
ACCOUNT=$(echo "$IDENTITY" | python3 -c "import sys, json; print(json.load(sys.stdin)['Account'])")
echo "  ✓ Account: $ACCOUNT"

# Export for CDK — never hardcode account ID in a public repo
export CDK_DEPLOY_ACCOUNT="$ACCOUNT"
export CDK_DEPLOY_REGION="$REGION"
echo "  ✓ CDK_DEPLOY_ACCOUNT=$ACCOUNT exported"

# 2. Region
if [ "$REGION" != "us-west-2" ]; then
  echo "  ✗ Wrong region. Lambda MicroVMs + Langfuse US both require us-west-2"
  echo "  Set AWS_REGION=us-west-2 in your .env file."
  exit 1
fi
echo "  ✓ Region: us-west-2"

# 3. Langfuse keys
echo "→ Checking Langfuse environment variables..."
if [ -z "${LANGFUSE_PUBLIC_KEY:-}" ]; then
  echo "  ✗ LANGFUSE_PUBLIC_KEY not set"
  echo "  Get from: https://us.cloud.langfuse.com → Settings → API Keys"
  echo "  Add to your .env file: LANGFUSE_PUBLIC_KEY=pk-lf-..."
  exit 1
fi
if [ -z "${LANGFUSE_SECRET_KEY:-}" ]; then
  echo "  ✗ LANGFUSE_SECRET_KEY not set"
  echo "  Add to your .env file: LANGFUSE_SECRET_KEY=sk-lf-..."
  exit 1
fi
echo "  ✓ Langfuse keys present"

# LANGFUSE_BASE_URL — defaults to US cloud; override in .env for EU (https://eu.cloud.langfuse.com)
LANGFUSE_BASE_URL="${LANGFUSE_BASE_URL:-https://us.cloud.langfuse.com}"
echo "  ✓ Langfuse base URL: $LANGFUSE_BASE_URL"

# 4. SSM — set Langfuse keys and base URL in parameter store
echo "→ Setting Langfuse config in SSM Parameter Store..."
aws ssm put-parameter \
  --name "/microvms/langfuse/public-key" \
  --value "$LANGFUSE_PUBLIC_KEY" \
  --type "SecureString" \
  --overwrite \
  --region "$REGION" \
  ${PROFILE:+--profile "$PROFILE"} > /dev/null
aws ssm put-parameter \
  --name "/microvms/langfuse/secret-key" \
  --value "$LANGFUSE_SECRET_KEY" \
  --type "SecureString" \
  --overwrite \
  --region "$REGION" \
  ${PROFILE:+--profile "$PROFILE"} > /dev/null
aws ssm put-parameter \
  --name "/microvms/langfuse/base-url" \
  --value "$LANGFUSE_BASE_URL" \
  --type "String" \
  --overwrite \
  --region "$REGION" \
  ${PROFILE:+--profile "$PROFILE"} > /dev/null
echo "  ✓ Langfuse config stored in SSM (/microvms/langfuse/public-key, secret-key, base-url)"

# 5. CDK bootstrap
echo "→ Checking CDK bootstrap..."
BOOTSTRAP=$(aws cloudformation describe-stacks \
  --stack-name CDKToolkit \
  --region "$REGION" \
  ${PROFILE:+--profile "$PROFILE"} \
  --query 'Stacks[0].StackStatus' \
  --output text 2>/dev/null || echo "NOT_BOOTSTRAPPED")

if [ "$BOOTSTRAP" = "NOT_BOOTSTRAPPED" ]; then
  echo "  CDK not bootstrapped. Running bootstrap..."
  cd "$REPO_ROOT/src/infra" && npx cdk bootstrap "aws://$CDK_DEPLOY_ACCOUNT/$REGION" ${PROFILE:+--profile "$PROFILE"}
  echo "  ✓ CDK bootstrapped"
else
  echo "  ✓ CDK already bootstrapped ($BOOTSTRAP)"
fi

# 6. Required tools
echo "→ Checking required tools..."
for tool in node npm python3 docker uv; do
  if command -v "$tool" &> /dev/null; then
    echo "  ✓ $tool: $(command -v $tool)"
  else
    echo "  ✗ $tool not found"
    case "$tool" in
      uv)     echo "    Install: curl -LsSf https://astral.sh/uv/install.sh | sh   or: brew install uv" ;;
      docker) echo "    Install: https://docs.docker.com/get-docker/" ;;
      node)   echo "    Install: https://nodejs.org/en/download/ (v20+)" ;;
    esac
    exit 1
  fi
done

# 7a. Lambda MicroVMs CLI service model
echo "→ Checking Lambda MicroVMs CLI service model..."
SERVICE_MODEL_SRC="$REPO_ROOT/src/lambdas/session-manager/service-models/lambda-microvms.json"
SERVICE_MODEL_DST=~/.aws/models/lambda-microvms/2025-09-09/service-2.json
if aws lambda-microvms help > /dev/null 2>&1; then
  echo "  ✓ Lambda MicroVMs CLI service model: installed"
else
  echo "  Installing Lambda MicroVMs CLI service model..."
  mkdir -p "$(dirname "$SERVICE_MODEL_DST")"
  cp "$SERVICE_MODEL_SRC" "$SERVICE_MODEL_DST"
  echo "  ✓ Lambda MicroVMs CLI service model: installed to $SERVICE_MODEL_DST"
fi

# 7b. Python venv for demo scripts
echo "→ Checking Python venv..."
VENV_PATH="$REPO_ROOT/src/microvm/.venv"
if [ -d "$VENV_PATH" ] && [ -f "$VENV_PATH/bin/python3" ]; then
  echo "  ✓ Python venv: $VENV_PATH"
else
  echo "  Setting up Python venv (uv sync)..."
  cd "$REPO_ROOT/src/microvm"
  uv sync --extra test --quiet
  cd "$REPO_ROOT"
  echo "  ✓ Python venv created: $VENV_PATH"
fi

# 7. CDK version — must be ≥2.200.0 with aws-bedrockagentcore module
echo "→ Checking CDK version..."
cd "$REPO_ROOT/src/infra" && npm install --silent 2>/dev/null; cd - > /dev/null
CDK_VERSION=$(node -e "const p=require('./src/infra/node_modules/aws-cdk-lib/package.json'); console.log(p.version)" 2>/dev/null || echo "unknown")
echo "  Installed: aws-cdk-lib@$CDK_VERSION"

# Confirm aws-bedrockagentcore constructs exist (CfnGateway required for AgentCoreStack)
AGENTCORE_OK=$(node -e "
try {
  const b = require('./src/infra/node_modules/aws-cdk-lib/aws-bedrockagentcore');
  const ok = typeof b.CfnGateway === 'function' && typeof b.CfnPolicyEngine === 'function';
  console.log(ok ? 'ok' : 'missing');
} catch(e) { console.log('missing'); }
" 2>/dev/null || echo "missing")

if [ "$AGENTCORE_OK" = "ok" ]; then
  echo "  ✓ aws-cdk-lib/aws-bedrockagentcore: CfnGateway, CfnPolicyEngine present"
else
  echo "  ✗ aws-cdk-lib/aws-bedrockagentcore constructs not found."
  echo "    AgentCoreStack requires CDK ≥2.200.0 with BedrockAgentCore CFN support."
  echo "    Run: cd src/infra && npm install aws-cdk-lib@latest"
  exit 1
fi

echo ""
echo "✓ All pre-flight checks passed. Ready to deploy."
echo ""
echo "Next steps:"
echo "  1. ./demo/deploy-platform.sh   — deploy CDK stacks"
echo "  2. ./demo/talk-evidence/capture-slide3-broken-state.py — capture Slide 3 (ONE-TIME)"
