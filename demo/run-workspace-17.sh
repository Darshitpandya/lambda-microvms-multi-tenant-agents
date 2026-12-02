#!/usr/bin/env bash
# 05-run-workspace-17.sh — run workspace-17 simultaneously with workspace-42
# → Langfuse Sessions list shows both sessions → Slide 11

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

echo "=== workspace-17: Parallel Flow (run simultaneously with 04) ==="
echo "  AWS_PROFILE: $PROFILE"
echo "Run this in a second terminal while 04 is running."
echo ""

SESSION_MANAGER_ARN=$(python3 -c "
import json
with open('${SCRIPT_DIR}/stack-outputs.json') as f:
    outputs = json.load(f)
print(outputs.get('GatewayStack', {}).get('SessionManagerArn', ''))
")

if [ -z "$SESSION_MANAGER_ARN" ]; then
  echo "✗ SessionManagerArn not found in stack-outputs.json"
  echo "  Run ./demo/deploy-platform.sh first (or ./up.sh)."
  exit 1
fi

DOCS=$(python3 "$REPO_ROOT/scripts/generate-docs.py" --count 5 --format json)

echo "→ ingest_documents (workspace-17, ws17-msa-review-q4-2026)..."
aws lambda invoke \
  --function-name "$SESSION_MANAGER_ARN" \
  --payload "{\"tenantId\":\"workspace-17\",\"sessionId\":\"ws17-msa-review-q4-2026\",\"toolName\":\"ingest_documents\",\"toolInput\":{\"documents\":$DOCS,\"session_id\":\"ws17-msa-review-q4-2026\"}}" \
  --cli-binary-format raw-in-base64-out \
  --cli-read-timeout 650 \
  --region "$REGION" ${PROFILE:+--profile "$PROFILE"} /tmp/w17-ingest.json
cat /tmp/w17-ingest.json
echo ""

echo "→ build_index (workspace-17, ws17-msa-review-q4-2026)..."
aws lambda invoke \
  --function-name "$SESSION_MANAGER_ARN" \
  --payload '{"tenantId":"workspace-17","sessionId":"ws17-msa-review-q4-2026","toolName":"build_index","toolInput":{"session_id":"ws17-msa-review-q4-2026"}}' \
  --cli-binary-format raw-in-base64-out \
  --cli-read-timeout 650 \
  --region "$REGION" ${PROFILE:+--profile "$PROFILE"} /tmp/w17-build.json
cat /tmp/w17-build.json
echo ""

echo "======================================================="
echo "  Check Langfuse Sessions list — both workspaces visible:"
echo "  workspace-42: ACTIVE (or SUSPENDED)"
echo "  workspace-17: ACTIVE"
echo ""
echo "  → Slide 11: Multi-Tenant Architecture screenshot"
echo "  TAKE SCREENSHOT → demo/evidence/slide-11-two-sessions.png"
echo "======================================================="
