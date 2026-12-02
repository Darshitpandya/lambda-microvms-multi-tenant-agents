#!/usr/bin/env bash
# 04-run-workspace-42.sh — full end-to-end flow for workspace-42
#
# Runs: ingest_documents → build_index → [waits for SUSPENDED]
#       → query_index after real resume
#
# Evidence → Slide 16: State Continuity In Action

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

echo "=== workspace-42: Full End-to-End Flow ==="
echo "  AWS_PROFILE: $PROFILE"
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

DOCS=$(python3 "$REPO_ROOT/scripts/generate-docs.py" --count 10 --format json)
INGEST_PAYLOAD="{\"tenantId\":\"workspace-42\",\"sessionId\":\"ws42-contract-review-q4-2026\",\"toolName\":\"ingest_documents\",\"toolInput\":{\"documents\":$DOCS,\"session_id\":\"ws42-contract-review-q4-2026\"}}"

echo "→ Step 1: ingest_documents (workspace-42, ws42-contract-review-q4-2026)..."
aws lambda invoke \
  --function-name "$SESSION_MANAGER_ARN" \
  --payload "$INGEST_PAYLOAD" \
  --cli-binary-format raw-in-base64-out \
  --cli-read-timeout 650 \
  --region "$REGION" ${PROFILE:+--profile "$PROFILE"} /tmp/w42-ingest.json
cat /tmp/w42-ingest.json
echo ""

echo "→ Step 2: build_index (workspace-42, ws42-contract-review-q4-2026)..."
aws lambda invoke \
  --function-name "$SESSION_MANAGER_ARN" \
  --payload '{"tenantId":"workspace-42","sessionId":"ws42-contract-review-q4-2026","toolName":"build_index","toolInput":{"session_id":"ws42-contract-review-q4-2026"}}' \
  --cli-binary-format raw-in-base64-out \
  --cli-read-timeout 650 \
  --region "$REGION" ${PROFILE:+--profile "$PROFILE"} /tmp/w42-build.json
cat /tmp/w42-build.json
echo ""

echo "→ Waiting for MicroVM to suspend (polling MicroVM state directly)..."
echo "  Max wait: 15 minutes. Check Langfuse while waiting."
echo ""

SESSION_TABLE="microvms-session-store"

MICROVM_ID=$(aws dynamodb get-item \
  --table-name "$SESSION_TABLE" \
  --key '{"tenant_id":{"S":"workspace-42"},"session_id":{"S":"ws42-contract-review-q4-2026"}}' \
  --query 'Item.microvm_id.S' \
  --output text \
  --region "$REGION" \
  ${PROFILE:+--profile "$PROFILE"} 2>/dev/null || echo "")

if [ -z "$MICROVM_ID" ]; then
  echo "✗ Could not find MicroVM ID in session store. Check DynamoDB."
  exit 1
fi
echo "  MicroVM: $MICROVM_ID"

WAIT_START=$(date +%s)
WAIT_MAX=900

while true; do
  NOW=$(date +%s)
  ELAPSED=$(( NOW - WAIT_START ))
  if [ $ELAPSED -ge $WAIT_MAX ]; then
    echo "✗ Timed out waiting for SUSPENDED after ${WAIT_MAX}s"
    exit 1
  fi

  VM_STATE=$(aws lambda-microvms get-microvm \
    --microvm-id "$MICROVM_ID" \
    --query 'state' \
    --output text \
    --region "$REGION" \
    ${PROFILE:+--profile "$PROFILE"} 2>/dev/null || echo "UNKNOWN")

  if [ "$VM_STATE" = "SUSPENDED" ]; then
    echo "  ✓ MicroVM SUSPENDED (${ELAPSED}s elapsed)"
    break
  else
    echo "  MicroVM: $VM_STATE — waiting... (${ELAPSED}s elapsed)"
    sleep 10
  fi
done
echo ""

echo "→ Step 3: query_index after suspension — this is the Slide 16 payoff"
aws lambda invoke \
  --function-name "$SESSION_MANAGER_ARN" \
  --payload '{"tenantId":"workspace-42","sessionId":"ws42-contract-review-q4-2026","toolName":"query_index","toolInput":{"query":"What are the key liability clauses in our 2026 vendor contracts?","session_id":"ws42-contract-review-q4-2026"}}' \
  --cli-binary-format raw-in-base64-out \
  --cli-read-timeout 650 \
  --region "$REGION" ${PROFILE:+--profile "$PROFILE"} /tmp/w42-query.json
cat /tmp/w42-query.json
echo ""

echo "======================================================="
echo "  LANGFUSE SESSION URL:"
echo "  https://us.cloud.langfuse.com → Sessions → microvms-sessions"
echo "  Look for: workspace-42 / ws42-contract-review-q4-2026"
echo "  Should show: SUSPENDED span, RESUMED span, query_index ✓"
echo "======================================================="
echo ""
echo "  TAKE SCREENSHOT → demo/evidence/slide-16-state-continuity.png"
