# Architecture

Multi-tenant RAG platform where every tenant session runs in a dedicated Firecracker VM. The VM suspends when the tenant goes idle and resumes on the next tool call — zero idle billing, full in-process state continuity, VM-level tenant isolation.

---

## System Architecture

![Multi-Tenant MicroVM Architecture — tenant agents → AgentCore Gateway → Cedar policy → Session Manager Lambda → per-tenant Firecracker MicroVM → EventBridge lifecycle events](docs/slides/02-multi-tenant-microvm-architecture.gif)

**Component summary:**

| Component | Role |
|---|---|
| AgentCore Gateway | MCP protocol entry point. AWS IAM authentication. Routes every tool call to session-manager Lambda. |
| Cedar Policy Engine | Layer 1 — evaluates principal identity before the call reaches session-manager. Permits or denies based on `tenant-policy.cedar`. |
| Session Manager Lambda | Layer 2 — looks up session ownership in DynamoDB. Routes to ACTIVE MicroVM, resumes SUSPENDED one, or starts a new one. |
| Lambda MicroVM | One Firecracker VM per tenant session. Runs the Python agent server on port 8080. FAISS index and chunks live in `/tmp/{tenant_id}/`. |
| EventBridge | Receives all MicroVM lifecycle events (ACTIVE, SUSPENDED, RESUMED, EXPIRED, TERMINATED). |
| Lifecycle Handler Lambda | Processes EventBridge lifecycle events. Updates DynamoDB session state. Writes cost records on TERMINATED. |
| DynamoDB (session-store) | Session state table. CMK encrypted. Two GSIs — session ownership check and microvm-id reverse lookup. |
| DynamoDB (cost-attribution) | Per-session cost records written on TERMINATED using `activeSeconds` and `suspendedSeconds` from the event payload. |
| Amazon Bedrock | Titan Embeddings V2 — called from inside the MicroVM to embed document chunks and queries. |
| AWS SSM | SecureString parameters for Langfuse keys and MicroVM image ARN. Never baked into code or image. |

---

## Why Existing Primitives Fail

![Architecture of the Deadlock — same workload through Lambda, Fargate, and AgentCore Runtime. Every row gets two of three constraints. None gets all three.](docs/slides/01-architecture-of-the-deadlock.gif)

| Primitive | VM Isolation | In-Process State | Zero Idle Cost | Gap |
|---|:---:|:---:|:---:|---|
| AWS Lambda | ⚠️ temporal leak | ✗ env recycled | ✅ | Warm containers reuse across tenants. `workspace-42` builds FAISS in `/tmp`; workspace-17 may land in the same container. 15-min timeout kills idle-heavy workflows. |
| AWS Fargate | ✅ container | ✅ task memory | ✗ always billing | Per-second vCPU + memory regardless of tenant activity. At 100 tenants with 5% active time, 95% of the bill is idle. |
| AgentCore Runtime | ✅ managed | ✅ managed | ✗ service-managed | Managed lifecycle — you cannot call suspend/resume/terminate directly or maintain arbitrary in-process data structures outside the service model. |
| **Lambda MicroVMs** | **✅ Firecracker** | **✅ in-process** | **✅ suspend/resume** | **Resolves all three.** |

---

## Two-Layer Tenant Isolation

![Cross-Tenant Session Isolation — Cedar policy at Layer 1 controls who reaches which session. Firecracker boundary at Layer 2 controls what runs inside each VM. workspace-17 → ws42-contract-review → DENY before execution.](docs/slides/03-cross-tenant-session-isolation.gif)

**Layer 1 — Cedar at the Gateway (identity enforcement):**
Cedar evaluates the IAM principal against `tenant-policy.cedar`. A principal not permitted by the policy is denied before the request reaches session-manager. Cedar cannot inspect `session_id` in the request body — it is application data, not IAM context.

**Layer 2 — Session Manager Lambda (session ownership enforcement):**
The session-manager Lambda queries the `session-id-index` DynamoDB GSI to look up which tenant owns the requested session. If `workspace-17` requests a session owned by `workspace-42`, the call is denied and a `session_ownership_denial` ERROR span is emitted to Langfuse before any MicroVM interaction occurs.

```
workspace-17 → query_index(session_id="ws42-contract-review-q4-2026")
  → Cedar Layer 1: PERMIT  (workspace-17 is a valid tenant)
  → Session Manager Layer 2: GSI lookup → owner = workspace-42
  → DENY: session.tenant_id (workspace-42) != principal.tenant_id (workspace-17)
  → session_ownership_denial ERROR span emitted
  → Access denied thrown
```

---

## State Continuity: Index Survives Suspension

![Index Survives Idle — FAISS index built in build_index persists through real Firecracker suspension. query_index after resume returns results without rebuilding. 0 index rebuilds after resume.](docs/slides/04-index-survives-idle-resumed-not-rebuilt.gif)

**How it works:**

`build_index` writes two files to the MicroVM's local filesystem:
- `/tmp/{tenant_id}/index.faiss` — serialised FAISS IndexFlatL2
- `/tmp/{tenant_id}/chunks.json` — ordered chunk strings (JSON)

When the MicroVM suspends, Firecracker checkpoints the entire VM state — memory and disk. Both files survive. When the MicroVM resumes, `resume_hook.py` reinitialises the boto3 and Langfuse clients (network connections are not part of the checkpoint — see below), and `query_index` loads the index directly from disk without rebuilding.

**Session lifecycle states:**

| State | Billing | FAISS index | Network connections |
|---|---|---|---|
| `ACTIVE` | vCPU + memory | In-process and on disk | Live |
| `SUSPENDED` | Storage rate only | On disk (checkpoint preserved) | Gone — must reinit on resume |
| `TERMINATED` | None | Gone | Gone |
| `EXPIRED` | None | Gone | Gone |

---

## Request Flow

**Tool call: `ingest_documents` (new session)**

```
1. Tenant agent sends MCP request to AgentCore Gateway (SigV4 signed)
2. Cedar Policy Engine evaluates: principal + action + resource → PERMIT
3. AgentCore Gateway invokes Session Manager Lambda
4. Session Manager: DynamoDB GetItem → no session record
5. Session Manager: SSM GetParameter → image ARN, Langfuse keys
6. Session Manager: RunMicrovm(imageArn, runHookPayload{tenant_id, langfuse_keys})
7. MicroVM starts → run_hook validates tenant_id, inits boto3 + Langfuse
8. Session Manager: polls GetMicrovm until state=RUNNING (up to 540s)
9. Session Manager: DynamoDB PutItem (state=ACTIVE, microvmId, endpoint)
10. Session Manager: CreateMicrovmAuthToken → auth-token headers
11. Session Manager: POST https://{endpoint}/ingest with auth headers + tool payload
12. MicroVM: chunks documents → writes /tmp/{tenant_id}/chunks/*.txt
13. MicroVM: returns {doc_count, chunk_count, latency_ms}
14. Session Manager returns result to AgentCore Gateway → tenant agent
```

**Tool call: `query_index` (after suspension)**

```
1–3. Same as above
4. Session Manager: DynamoDB GetItem → state=SUSPENDED
5. Session Manager: ResumeMicrovm(microvmId)
6. MicroVM resumes → resume_hook reinitialises boto3 + Langfuse (critical)
7. Session Manager: polls GetMicrovm until state=RUNNING
8. Session Manager: DynamoDB UpdateItem (state=ACTIVE)
9. Session Manager: CreateMicrovmAuthToken → auth-token headers
10. Session Manager: POST https://{endpoint}/query
11. MicroVM: loads index.faiss + chunks.json from disk
12. MicroVM: embeds query via Bedrock Titan Embeddings V2
13. MicroVM: FAISS search → top-5 results
14. Returns results — index was NOT rebuilt
```

---

## The Resume Connection Bug

This is a real production failure, not a theoretical one.

**What breaks:** After Firecracker suspends and restores a MicroVM snapshot, boto3's internal urllib3 connection pool holds references to TCP connections that no longer exist. The FAISS index in `/tmp` is intact — but the first Bedrock API call after resume fails immediately.

**Root cause:** Firecracker preserves memory and disk state. Network connections are OS-kernel state — not part of the checkpoint. When the VM resumes, the kernel's TCP state is restored to the pre-suspension snapshot, but the remote endpoints dropped those connections during the idle period.

**The wrong assumption:**
> "Firecracker preserves process state including network connections."

**The correct behaviour:**
> "Firecracker preserves memory and disk state. Network connections must be re-established explicitly in `resume_hook`."

**The fix — `src/microvm/src/microvm_agent/hooks/resume_hook.py`:**

```python
def handle_resume(payload):
    # Always reinitialise before any tool call proceeds.
    # Firecracker memory checkpoint preserved the boto3 client object in memory,
    # but its internal connection pool is stale — TCP connections are gone.
    _bedrock_client.reinit()   # fresh boto3 client
    _ = get_client()           # reinitialise Langfuse SDK connections
```

**Same class of problem applies to:** any SDK or HTTP client held in module-level state — database connections, Redis clients, Elasticsearch clients. Always reinitialise every external connection in `resume_hook` before proceeding.

See [`docs/what-went-wrong.md`](docs/what-went-wrong.md) for the full before/after trace evidence.

---

## Deployment Blueprint

![Deployment Blueprint — 8-step numbered flow from tenant agent through AgentCore Gateway, Cedar policy, Session Manager Lambda, Lambda MicroVM, EventBridge, CloudWatch, and DynamoDB cost attribution. AWS CDK provisions all 8 steps.](docs/slides/05-deployment-blueprint.png)

All six CDK stacks deploy automatically via `./up.sh`. No manual console steps.

| Stack | What it provisions |
|---|---|
| `StorageStack` | DynamoDB session-store (CMK) + cost-attribution table + S3 artifacts bucket |
| `GatewayStack` | Session Manager Lambda (NodejsFunction/esbuild, 600s timeout) |
| `AgentCoreStack` | Cedar PolicyEngine + Cedar Policy + AgentCore Gateway + GatewayTargets × 3 |
| `LifecycleStack` | EventBridge rule + Lifecycle Handler Lambda + SQS DLQ (CMK encrypted) |
| `ObservabilityStack` | CloudWatch log groups + X-Ray + dashboard + alarms + MetricFilters |
| `MicrovmImageStack` | IAM execution role + IAM build role for Lambda MicroVM image |

---

## Component Reference

### Session Manager Lambda
- **Routes:** ACTIVE → proxy to MicroVM; SUSPENDED → resume then proxy; none → run new MicroVM
- **Orphan prevention:** On `runMicrovm` failure during `putSession`, `terminateMicrovm` is called immediately — prevents a running MicroVM with no session record billing until its 8-hour cap
- **Timeout:** 600s — covers 540s `waitForActive` polling loop plus 60s tool call overhead

### Lifecycle Handler Lambda
- **State transitions:** `ACTIVE`, `SUSPENDED`, `RESUMED`, `EXPIRED`, `TERMINATED` written to DynamoDB on each EventBridge event
- **Cost record:** Written on `TERMINATED` using `activeSeconds` and `suspendedSeconds` from the event — these are only available on the terminal event
- **Race condition:** First `ACTIVE` event may arrive before `putSession` completes in session-manager. Handler logs `WARN` and returns. `TERMINATED` with no session record logs `ERROR` (cost data would be lost — monitor DLQ)

### DynamoDB (session-store) Schema

| Attribute | Type | Description |
|---|---|---|
| `tenant_id` | PK (String) | Tenant workspace identifier — validated against `^[a-zA-Z0-9_-]{1,64}$` |
| `session_id` | SK (String) | Session identifier |
| `state` | String | `ACTIVE` / `SUSPENDED` / `EXPIRED` / `TERMINATED` |
| `microvm_id` | String | Firecracker instance ID |
| `endpoint` | String | MicroVM HTTPS endpoint |
| `created_at` | Number | Unix timestamp ms |
| `active_at` | String | ISO timestamp from EventBridge |
| `suspended_at` | String | ISO timestamp from EventBridge |
| `resumed_at` | String | ISO timestamp from EventBridge |

**GSI `session-id-index`:** PK = `session_id`. Used by session-manager Layer 2 ownership check.  
**GSI `microvm-id-index`:** PK = `microvm_id`. Used by lifecycle-handler to resolve tenant/session when EventBridge events omit those fields.

---

## MicroVM Internal Architecture

The MicroVM runs a Python 3.12 HTTP server (`server.py`) on port 8080.

**Tool endpoints:**

| Endpoint | Handler | What it does |
|---|---|---|
| `POST /ingest` | `ingest_documents.py` | Accepts document strings, chunks them, writes to `/tmp/{tenant_id}/chunks/` |
| `POST /build` | `build_index.py` | Reads chunks, embeds via Bedrock (10 concurrent workers), builds FAISS IndexFlatL2, writes `index.faiss` + `chunks.json` |
| `POST /query` | `query_index.py` | Loads index from disk, embeds query via Bedrock, FAISS search, returns top-5 results |

**Lifecycle hook endpoints (called by Lambda MicroVM runtime):**

| Endpoint | Handler | What it does |
|---|---|---|
| `POST /runtime/v1/run` | `run_hook.py` | Validates `tenant_id`, initialises boto3 + Langfuse from `runHookPayload`, emits `MicroVM RUN` span |
| `POST /runtime/v1/suspend` | `suspend_hook.py` | Flushes Langfuse, emits `MicroVM SUSPENDED` span |
| `POST /runtime/v1/resume` | `resume_hook.py` | **Reinitialises boto3 + Langfuse** (critical), emits `MicroVM RESUMED` span |
| `POST /runtime/v1/terminate` | `terminate_hook.py` | Flushes Langfuse, emits `MicroVM TERMINATED` span |
| `POST /runtime/v1/ready` | inline | Returns `{status: ready}` — required for image build snapshot |

**Filesystem layout (`/tmp/{tenant_id}/`):**

```
/tmp/workspace-42/
├── chunks/
│   ├── doc0000_chunk0000.txt
│   ├── doc0000_chunk0001.txt
│   └── ...
├── index.faiss          ← FAISS IndexFlatL2, survives suspension
└── chunks.json          ← ordered chunk strings, JSON (safe deserialization)
```

---

## Memory Sizing

Default: **1024 MiB** (`MICROVM_MEMORY_MiB` in `.env`). Full breakdown for the demo corpus:

| Component | Size |
|---|---|
| Text corpus (`chunks/`) — 847 docs × 15 chunks | ~6.5 MB |
| FAISS IndexFlatL2 — 12,705 × 1024 dims × 4 bytes | ~50 MB |
| `chunks.json` | ~6 MB |
| Python 3.12 runtime baseline | ~80 MB |
| boto3 + urllib3 + botocore | ~50 MB |
| faiss-cpu + numpy | ~100 MB |
| Working memory (embedding batches, HTTP buffers) | ~100 MB |
| **Total peak** | **~393 MB** |
| **Headroom at 1024 MiB** | **631 MB** |

| Corpus scale | Vector count | Memory | Index type |
|---|---|---|---|
| ≤ 5,000 docs × 15 chunks | ≤ 75k | 1024 MiB | `IndexFlatL2` |
| ≤ 30,000 docs × 15 chunks | ≤ 450k | 2048 MiB | `IndexIVFFlat` |
| > 30,000 docs × 15 chunks | > 450k | 4096 MiB | `IndexHNSWFlat` |

---

## FAISS Index Type Selection

| Index type | Vectors | Recall | Query time | Training |
|---|---|---|---|---|
| `IndexFlatL2` ← this repo | < 100k | 100% exact | O(n) | None |
| `IndexIVFFlat` | 100k – 10M | ~95% | O(n/nlist) | Required |
| `IndexHNSWFlat` | 100k – 10M | ~98% | O(log n) | None |

The suspend/resume/cost architecture is identical regardless of index type. Switching is a change to `build_index.py` only.

---

## Bedrock Quota Management

`EMBED_WORKERS=10` per MicroVM against Titan Embeddings V2 default quota (600 RPM ≈ 10 TPS):

| Scenario | Concurrent calls | Within default quota? |
|---|---|---|
| 1 tenant building index | 10 | ✅ |
| 2 tenants building simultaneously | 20 | ⚠️ at limit |
| 5 tenants building simultaneously | 50 | ✗ 5× over |

**Mitigations:** request quota increase via service quotas console; reduce `EMBED_WORKERS`; use Bedrock Batch Inference for large builds; stagger builds with SQS in front of `build_index`.

---

## 8-Hour Lifecycle Boundary

Lambda MicroVMs hard cap: `maximumDurationInSeconds: 28800` (active + suspended combined).

**What happens at expiry:**
1. Service emits `EXPIRED` EventBridge event
2. `lifecycle-handler` sets DynamoDB state to `EXPIRED`
3. MicroVM terminates — in-process FAISS index gone
4. Next tool call: session-manager returns `"Session has expired. Start a new session and re-ingest documents."`

**Production pattern for multi-day workflows** — persist the index to S3 at suspend time:

```python
# suspend_hook.py — persist before checkpoint
s3.upload_file(f'/tmp/{tenant_id}/index.faiss', bucket, f'{tenant_id}/index.faiss')
s3.upload_file(f'/tmp/{tenant_id}/chunks.json',  bucket, f'{tenant_id}/chunks.json')

# run_hook.py — restore if previous session index exists
if s3_object_exists(bucket, f'{tenant_id}/index.faiss'):
    s3.download_file(bucket, f'{tenant_id}/index.faiss', f'/tmp/{tenant_id}/index.faiss')
    s3.download_file(bucket, f'{tenant_id}/chunks.json',  f'/tmp/{tenant_id}/chunks.json')
```

The 8-hour boundary becomes invisible to the user — the new session resumes from where the previous one left off.

---

## Production Security

### VPC + PrivateLink
The demo uses the default `INTERNET_EGRESS` network connector. For enterprise, regulated, or FedRAMP/HIPAA workloads, replace with a VPC connector pointing at Bedrock and SSM interface VPC endpoints. Tenant document embeddings stay entirely within the AWS network.

### Per-Tenant KMS Keys
The demo uses a single CMK (`alias/microvms-tables`) for both DynamoDB tables. For GDPR Right to Erasure or tenant offboarding, provision a CMK per tenant. Revoking a tenant's key cryptographically destroys their data across all storage.

### Langfuse Key Rotation (zero downtime)
1. Create new keys at `us.cloud.langfuse.com → Settings → API Keys`
2. `aws ssm put-parameter --name /microvms/langfuse/secret-key --value <new> --type SecureString --overwrite`
3. New MicroVM sessions pick up the new key automatically (SSM read at `run_hook` startup)
4. After all existing MicroVMs TERMINATE, revoke the old keys

### Execution Role Least Privilege
`microvms-execution-role` has exactly:
- `bedrock:InvokeModel` scoped to `amazon.titan-embed-text-v2:0` ARN only
- `ssm:GetParameter` scoped to `/microvms/*` only
- `s3:GetObject` on the artifacts bucket only

No DynamoDB access — session state is owned by session-manager, not the MicroVM.

---

## Observability

### Langfuse Span Catalogue

Every observable event emits a named span. The full session lifecycle is visible in a single Langfuse session view.

| Span | Emitted by | Level |
|---|---|---|
| `MicroVM RUN` | `run_hook.py` | INFO |
| `ingest_documents` | `ingest_documents.py` | INFO |
| `build_index` | `build_index.py` | INFO |
| `bedrock-embed-batch` | `build_index.py` (nested) | INFO |
| `MicroVM SUSPENDED` | `suspend_hook.py` | INFO |
| `MicroVM RESUMED` | `resume_hook.py` | INFO |
| `query_index` | `query_index.py` | INFO |
| `bedrock-embed-query` | `query_index.py` (nested) | INFO |
| `cedar_identity_denial` | `session-manager/handler.ts` | ERROR |
| `session_ownership_denial` | `session-manager/handler.ts` | ERROR |
| `MicroVM TERMINATED` | `terminate_hook.py` | INFO |

### CloudWatch
- **Per-tenant log groups:** `/microvms/{tenant_id}` — MicroVM application logs
- **X-Ray active tracing:** on session-manager Lambda
- **Alarms:** session-manager errors (≥3), Cedar identity denial spike (>10/5min), session ownership denial spike (>10/5min), session-manager P99 latency (>240s), lifecycle DLQ depth (≥1)
- **Dashboard:** `microvms-session-lifecycle`

### DLQ Runbook
See [`docs/runbook-dlq.md`](docs/runbook-dlq.md) for recovery from failed lifecycle events.
