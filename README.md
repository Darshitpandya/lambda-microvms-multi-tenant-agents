# Lambda MicroVMs: The Missing Serverless Primitive for Multi-Tenant Agents

**AWS re:Invent 2026 · COM340 · Level 300 · Breakout Session**

[![CI](https://github.com/Darshitpandya/lambda-microvms-multi-tenant-agents/actions/workflows/test.yml/badge.svg)](https://github.com/Darshitpandya/lambda-microvms-multi-tenant-agents/actions/workflows/test.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue?style=flat-square)](LICENSE)
[![AWS CDK](https://img.shields.io/badge/AWS%20CDK-TypeScript-orange?style=flat-square)](src/infra/)
[![Python](https://img.shields.io/badge/Python-3.12-blue?style=flat-square)](src/microvm/)
[![Region](https://img.shields.io/badge/Region-us--west--2-yellow?style=flat-square)](README.md)
[![Lambda MicroVMs](https://img.shields.io/badge/Lambda%20MicroVMs-Firecracker-red?style=flat-square)](src/microvm/)
[![AgentCore](https://img.shields.io/badge/Bedrock-AgentCore-purple?style=flat-square)](src/infra/lib/agentcore-stack.ts)
[![Cedar](https://img.shields.io/badge/Policy-Cedar-green?style=flat-square)](src/policies/tenant-policy.cedar)
[![DynamoDB](https://img.shields.io/badge/DynamoDB-CMK%20Encrypted-blue?style=flat-square)](src/infra/lib/storage-stack.ts)
[![EventBridge](https://img.shields.io/badge/EventBridge-Lifecycle%20Events-FF9900?style=flat-square)](src/infra/lib/lifecycle-stack.ts)
[![Langfuse](https://img.shields.io/badge/Observability-Langfuse-black?style=flat-square)](src/microvm/src/microvm_agent/observability.py)

> *"Beyond Isolation. Engineer the Agent Lifecycle."*

Lambda Functions are stateless, Fargate tasks are expensive to keep warm. When building multi-tenant agent platforms, I needed per-tenant VM-level isolation without per-tenant idle cost. Lambda MicroVMs resolve the deadlock.

**This repo is the deployable pattern from the talk.** One command deploys a complete multi-tenant RAG platform where two tenants run isolated Firecracker VMs, an in-process FAISS index survives suspension, and Cedar policy blocks cross-tenant access before execution.

---

## The Three-Constraint Deadlock

![Architecture of the Deadlock — same workload through Lambda, Fargate, and AgentCore Runtime. Every row gets two of three constraints. None gets all three.](docs/slides/01-architecture-of-the-deadlock.gif)

---

## What This Repo Solves

One platform. Two tenants. Three tool calls per session.

Before Lambda MicroVMs, every multi-tenant agent platform hit the same wall: Lambda recycled the execution environment mid-session (`ingest ✓, build ✓, query ✗ IndexNotFoundError`), Fargate kept idle VMs billing, and no primitive gave you VM-level isolation without per-tenant cost. This repo deploys the pattern that resolves all three.

1. **Per-tenant VM-level isolation without idle cost** — each session gets a dedicated Firecracker VM. When the tenant goes idle, the VM suspends. Zero billing until the next tool call.
2. **In-process state that survives suspension** — the FAISS index built in `build_index` persists through real Firecracker suspend/resume. `query_index` after resume returns results without rebuilding the index.
3. **Cross-tenant access blocked before execution** — Cedar at the Gateway enforces identity (Layer 1). The session-manager enforces session ownership via DynamoDB GSI (Layer 2). workspace-17 is denied before a single document chunk is accessible.
4. **Resume done correctly** — the naive `resume_hook` reused a stale boto3 connection pool, causing the first Bedrock call after resume to fail silently. The corrected hook calls `_bedrock_client.reinit()` before any tool call proceeds. The fix is in `resume_hook.py` with the root cause documented in `docs/what-went-wrong.md`.

All four are observable in Langfuse. Every span — `ingest_documents`, `build_index`, `MicroVM SUSPENDED`, `MicroVM RESUMED`, `query_index`, `cedar_denial` — is a live trace from a real deployment.

---

## Architecture

![Multi-Tenant MicroVM Architecture — tenant agents → AgentCore Gateway → Cedar policy → Session Manager Lambda → per-tenant Firecracker MicroVM → EventBridge lifecycle events](docs/slides/02-multi-tenant-microvm-architecture.gif)

**Two-layer isolation:** Cedar at the Gateway enforces identity (which workspaces can call the Gateway at all). The session-manager Lambda enforces session ownership (which session each workspace can access). Cedar cannot inspect `session_id` in the request body — that is application data. Layer 2 is the ownership check via `session-id-index` DynamoDB GSI.

---

## Isolation: How Cedar Works

![Cross-Tenant Session Isolation — Cedar policy at Layer 1 controls who reaches which session. Firecracker boundary at Layer 2 controls what runs inside each VM. workspace-17 → ws42-contract-review → DENY before execution.](docs/slides/03-cross-tenant-session-isolation.gif)

---

## State Continuity: Index Survives Suspension

![Index Survives Idle — FAISS index built in build_index persists through real Firecracker suspension. query_index after resume returns results without rebuilding. 0 index rebuilds after resume.](docs/slides/04-index-survives-idle-resumed-not-rebuilt.gif)


---

## The Deployment Blueprint

![Deployment Blueprint — 8-step numbered flow from tenant agent through AgentCore Gateway, Cedar policy, Session Manager Lambda, Lambda MicroVM, EventBridge, CloudWatch, and DynamoDB cost attribution. AWS CDK provisions all 8 steps.](docs/slides/05-deployment-blueprint.png)


---

## Quick Start

**Prerequisites**

| Tool | Version | Install |
|---|---|---|
| AWS CLI v2 | 2.x | [aws.amazon.com/cli](https://aws.amazon.com/cli/) |
| Node.js | 20+ | [nodejs.org](https://nodejs.org/) |
| Python | 3.12 | [python.org](https://python.org/) |
| Docker | any | [docs.docker.com/get-docker](https://docs.docker.com/get-docker/) |
| uv | 0.x | `brew install uv` or `curl -LsSf https://astral.sh/uv/install.sh \| sh` |

**AWS account** in `us-west-2` · **Langfuse account** at [us.cloud.langfuse.com](https://us.cloud.langfuse.com) (free tier works)

**Availability:** Lambda MicroVMs is available in `us-west-2`. Standard AWS account required — no preview enrollment.

### 1. Configure

```bash
cp .env.example .env
# Fill in:
#   AWS_PROFILE=your-aws-profile     (omit if using IAM role / environment credentials)
#   LANGFUSE_PUBLIC_KEY=pk-lf-...    (us.cloud.langfuse.com → Settings → API Keys)
#   LANGFUSE_SECRET_KEY=sk-lf-...
#   LANGFUSE_BASE_URL=https://us.cloud.langfuse.com   (change for EU)
```

### 2. Deploy

```bash
./scripts/up.sh
```

One command deploys everything:
- Validates environment and writes Langfuse keys to SSM
- Deploys all six CDK stacks (~10 min)
- Builds the Firecracker MicroVM image (~8 min)

**Total: ~20 minutes on a fresh account.**

### 3. Run the demo

```bash
# Full end-to-end: ingest → build → suspend → resume → query
./demo/run-workspace-42.sh

# In a second terminal simultaneously (proves two independent sessions)
./demo/run-workspace-17.sh

# Session ownership isolation: workspace-17 denied accessing workspace-42's session
./demo/prove-isolation.sh
```

### 4. Tear down

```bash
./scripts/teardown.sh
```

---

## CDK Stacks

| Stack | What it creates |
|---|---|
| `StorageStack` | DynamoDB session-store (CMK encrypted) + cost-attribution table + S3 artifacts |
| `GatewayStack` | session-manager Lambda (NodejsFunction/esbuild, 600s timeout) |
| `AgentCoreStack` | Cedar PolicyEngine + Cedar Policy + AgentCore Gateway + GatewayTargets × 3 |
| `LifecycleStack` | EventBridge rule + lifecycle-handler Lambda + SQS DLQ |
| `ObservabilityStack` | CloudWatch log groups + X-Ray + dashboard + 3 alarms + Cedar MetricFilter |
| `MicrovmImageStack` | IAM roles (execution + build) for Lambda MicroVMs |

All six stacks deploy automatically via `./up.sh`. No manual console steps.

---

## AWS Services

| Service | Role |
|---|---|
| **AWS Lambda MicroVMs** | Per-tenant isolated execution — one Firecracker VM per session |
| **Amazon Bedrock AgentCore Gateway** | MCP-protocol entry point, AWS IAM auth |
| **Policy in AgentCore (Cedar)** | Tenant identity enforcement — Layer 1 isolation |
| **Amazon Bedrock — Titan Embeddings V2** | Embedding API called from inside the MicroVM |
| **Amazon EventBridge** | Lifecycle events: ACTIVE, SUSPENDED, RESUMED, TERMINATED |
| **Amazon DynamoDB** | Session state + cost attribution (CMK encrypted) |
| **Amazon S3** | MicroVM image artifacts (versioned, encrypted) |
| **AWS KMS** | CMK for DynamoDB tables with annual key rotation |
| **AWS CDK (TypeScript)** | All infrastructure — six stacks, zero manual steps |
| **Amazon CloudWatch** | Per-tenant log groups, X-Ray, dashboard, 3 alarms, Cedar MetricFilter |
| **Langfuse (US cloud)** | AI session tracing — source of all talk evidence screenshots |

---

## Observability

**Langfuse** is the evidence layer. Every tool call in the demo is a named Langfuse span: `ingest_documents`, `build_index`, `query_index`, `MicroVM SUSPENDED`, `MicroVM RESUMED`, `cedar_denial`. All five evidence slides use Langfuse Session view.

**CloudWatch** is the operations layer. Per-tenant log groups (`/microvms/{tenant_id}`), X-Ray on session-manager, session lifecycle dashboard, and three alarms:
- `microvms-session-manager-errors` — Lambda errors ≥ 3
- `microvms-cedar-denial-spike` — Cedar denials > 10 in 5 minutes
- `microvms-session-manager-p99-latency` — P99 approaching Lambda timeout

**DLQ runbook:** see [`docs/runbook-dlq.md`](docs/runbook-dlq.md) for recovery from failed lifecycle events.

---

---

## Repo Structure

```
lambda-microvms-multi-tenant-agents/
│
├── scripts/                  Operational entrypoints
│   ├── up.sh                     One-command deploy (all 6 stacks + MicroVM image)
│   ├── teardown.sh               One-command destroy
│   ├── build-microvm-image.ts    Packages and publishes MicroVM image to S3
│   └── generate-docs.py          Generates synthetic vendor contracts for demo runs
│
├── src/
│   ├── infra/                CDK TypeScript — 6 stacks
│   ├── lambdas/
│   │   ├── session-manager/
│   │   │   ├── handler.ts         Routes tool calls to per-tenant MicroVM
│   │   │   ├── microvm-client.ts  AWS SDK wrapper for Lambda MicroVMs API
│   │   │   └── service-models/    Smithy service model for Lambda MicroVMs
│   │   └── lifecycle-handler/
│   │       └── handler.ts         Processes EventBridge lifecycle events
│   ├── microvm/              Python app running inside the Firecracker VM
│   │   └── src/microvm_agent/
│   │       ├── server.py     HTTP server on :8080
│   │       ├── tools/        ingest_documents, build_index, query_index
│   │       ├── hooks/        run, suspend, resume, terminate
│   │       └── observability.py  Langfuse tracing
│   └── policies/
│       └── tenant-policy.cedar   Cedar Layer 1 policy
│
├── demo/                     Scripts to run the platform after deployment
│   ├── preflight.sh          Pre-flight checks (CDK, tools, Langfuse keys → SSM)
│   ├── deploy-platform.sh    Deploy CDK stacks (StorageStack → AgentCoreStack etc.)
│   ├── deploy-microvms.sh    Build and deploy Lambda MicroVM image
│   ├── run-workspace-42.sh   Full demo: ingest → build → suspend → resume → query
│   ├── run-workspace-17.sh   Run workspace-17 in parallel (two active sessions)
│   ├── prove-isolation.sh    Session ownership denial demonstration
│   ├── teardown.sh           Proxy → scripts/teardown.sh
│   ├── stack-outputs.example.json  Reference output shape (account-specific values gitignored)
│   └── evidence/             Landing directory for demo screenshot evidence (gitignored)
│
├── docs/
│   ├── slides/               Animated diagram GIFs used in this README
│   ├── tradeoffs.md          Tradeoffs and production considerations
│   ├── what-went-wrong.md    Root cause documentation
│   └── runbook-dlq.md        DLQ recovery runbook
│
├── ARCHITECTURE.md           System design, component roles, failure modes, scaling guidance
├── CONTRIBUTING.md           Contribution guidelines and vulnerability reporting
├── DECISION_FRAMEWORK.md     When to use Lambda MicroVMs vs alternatives
├── LICENSE                   MIT
└── SECURITY.md               Credential handling, CMK encryption, VPC guidance, key rotation
```

---

## CI / CD

| Workflow | Trigger | Runs |
|---|---|---|
| `test.yml` | Push to `main` and PRs | Python tests (`uv run pytest`) + TypeScript type check (`tsc --noEmit`) |
| `deploy.yml` | Manual (`workflow_dispatch`) | CDK deploy via GitHub OIDC — only when you explicitly trigger it |

**GitHub setup for deploy:** Add `DEPLOY_ROLE_ARN` as a repository secret (IAM OIDC role ARN). See `.github/workflows/deploy.yml` for the full OIDC setup instructions. Deploy is intentionally manual — `./scripts/up.sh` is the primary deployment path.

## Security

Credentials are never baked into the MicroVM image. Langfuse keys are stored in SSM Parameter Store as SecureStrings and injected at MicroVM startup via `runHookPayload`. DynamoDB tables use a CMK (`alias/microvms-tables`) with annual rotation.

See [`SECURITY.md`](SECURITY.md) for the full security design including VPC/PrivateLink guidance, key rotation procedure, and execution role trust principal documentation.

---

## Contributing

See [`CONTRIBUTING.md`](CONTRIBUTING.md).

---

## License

MIT — see [`LICENSE`](LICENSE).

Built by [Darshit Pandya](https://www.linkedin.com/in/darshitpandya/) · AWS Community Builder — Serverless · [platformpioneer.io](https://platformpioneer.io)
