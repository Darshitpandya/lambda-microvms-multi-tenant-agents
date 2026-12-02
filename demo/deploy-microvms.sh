#!/usr/bin/env bash
# 03-deploy-microvms.sh — deploy MicrovmImageStack
#
# *** Run ONLY after demo/evidence/slide-03-hook-broken.png is saved ***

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

if [ ! -f "$SCRIPT_DIR/evidence/slide-03-hook-broken.png" ]; then
  echo "✗ Hook screenshot not found at demo/evidence/slide-03-hook-broken.png"
  echo "  Run 02-capture-hook-screenshot.sh first and save the screenshot."
  exit 1
fi

echo "→ Hook screenshot confirmed. Deploying MicrovmImageStack..."
echo "  AWS_PROFILE: $PROFILE"

cd "$REPO_ROOT/src/infra"
npx cdk deploy MicrovmImageStack \
  ${PROFILE:+--profile "$PROFILE"} \
  --require-approval never

echo ""
echo "✓ MicroVM image deployed."
echo ""
echo "Next: Run 04 and 05 simultaneously:"
echo "  ./demo/run-workspace-42.sh &"
echo "  ./demo/run-workspace-17.sh"
