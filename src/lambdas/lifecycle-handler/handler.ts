/**
 * lifecycle-handler/handler.ts
 *
 * Processes Lambda MicroVM lifecycle events from EventBridge.
 * Updates DynamoDB session state and writes cost attribution records.
 *
 * Events handled:
 *   ACTIVE    → update session state
 *   SUSPENDED → update session state + record suspended_at timestamp
 *   RESUMED   → update session state + record resumed_at timestamp
 *   EXPIRED   → update session state + trigger cleanup
 *   TERMINATED → update session state + write cost record
 */
import {
  DynamoDBClient,
  UpdateItemCommand,
  PutItemCommand,
  QueryCommand,
} from '@aws-sdk/client-dynamodb';

const ddb = new DynamoDBClient({ region: process.env.AWS_REGION_NAME ?? 'us-west-2' });

const SESSION_TABLE = process.env.SESSION_TABLE_NAME!;
const COST_TABLE = process.env.COST_TABLE_NAME!;
const SESSION_TABLE_MICROVM_GSI = process.env.SESSION_TABLE_MICROVM_GSI_NAME ?? 'microvm-id-index';

// Lambda MicroVMs pricing rates — configured via environment variables in lifecycle-stack.ts.
// Set MICROVM_ACTIVE_COST_PER_SECOND and MICROVM_SUSPENDED_COST_PER_SECOND once
// Lambda MicroVMs pricing is published. Defaults to 0 (records durations but not cost).
const ACTIVE_COST_PER_SECOND = parseFloat(process.env.MICROVM_ACTIVE_COST_PER_SECOND ?? '0');
const SUSPENDED_COST_PER_SECOND = parseFloat(process.env.MICROVM_SUSPENDED_COST_PER_SECOND ?? '0');

interface LifecycleEvent {
  source: string;
  'detail-type': string;
  detail: {
    microvmId: string;
    tenantId?: string;      // may be absent depending on service event schema
    sessionId?: string;     // may be absent depending on service event schema
    state: 'ACTIVE' | 'SUSPENDED' | 'RESUMED' | 'EXPIRED' | 'TERMINATED';
    timestamp: string;
    activeSeconds?: number;
    suspendedSeconds?: number;
  };
}

export async function handler(event: LifecycleEvent): Promise<void> {
  const { microvmId, state, timestamp, activeSeconds, suspendedSeconds } = event.detail;

  // tenantId/sessionId may not be present in the service EventBridge payload.
  // If absent, look them up from DynamoDB using the microvm-id-index GSI.
  let tenantId = event.detail.tenantId ?? '';
  let sessionId = event.detail.sessionId ?? '';

  if (!tenantId || !sessionId) {
    const owner = await lookupSessionByMicrovmId(microvmId);
    if (!owner) {
      // Race condition: MicroVM became ACTIVE faster than session-manager's putSession wrote
      // the session record (normal for the first ACTIVE event). Subsequent events (SUSPENDED,
      // RESUMED, TERMINATED) will find the record once putSession has completed.
      //
      // For TERMINATED events this is more serious — cost data (activeSeconds, suspendedSeconds)
      // is only available in this event and will be lost if we silently skip.
      // Log at ERROR level so it can be investigated and replayed from the DLQ.
      const logLevel = state === 'TERMINATED' ? 'ERROR' : 'WARN';
      console[logLevel === 'ERROR' ? 'error' : 'warn'](JSON.stringify({
        level: logLevel,
        event: 'LIFECYCLE_SKIP',
        reason: 'no session record found for microvmId — race condition or orphaned MicroVM',
        microvmId,
        state,
        activeSeconds,
        suspendedSeconds,
      }));
      return;
    }
    tenantId = owner.tenantId;
    sessionId = owner.sessionId;
  }

  console.log(JSON.stringify({ event: 'LIFECYCLE', tenantId, sessionId, state, microvmId }));

  switch (state) {
    case 'ACTIVE':
      await updateState(tenantId, sessionId, 'ACTIVE', { active_at: timestamp });
      break;

    case 'SUSPENDED':
      await updateState(tenantId, sessionId, 'SUSPENDED', { suspended_at: timestamp });
      break;

    case 'RESUMED':
      await updateState(tenantId, sessionId, 'ACTIVE', { resumed_at: timestamp });
      break;

    case 'EXPIRED':
      await updateState(tenantId, sessionId, 'EXPIRED', { expired_at: timestamp });
      break;

    case 'TERMINATED':
      await updateState(tenantId, sessionId, 'TERMINATED', { terminated_at: timestamp });
      await writeCostRecord(tenantId, sessionId, microvmId, activeSeconds, suspendedSeconds);
      break;
  }
}

async function updateState(
  tenantId: string,
  sessionId: string,
  state: string,
  extra: Record<string, string>,
): Promise<void> {
  const extraExpressions = Object.entries(extra)
    .map(([k]) => `#${k} = :${k}`)
    .join(', ');

  const attrNames: Record<string, string> = { '#s': 'state' };
  const attrValues: Record<string, { S: string }> = { ':s': { S: state } };

  Object.entries(extra).forEach(([k, v]) => {
    attrNames[`#${k}`] = k;
    attrValues[`:${k}`] = { S: v };
  });

  await ddb.send(new UpdateItemCommand({
    TableName: SESSION_TABLE,
    Key: {
      tenant_id: { S: tenantId },
      session_id: { S: sessionId },
    },
    UpdateExpression: `SET #s = :s${extraExpressions ? ', ' + extraExpressions : ''}`,
    ExpressionAttributeNames: attrNames,
    ExpressionAttributeValues: attrValues,
  }));
}

async function writeCostRecord(
  tenantId: string,
  sessionId: string,
  microvmId: string,
  activeSeconds: number = 0,
  suspendedSeconds: number = 0,
): Promise<void> {
  // cost_usd is calculated from configurable per-second rates.
  // Set MICROVM_ACTIVE_COST_PER_SECOND and MICROVM_SUSPENDED_COST_PER_SECOND in
  // lifecycle-stack environment once Lambda MicroVMs pricing is published.
  // Until then, cost_usd records 0 but active_seconds + suspended_seconds are accurate.
  const costUsd = activeSeconds * ACTIVE_COST_PER_SECOND + suspendedSeconds * SUSPENDED_COST_PER_SECOND;

  await ddb.send(new PutItemCommand({
    TableName: COST_TABLE,
    Item: {
      tenant_id: { S: tenantId },
      session_id: { S: sessionId },
      microvm_id: { S: microvmId },
      active_seconds: { N: String(activeSeconds) },
      suspended_seconds: { N: String(suspendedSeconds) },
      terminated_at: { N: String(Date.now()) },
      cost_usd: { N: String(Number(costUsd.toFixed(8))) },
    },
  }));
}

/**
 * Look up tenant_id + session_id by microvm_id using the microvm-id-index GSI.
 * Returns null if no session record exists (race condition on first ACTIVE event).
 */
async function lookupSessionByMicrovmId(
  microvmId: string,
): Promise<{ tenantId: string; sessionId: string } | null> {
  const result = await ddb.send(new QueryCommand({
    TableName: SESSION_TABLE,
    IndexName: SESSION_TABLE_MICROVM_GSI,
    KeyConditionExpression: 'microvm_id = :mid',
    ExpressionAttributeValues: { ':mid': { S: microvmId } },
    Limit: 1,
    ProjectionExpression: 'tenant_id, session_id',
  }));

  if (!result.Items || result.Items.length === 0) return null;
  const item = result.Items[0];
  return {
    tenantId: item.tenant_id?.S ?? '',
    sessionId: item.session_id?.S ?? '',
  };
}
