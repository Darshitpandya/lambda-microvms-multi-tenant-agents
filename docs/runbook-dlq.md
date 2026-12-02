# Runbook: Lifecycle Event DLQ Recovery

**Alarm:** `microvms-lifecycle-dlq-depth` fires when messages appear in `microvms-lifecycle-dlq`
**Dashboard:** CloudWatch → `microvms-session-lifecycle` → Lifecycle Handler Errors widget

---

## What This Means

The `microvms-lifecycle-handler` Lambda failed to process one or more MicroVM lifecycle events. EventBridge retried twice, then parked the event in the DLQ.

Consequences by event type:

| Event in DLQ | Impact |
|---|---|
| `ACTIVE` | `active_at` timestamp missing in session record. Operational gap only — session still works. |
| `SUSPENDED` | `suspended_at` timestamp missing. Langfuse session timeline shows gap without timestamp annotation. |
| `RESUMED` | `resumed_at` missing. Session DynamoDB state may still show SUSPENDED (session-manager handles this correctly via its own state check). |
| `EXPIRED` | Session state stuck at ACTIVE/SUSPENDED. Next tool call will attempt to resume a non-existent MicroVM and fail with "session expired" once it tries to start a new MicroVM with the same session ID. |
| **`TERMINATED`** | **Most critical.** `active_seconds`, `suspended_seconds`, and `cost_usd` are never written to `microvms-cost-attribution`. Cost data for this session is permanently lost unless replayed from DLQ. |

---

## Triage

```bash
# Check DLQ depth
aws sqs get-queue-attributes \
  --queue-url $(aws sqs get-queue-url --queue-name microvms-lifecycle-dlq --query QueueUrl --output text) \
  --attribute-names ApproximateNumberOfMessages \
  --region us-west-2 --profile <your-profile>

# Check lifecycle-handler recent errors
aws logs filter-log-events \
  --log-group-name /aws/lambda/microvms-lifecycle-handler \
  --filter-pattern "ERROR" \
  --start-time $(date -d '1 hour ago' +%s000) \
  --region us-west-2 --profile <your-profile>
```

---

## Recovery: Replay from DLQ

The Lambda MicroVMs EventBridge events are idempotent at the DynamoDB level (all updates use `SET`, not conditional checks), so replaying is safe.

```bash
# 1. Get DLQ URL
DLQ_URL=$(aws sqs get-queue-url \
  --queue-name microvms-lifecycle-dlq \
  --query QueueUrl --output text \
  --region us-west-2 --profile <your-profile>)

# 2. Receive messages from DLQ (up to 10 at a time)
MESSAGES=$(aws sqs receive-message \
  --queue-url "$DLQ_URL" \
  --max-number-of-messages 10 \
  --attribute-names All \
  --region us-west-2 --profile <your-profile>)

# 3. For each message, re-invoke the lifecycle handler directly
# (extract body from each message and call Lambda directly)
echo "$MESSAGES" | python3 -c "
import json, sys, boto3
data = json.load(sys.stdin)
client = boto3.client('lambda', region_name='us-west-2')
for msg in data.get('Messages', []):
    # DLQ message body contains the original EventBridge event
    body = json.loads(msg['Body'])
    response = client.invoke(
        FunctionName='microvms-lifecycle-handler',
        InvocationType='RequestResponse',
        Payload=json.dumps(body).encode(),
    )
    result = json.loads(response['Payload'].read())
    print(f'Receipt: {msg[\"ReceiptHandle\"][:20]}... Status: {response[\"StatusCode\"]}')
    if response['StatusCode'] == 200:
        # Delete the message from DLQ on success
        import subprocess
        subprocess.run(['aws', 'sqs', 'delete-message',
            '--queue-url', '$DLQ_URL',
            '--receipt-handle', msg['ReceiptHandle'],
            '--region', 'us-west-2', '--profile', '<your-profile>'])
"
```

---

## Root Cause Investigation

Common causes of lifecycle-handler failures:

1. **DynamoDB throttling** — `ProvisionedThroughputExceededException` or `RequestLimitExceeded`. Check DynamoDB metrics. The table uses PAY_PER_REQUEST so this is rare; a sudden burst of TERMINATED events could cause it.

2. **Cold-start timeout** — 10-second Lambda timeout. If `lookupSessionByMicrovmId` (GSI query) is slow, the handler may time out. Increase `timeout` in `lifecycle-stack.ts` if this recurs.

3. **KMS key policy issue** — If the lifecycle-handler Lambda's execution role was recently changed, the KMS key policy may need updating. Check CloudTrail for `kms:Decrypt` access denied events.

4. **Race condition on first ACTIVE** — MicroVM became ACTIVE before `putSession` completed. This is expected for first ACTIVE events and is handled gracefully (logs WARN, not ERROR). Only TERMINATED events log at ERROR level and require replay.

---

## Prevention

The DLQ has 14-day retention. For a production deployment, set up an SNS topic on the `microvms-lifecycle-dlq-depth` alarm to notify on-call engineering within minutes of a TERMINATED event being parked.
