/**
 * microvm-client.ts
 *
 * Calls the Lambda MicroVMs REST-JSON API directly via fetch + SigV4.
 *
 * Why not AWS CLI:  Lambda Node.js 22 (AL2023) does not include the AWS CLI.
 * Why not SDK v3:  @aws-sdk/client-lambda-microvms is not published yet.
 *
 * Approach:
 *   - Use @aws-sdk/credential-providers (available in Lambda runtime)
 *   - Use @smithy/signature-v4 (bundled with this Lambda via nodeModules)
 *   - Use Node.js 22 built-in fetch
 *   - Use Node.js built-in crypto for SHA-256 hashing (no extra deps)
 *
 * API base: https://lambda.{region}.amazonaws.com
 * Service:  lambda  (same signing name as regular Lambda)
 * Protocol: REST-JSON  (2025-09-09 API version)
 */
import { fromNodeProviderChain } from '@aws-sdk/credential-providers';
import { SignatureV4 } from '@smithy/signature-v4';
import { Sha256 } from '@aws-crypto/sha256-js';

const API_VERSION = '2025-09-09';

// ─── Signed fetch helper ─────────────────────────────────────────────────────

async function signedFetch(
  region: string,
  method: string,
  path: string,
  body?: Record<string, unknown>,
  timeoutMs: number = 30_000,
): Promise<unknown> {
  const url = `https://lambda.${region}.amazonaws.com${path}`;
  const bodyStr = body ? JSON.stringify(body) : '';
  // Only include headers that SigV4 needs — no Content-Length (causes sig mismatch)
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'Host': `lambda.${region}.amazonaws.com`,
  };

  const credentials = await fromNodeProviderChain()();

  const signer = new SignatureV4({
    credentials,
    region,
    service: 'lambda',
    sha256: Sha256,
  });

  const signed = await signer.sign({
    method,
    headers,
    hostname: `lambda.${region}.amazonaws.com`,
    path,
    body: bodyStr || undefined,
    protocol: 'https:',
  });

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  let resp: Response;
  try {
    resp = await fetch(url, {
      method,
      headers: signed.headers as Record<string, string>,
      body: bodyStr || undefined,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timeoutId);
  }

  const text = await resp.text();
  if (!resp.ok) {
    throw new Error(`Lambda MicroVMs API ${method} ${path} → ${resp.status}: ${text.slice(0, 500)}`);
  }
  return text ? JSON.parse(text) : {};
}

// ─── Types ───────────────────────────────────────────────────────────────────

interface IdlePolicy {
  maxIdleDurationSeconds: number;
  suspendedDurationSeconds: number;
  autoResumeEnabled: boolean;
}

interface RunMicrovmInput {
  imageArn: string;
  runHookPayload: Record<string, string>;
  idlePolicy: IdlePolicy;
  maximumDurationInSeconds?: number;
  egressConnectorArn?: string;   // internet egress connector ARN for Bedrock access
  logGroupName?: string;         // per-tenant CloudWatch log group
}

interface RunMicrovmResult {
  microvmId: string;
  endpoint: string;
  state: string;
}

interface GetMicrovmResult {
  microvmId: string;
  state: string;
  endpoint: string;
}

// ─── MicrovmClient ────────────────────────────────────────────────────────────

export class MicrovmClient {
  private readonly region: string;

  constructor(region: string = process.env.AWS_REGION_NAME ?? 'us-west-2') {
    this.region = region;
  }

  async runMicrovm(input: RunMicrovmInput): Promise<RunMicrovmResult> {
    const execRoleArn = process.env.MICROVM_EXECUTION_ROLE_ARN ?? '';
    const result = await signedFetch(this.region, 'POST', `/${API_VERSION}/microvms`, {
      imageIdentifier: input.imageArn,
      // runHookPayload is type=string in the service model — must be JSON-encoded
      runHookPayload: JSON.stringify(input.runHookPayload),
      idlePolicy: input.idlePolicy,
      maximumDurationInSeconds: input.maximumDurationInSeconds ?? 28_800,
      // Egress connector gives the MicroVM outbound internet access.
      // Required for boto3 to reach the Bedrock regional endpoint.
      // Without this field the MicroVM boots network-isolated and every
      // Bedrock call inside run_hook.py fails immediately.
      ...(input.egressConnectorArn
        ? { egressNetworkConnectors: [input.egressConnectorArn] }
        : {}),
      // Per-tenant CloudWatch log group — streams MicroVM application logs
      ...(input.logGroupName
        ? { logging: { cloudWatch: { logGroup: input.logGroupName } } }
        : {}),
      // Execution role gives MicroVM IAM access to Bedrock + SSM
      ...(execRoleArn ? { executionRoleArn: execRoleArn } : {}),
    }) as RunMicrovmResult;
    return result;
  }

  async resumeMicrovm(microvmId: string): Promise<void> {
    await signedFetch(
      this.region, 'POST',
      `/${API_VERSION}/microvms/${encodeURIComponent(microvmId)}/resume`,
    );
  }

  async terminateMicrovm(microvmId: string): Promise<void> {
    await signedFetch(
      this.region, 'DELETE',
      `/${API_VERSION}/microvms/${encodeURIComponent(microvmId)}`,
    );
  }

  async getMicrovm(microvmId: string): Promise<GetMicrovmResult> {
    const result = await signedFetch(
      this.region, 'GET',
      `/${API_VERSION}/microvms/${encodeURIComponent(microvmId)}`,
    ) as GetMicrovmResult;
    return result;
  }

  async createAuthToken(microvmId: string): Promise<Record<string, string>> {
    // Returns a map of header-name → header-value.
    // e.g. {"X-aws-proxy-auth": "<token>"}
    // Pass ALL returned headers to the MicroVM endpoint.
    const result = await signedFetch(
      this.region, 'POST',
      `/${API_VERSION}/microvms/${encodeURIComponent(microvmId)}/auth-token`,
      {
        expirationInMinutes: 15,
        allowedPorts: [{ port: 8080 }],  // PortSpecification union — port: number
      },
    ) as { authToken?: Record<string, string> };
    return result.authToken ?? {};
  }
}
