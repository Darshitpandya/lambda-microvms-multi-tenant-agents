/**
 * session-manager/handler.ts
 *
 * Lambda function invoked by AgentCore Gateway for every tool call.
 * Routes tenant tool calls to the correct Lambda MicroVM.
 *
 * Flow:
 *   1. Parse tenant_id and tool name from AgentCore event
 *   2. Look up session in DynamoDB
 *   3. ACTIVE    → proxy tool call to existing MicroVM
 *   4. SUSPENDED → resume MicroVM, wait for ACTIVE, proxy tool call
 *   5. None      → run new MicroVM with tenant context, proxy tool call
 *   6. Cedar denial → emit Langfuse ERROR span (Slide 14 evidence source)
 */
import {
  DynamoDBClient,
  GetItemCommand,
  PutItemCommand,
  UpdateItemCommand,
  QueryCommand,
} from '@aws-sdk/client-dynamodb';
import { SSMClient, GetParameterCommand } from '@aws-sdk/client-ssm';
import Langfuse from 'langfuse';
import { MicrovmClient } from './microvm-client';

const ddb = new DynamoDBClient({ region: process.env.AWS_REGION_NAME ?? 'us-west-2' });
const ssm = new SSMClient({ region: process.env.AWS_REGION_NAME ?? 'us-west-2' });
const microvmClient = new MicrovmClient();

const SESSION_TABLE = process.env.SESSION_TABLE_NAME!;
const SESSION_TABLE_GSI = process.env.SESSION_TABLE_GSI_NAME ?? 'session-id-index';
const IMAGE_ARN_PARAM = process.env.IMAGE_ARN_PARAM!;
const LANGFUSE_PUBLIC_KEY_PARAM = process.env.LANGFUSE_PUBLIC_KEY_PARAM!;
const LANGFUSE_SECRET_KEY_PARAM = process.env.LANGFUSE_SECRET_KEY_PARAM!;
const LANGFUSE_BASE_URL = process.env.LANGFUSE_BASE_URL ?? 'https://us.cloud.langfuse.com';

interface AgentCoreEvent {
  tenantId: string;
  sessionId: string;
  toolName: string;
  toolInput: Record<string, unknown>;
  authContext?: {
    principalId: string;
    allowed: boolean;
    denyReason?: string;
  };
}

// Lazy Langfuse client — initialised once per warm Lambda container.
// Keys fetched from SSM on first Cedar denial encountered.
let _langfuse: Langfuse | null = null;

async function getLangfuseClient(): Promise<Langfuse> {
  if (_langfuse) return _langfuse;
  const publicKey = await getSSMParam(LANGFUSE_PUBLIC_KEY_PARAM);
  const secretKey = await getSSMParam(LANGFUSE_SECRET_KEY_PARAM);
  _langfuse = new Langfuse({
    publicKey,
    secretKey,
    baseUrl: LANGFUSE_BASE_URL,
    // Flush immediately — denial path throws right after emitting
    flushAt: 1,
    flushInterval: 0,
  });
  return _langfuse;
}

export async function handler(event: AgentCoreEvent): Promise<unknown> {
  const { tenantId, sessionId, toolName, toolInput, authContext } = event;

  // X-Ray trace ID — added to Langfuse metadata so CloudWatch traces and
  // Langfuse session spans can be correlated without manual matching.
  const xrayTraceId = process.env._X_AMZN_TRACE_ID ?? '';

  // Cedar denial — emit Langfuse ERROR span (Slide 14 source) then throw.
  // Makes the denial visible in Langfuse session view alongside MicroVM spans.
  if (authContext && !authContext.allowed) {
    const denyReason = authContext.denyReason ?? 'session.tenant_id != principal.tenant_id';

    try {
      const lf = await getLangfuseClient();
      const trace = lf.trace({
        name: 'agent-session',
        sessionId,
        userId: tenantId,
        metadata: { tenant_id: tenantId, xray_trace_id: xrayTraceId },
      });
      const span = trace.span({
        // Layer 1 denial: Cedar evaluated the principal identity and the Gateway
        // injected authContext.allowed=false. Cedar DID run here.
        name: 'cedar_identity_denial',
        input: { tenantId, sessionId, denyReason },
        startTime: new Date(),
      });
      span.end({
        output: { denied: true, reason: denyReason },
        level: 'ERROR',
        statusMessage: denyReason,
      });
      await lf.flushAsync();
    } catch (langfuseErr) {
      console.error('Langfuse Cedar identity denial emit failed:', langfuseErr);
    }

    console.error(JSON.stringify({
      level: 'ERROR',
      event: 'CEDAR_IDENTITY_DENIAL',
      tenantId,
      sessionId,
      denyReason,
    }));

    throw new Error(`Access denied: ${denyReason}`);
  }

  // Look up existing session
  const session = await getSession(tenantId, sessionId);

  // Cross-tenant session access check (Layer 2 isolation — application code, not Cedar).
  // Cedar at the Gateway (Layer 1) enforces identity: which workspaces can call the platform.
  // Cedar cannot inspect session_id in the request body — that is application data.
  // This check enforces session ownership: which session each workspace can access.
  // If workspace-17 requests ws42-contract-review-q4-2026 (owned by workspace-42),
  // the GSI lookup returns workspace-42 and this Lambda emits session_ownership_denial.
  if (!session) {
    const ownerTenantId = await getSessionOwner(sessionId);
    if (ownerTenantId && ownerTenantId !== tenantId) {
      const denyReason = `session.tenant_id (${ownerTenantId}) != principal.tenant_id (${tenantId})`;
      try {
        const lf = await getLangfuseClient();
        const trace = lf.trace({
          name: 'agent-session',
          sessionId,
          userId: tenantId,
          metadata: { tenant_id: tenantId },
        });
        const span = trace.span({
          // Layer 2 denial: Cedar Layer 1 passed (workspace-17 is a permitted tenant).
          // The session belongs to a different workspace — this is an application-layer check.
          // Named session_ownership_denial (not cedar_denial) because Cedar did not produce this.
          name: 'session_ownership_denial',
          input: { tenantId, sessionId, denyReason },
          startTime: new Date(),
        });
        span.end({
          output: { denied: true, reason: denyReason },
          level: 'ERROR',
          statusMessage: denyReason,
        });
        await lf.flushAsync();
      } catch (langfuseErr) {
        console.error('Langfuse session ownership denial emit failed:', langfuseErr);
      }
      console.error(JSON.stringify({ level: 'ERROR', event: 'SESSION_OWNERSHIP_DENIAL', tenantId, sessionId, denyReason }));
      throw new Error(`Access denied: ${denyReason}`);
    }
  }

  let endpoint: string;
  // Track microvmId across all three branches so auth token always has a value.
  // Bug fix: session is null for new sessions — session?.microvmId ?? '' was ''
  // which caused createAuthToken to fail on the first tool call of every new session.
  let resolvedMicrovmId: string;

  if (session?.state === 'ACTIVE') {
    endpoint = session.endpoint;
    resolvedMicrovmId = session.microvmId;
  } else if (session?.state === 'EXPIRED' || session?.state === 'TERMINATED') {
    // Session has hit the 8-hour maximum lifecycle or was manually terminated.
    // The MicroVM and its in-process state (FAISS index) are gone.
    // Client must start a fresh session — there is no resume path.
    // This is a deliberate design constraint of Lambda MicroVMs (8-hour hard cap).
    throw new Error(
      `Session ${sessionId} has ${session.state.toLowerCase()}. ` +
      `The 8-hour maximum session lifetime has been reached. ` +
      `Start a new session and re-ingest documents to continue.`,
    );
  } else if (session?.state === 'SUSPENDED') {
    // RESUME PATH NOTE:
    // autoResumeEnabled: true in idlePolicy means the service also auto-resumes the
    // MicroVM when new traffic arrives at the endpoint. The explicit resumeMicrovm()
    // call here is belt-and-suspenders — it ensures resume happens even on direct
    // Lambda invocations that bypass the Gateway endpoint trigger.
    // Calling resumeMicrovm() on an already-resuming MicroVM is idempotent —
    // the service returns the current state without error.
    await microvmClient.resumeMicrovm(session.microvmId);
    endpoint = await waitForActive(tenantId, sessionId, session.microvmId);
    await updateSessionState(tenantId, sessionId, 'ACTIVE');
    resolvedMicrovmId = session.microvmId;
  } else {
    // No session — start a new MicroVM
    const imageArn = await getSSMParam(IMAGE_ARN_PARAM);
    const langfusePublicKey = await getSSMParam(LANGFUSE_PUBLIC_KEY_PARAM);
    const langfuseSecretKey = await getSSMParam(LANGFUSE_SECRET_KEY_PARAM);

    const runResult = await microvmClient.runMicrovm({
      imageArn,
      runHookPayload: {
        tenant_id: tenantId,
        session_id: sessionId,
        langfuse_public_key: langfusePublicKey,
        langfuse_secret_key: langfuseSecretKey,
        langfuse_base_url: LANGFUSE_BASE_URL,
        aws_region: process.env.AWS_REGION_NAME ?? 'us-west-2',
      },
      idlePolicy: {
        maxIdleDurationSeconds: Number(process.env.MICROVM_IDLE_TIMEOUT_SECONDS ?? 120),
        suspendedDurationSeconds: Number(process.env.MICROVM_SUSPENDED_DURATION_SECONDS ?? 28_800),
        autoResumeEnabled: true,
      },
      maximumDurationInSeconds: Number(process.env.MICROVM_MAX_DURATION_SECONDS ?? 28_800),
      // Egress connector ARN — required for internet access to Bedrock.
      // Without this, the MicroVM boots network-isolated and every boto3 call fails.
      egressConnectorArn: process.env.MICROVM_EGRESS_CONNECTOR_ARN,
      // Route MicroVM application logs to the per-tenant CloudWatch log group.
      logGroupName: `/microvms/${tenantId}`,
    });

    resolvedMicrovmId = runResult.microvmId;

    // Wait for ACTIVE — run_hook must complete before tool calls are valid.
    // On timeout, terminate the MicroVM to prevent an orphaned running instance
    // that bills indefinitely and cannot be reached through normal session routing.
    try {
      endpoint = await waitForActive(tenantId, sessionId, resolvedMicrovmId);
    } catch (waitErr) {
      console.error(JSON.stringify({
        level: 'ERROR',
        event: 'MICROVM_ACTIVATE_TIMEOUT',
        tenantId,
        sessionId,
        microvmId: resolvedMicrovmId,
      }));
      try { await microvmClient.terminateMicrovm(resolvedMicrovmId); } catch { /* best-effort */ }
      throw waitErr;
    }

    // Write session record. On failure, terminate the MicroVM — a running MicroVM
    // with no session record cannot be resumed or terminated through normal routing
    // (session-manager would start a fresh MicroVM on next call) and would bill
    // until its maximumDurationInSeconds expires.
    try {
      await putSession(tenantId, sessionId, resolvedMicrovmId, endpoint);
    } catch (dbErr) {
      console.error(JSON.stringify({
        level: 'ERROR',
        event: 'SESSION_ORPHAN_CLEANUP',
        tenantId,
        sessionId,
        microvmId: resolvedMicrovmId,
        reason: (dbErr as Error).message,
      }));
      try { await microvmClient.terminateMicrovm(resolvedMicrovmId); } catch { /* best-effort */ }
      throw dbErr;
    }
  }

  // Auth token is a map of header-name → header-value (returned by createAuthToken)
  const authHeaders = await microvmClient.createAuthToken(resolvedMicrovmId);

  // Proxy the tool call to the MicroVM HTTP server (:8080)
  const toolPath = toolPathFromName(toolName);
  return proxyToolCall(endpoint, toolPath, toolInput, authHeaders);
}

// ─── helpers ────────────────────────────────────────────────────────────────

function toolPathFromName(toolName: string): string {
  const paths: Record<string, string> = {
    ingest_documents: '/ingest',
    build_index: '/build',
    query_index: '/query',
  };
  return paths[toolName] ?? `/${toolName}`;
}

async function proxyToolCall(
  endpoint: string,
  path: string,
  input: Record<string, unknown>,
  authHeaders: Record<string, string>,
): Promise<unknown> {
  // Ensure endpoint has https:// prefix
  const base = endpoint.startsWith('http') ? endpoint : `https://${endpoint}`;

  const MAX_RETRIES = 3;
  const TIMEOUT_MS = 30_000;
  let lastError: Error = new Error('no attempts made');

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      // Per-attempt timeout via AbortController
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), TIMEOUT_MS);

      const response = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...authHeaders,
        },
        body: JSON.stringify(input),
        signal: controller.signal,
      });
      clearTimeout(timeoutId);

      if (!response.ok) {
        const body = await response.text();
        // 4xx = client error (bad request, not found) — not retryable
        if (response.status >= 400 && response.status < 500) {
          throw Object.assign(
            new Error(`MicroVM tool call failed: ${response.status} ${body}`),
            { retryable: false },
          );
        }
        // 5xx = server/transient error — retryable
        throw Object.assign(
          new Error(`MicroVM tool call transient error: ${response.status} ${body}`),
          { retryable: true },
        );
      }

      return response.json();
    } catch (err) {
      lastError = err as Error;
      const isRetryable = (err as any).retryable !== false && !(err instanceof SyntaxError);
      if (!isRetryable || attempt === MAX_RETRIES) throw lastError;
      // Exponential backoff: 500ms, 1s, 2s
      await new Promise(r => setTimeout(r, Math.min(500 * 2 ** (attempt - 1), 4000)));
      console.warn(JSON.stringify({
        level: 'WARN',
        event: 'PROXY_RETRY',
        attempt,
        path,
        error: lastError.message,
      }));
    }
  }
  throw lastError;
}

async function getSession(tenantId: string, sessionId: string) {
  const result = await ddb.send(new GetItemCommand({
    TableName: SESSION_TABLE,
    Key: {
      tenant_id: { S: tenantId },
      session_id: { S: sessionId },
    },
  }));

  if (!result.Item) return null;

  return {
    state: result.Item.state?.S,
    endpoint: result.Item.endpoint?.S ?? '',
    microvmId: result.Item.microvm_id?.S ?? '',
  };
}

async function putSession(
  tenantId: string,
  sessionId: string,
  microvmId: string,
  endpoint: string,
): Promise<void> {
  await ddb.send(new PutItemCommand({
    TableName: SESSION_TABLE,
    Item: {
      tenant_id: { S: tenantId },
      session_id: { S: sessionId },
      state: { S: 'ACTIVE' },
      microvm_id: { S: microvmId },
      endpoint: { S: endpoint },
      created_at: { N: String(Date.now()) },
    },
  }));
}

async function updateSessionState(
  tenantId: string,
  sessionId: string,
  state: string,
): Promise<void> {
  await ddb.send(new UpdateItemCommand({
    TableName: SESSION_TABLE,
    Key: {
      tenant_id: { S: tenantId },
      session_id: { S: sessionId },
    },
    UpdateExpression: 'SET #s = :s',
    ExpressionAttributeNames: { '#s': 'state' },
    ExpressionAttributeValues: { ':s': { S: state } },
  }));
}

async function waitForActive(
  tenantId: string,
  sessionId: string,
  microvmId: string,
  maxWaitMs = 540_000,  // 540s (9 min) — first cold boot can take 3-5 min on a fresh execution environment
): Promise<string> {
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    const vm = await microvmClient.getMicrovm(microvmId);
    // Only return when ACTIVE — the MicroVM is fully booted and hooks complete.
    // Do NOT return on SUSPENDED: proxyToolCall has a 30s timeout and auto-resume
    // from SUSPENDED can take longer. Returning SUSPENDED endpoint would cause
    // the proxy call to time out silently on every resume path.
    if (vm.state === 'RUNNING') return vm.endpoint;
    if (vm.state === 'TERMINATED') throw new Error(`MicroVM ${microvmId} terminated: ${(vm as any).stateReason ?? 'unknown'}`);
    await new Promise(r => setTimeout(r, 3000));   // poll every 3 s
  }
  throw new Error(`Timed out (540s) waiting for MicroVM ${microvmId} to become RUNNING`);
}

async function getSSMParam(name: string): Promise<string> {
  const result = await ssm.send(new GetParameterCommand({
    Name: name,
    WithDecryption: true,
  }));
  return result.Parameter?.Value ?? '';
}

/**
 * Query the session-id-index GSI to find which tenant owns a given session_id.
 * Returns the owner tenant_id, or null if no session record exists yet.
 *
 * This is Layer 2 isolation — the Cedar policy at the Gateway (Layer 1) enforces
 * which workspaces are allowed to call the gateway at all.  This function enforces
 * that workspace-17 cannot access a session that belongs to workspace-42:
 *
 *   workspace-17 requests sessionId="ws42-contract-review-q4-2026"
 *   → GSI returns tenant_id="workspace-42"
 *   → tenantId "workspace-17" != ownerTenantId "workspace-42"
 *   → cedar_denial emitted to Langfuse + Error thrown
 */
async function getSessionOwner(sessionId: string): Promise<string | null> {
  const result = await ddb.send(new QueryCommand({
    TableName: SESSION_TABLE,
    IndexName: SESSION_TABLE_GSI,
    KeyConditionExpression: 'session_id = :sid',
    ExpressionAttributeValues: { ':sid': { S: sessionId } },
    // One result is enough — session_id is globally unique across tenants
    Limit: 1,
    // Only retrieve tenant_id; the GSI projection includes it
    ProjectionExpression: 'tenant_id',
  }));

  if (!result.Items || result.Items.length === 0) return null;
  return result.Items[0].tenant_id?.S ?? null;
}
