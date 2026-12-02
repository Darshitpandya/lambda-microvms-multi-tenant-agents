# Security

## Reporting a Vulnerability

See [CONTRIBUTING](CONTRIBUTING.md) for the vulnerability reporting process.

## Security Design

### Secrets Management
- Langfuse keys are **never** baked into the MicroVM image or any environment variable at build time
- Keys are injected exclusively via `runHookPayload` at MicroVM launch time
- Keys are stored in SSM Parameter Store as SecureStrings: `/microvms/langfuse/public-key`, `/microvms/langfuse/secret-key`
- The MicroVM's IAM execution role has `ssm:GetParameter` permission scoped to `/microvms/*` only

### Tenant Isolation
- VM-level isolation via Firecracker — no shared kernel, no shared resources between tenant environments
- Cedar policy enforces tenant-to-session binding before any execution reaches the MicroVM
- DynamoDB stores session metadata only — no document content, no embeddings, no PII

### IAM Least Privilege
- Session-manager Lambda: `lambda-microvms:RunMicrovm`, `lambda-microvms:ResumeMicrovm`, `lambda-microvms:CreateMicrovmAuthToken`, `dynamodb:GetItem`, `dynamodb:PutItem`, `dynamodb:UpdateItem`
- Lifecycle-handler Lambda: `dynamodb:UpdateItem`, `dynamodb:PutItem` scoped to session-store and cost-attribution tables only
- MicroVM execution role: `bedrock:InvokeModel` scoped to Titan Embeddings model ARN, `ssm:GetParameter` scoped to `/microvms/*`

### Data Handling
- No real documents are committed to this repository
- Synthetic documents are generated at runtime by `scripts/generate-docs.py`
- Evidence screenshots are captured locally and never committed (`.gitignore` enforces this)

### Network
- **Internet egress is a demo convenience, not a production recommendation.** For enterprise and regulated workloads, replace the `INTERNET_EGRESS` network connector with VPC + PrivateLink endpoints for Bedrock and SSM. See `ARCHITECTURE.md → Production Security Extensions` for the migration path.
- All S3 buckets: public access blocked, server-side encryption enabled, versioning enabled

### Langfuse Key Rotation
Langfuse API keys are injected at MicroVM startup via `runHookPayload`. To rotate without downtime:
1. Create new keys at `us.cloud.langfuse.com → Settings → API Keys`
2. Update SSM SecureStrings: `aws ssm put-parameter --name /microvms/langfuse/secret-key --value <new> --type SecureString --overwrite`
3. New MicroVM sessions automatically use the new key (read from SSM at startup)
4. Wait for all existing MicroVMs to terminate (DynamoDB state = TERMINATED for all sessions)
5. Revoke the old Langfuse keys — no session is using them
