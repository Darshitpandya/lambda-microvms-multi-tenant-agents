# Decision Framework: When to Use Lambda MicroVMs

> *"Choose the execution contract first. Then choose the service."*

---

## Choose Your Primitive

```mermaid
flowchart TD
    START(["New compute workload"])

    START --> Q1{"Does each tenant session\nrequire VM-level isolation?\n(hypervisor boundary,\nnot just IAM/namespace)"}

    Q1 -->|No| Q2{"Is state kept\nin container memory\ncontinuously?"}
    Q1 -->|Yes| Q3{"Does in-process state\nneed to survive\nidle periods?\ne.g. FAISS index,\nembedding cache"}

    Q2 -->|Yes — container\nalways running| FARGATE["🟦 AWS Fargate\nDedicated running task\nAlways-on billing\nUnlimited duration"]
    Q2 -->|No — stateless\nrequest/response| LAMBDA["🟨 AWS Lambda\nEvent-driven · scales to zero\n< 15 min · per-invocation billing\nNo guaranteed state across calls"]

    Q3 -->|No — state can\nbe rebuilt on demand| Q4{"Do you need direct\nlifecycle control?\nsuspend / resume / terminate\nprogrammatically"}
    Q3 -->|Yes — rebuilding\nis too expensive| Q5{"Is the session bounded\nwithin 8 hours?"}

    Q4 -->|No — managed\nlifecycle is fine| AGENTCORE["🟪 AgentCore Runtime\nManaged agent/tool hosting\nService owns the lifecycle\nBuilt-in session model"]
    Q4 -->|Yes — need direct\nlifecycle control| MICROVMS["🟥 Lambda MicroVMs\nFirecracker VM per session\nSuspend / resume / terminate\nIn-process state survives idle\n8-hour maximum lifecycle"]

    Q5 -->|Yes — 8h or less| MICROVMS
    Q5 -->|No — multi-day\nor unbounded| Q6{"Can you design\nan explicit session\nboundary\n(persist to S3 on suspend,\nreload on new session)?"}

    Q6 -->|Yes — worth\nthe complexity| MICROVMS
    Q6 -->|No — continuous\nlong-lived session| FARGATE

    style LAMBDA fill:#f5c842,color:#000
    style FARGATE fill:#4287f5,color:#fff
    style AGENTCORE fill:#9b42f5,color:#fff
    style MICROVMS fill:#f54242,color:#fff
```

---

## Primitive Comparison

| | 🟨 Lambda | 🟦 Fargate | 🟪 AgentCore Runtime | 🟥 Lambda MicroVMs |
|---|:---:|:---:|:---:|:---:|
| **VM-level tenant isolation** | ⚠️ temporal leak | ✅ container | ✅ managed | ✅ Firecracker |
| **In-process state across calls** | ✗ env recycled | ✅ task memory | ✅ managed | ✅ in-process |
| **Zero idle cost** | ✅ scales to zero | ✗ always billing | ✗ service-managed | ✅ suspend/resume |
| **Direct lifecycle control** | ✗ | partial | ✗ service owns it | ✅ full control |
| **Max session duration** | 15 min | unlimited | service-defined | 8 hours |
| **Cold start** | ms–s | minutes | service-managed | seconds (snapshot boot) |
| **vCPU / memory config** | fixed tiers | configurable | service-defined | configurable |
| **In-place vertical scaling** | ✗ | recreate task | ✗ | ✅ up to 4× live |
| **Infrastructure ownership** | low | medium | none | medium |

---

## Six Diagnostic Signals for Lambda MicroVMs

All six should be true for Lambda MicroVMs to be the right choice.

```mermaid
flowchart LR
    subgraph signals["Diagnostic Signals"]
        S1["① VM-level isolation\nTenant code, data, or credentials\nmust be isolated at the hypervisor\nlevel — not just IAM or namespace"]
        S2["② In-process state\nacross calls\nA subsequent tool call depends\non data loaded by an earlier call.\nRebuilding is too expensive\n(latency, API cost, or both)"]
        S3["③ Bursty tenant activity\nTenants are active for seconds\nor minutes, then idle.\nContinuous dedicated compute\nis not justifiable"]
        S4["④ Direct lifecycle\ncontrol needed\nYou need to programmatically\nsuspend, resume, or terminate\ncompute — not delegate to\na managed runtime"]
        S5["⑤ Session bounded\nwithin 8 hours\nThe maximum lifecycle is 8 hours\n(active + suspended combined).\nLonger sessions need explicit\nboundary handling"]
        S6["⑥ Isolation is a\ncompliance requirement\nGDPR, SOC 2, or contractual\ntenant data isolation requires\nhardware-level boundaries"]
    end

    ALL(["All six ✅\n→ Lambda MicroVMs"])

    S1 & S2 & S3 & S4 & S5 & S6 --> ALL
```

---

## When NOT to Use Lambda MicroVMs

```mermaid
flowchart TD
    subgraph antipatterns["Anti-Patterns — reach for a different primitive"]
        AP1["Stateless request/response\nNo in-session state dependency\n→ Lambda Functions"]
        AP2["Continuously active workloads\nIdle cost is acceptable\nor tenant is always doing work\n→ Fargate"]
        AP3["Managed agent hosting\nYou don't want infra responsibility\nLifecycle managed by service\n→ AgentCore Runtime"]
        AP4["Sessions regularly > 8 hours\nContinuous long-lived workflows\n→ Fargate"]
        AP5["IAM/namespace isolation is enough\nNo hypervisor boundary required\n→ Lambda with proper IAM scoping"]
        AP6["Multi-region active-active\nFirecracker VMs are\nregion-local — no built-in\ncross-region replication\n→ Fargate + DynamoDB Global Tables"]
    end
```

---

## Deep Dive: Each Primitive

### 🟨 AWS Lambda Functions
**Reach for it when:** Request- or event-oriented workloads. Stateless or externally-managed state. Short execution (< 15 min). Single-tenant or workloads where temporal cross-tenant container reuse is not a threat model concern.

**The Lambda isolation caveat:** Lambda reuses warm execution environments across invocations. If workspace-42 builds a FAISS index in `/tmp`, the next invocation from workspace-17 may land in the same warm container and read that index. For stateless workloads this is irrelevant. For multi-tenant workloads with in-process state, this is a hard disqualifier.

---

### 🟦 AWS Fargate
**Reach for it when:** Container execution where the task is running continuously. Long-running or unbounded workloads. State kept in container memory without idle periods. Cost of idle compute is acceptable or tenants are always active.

**The Fargate cost model:** Per-second vCPU + memory billing for the running task, regardless of tenant activity. At 100 tenants with 5% active utilisation, 95% of your Fargate bill is idle cost. For bursty multi-tenant workloads, this is usually the disqualifier.

---

### 🟪 Amazon Bedrock AgentCore Runtime
**Reach for it when:** You want managed agent or tool hosting without infrastructure responsibility. The runtime owns the lifecycle — suspend/resume timing, memory configuration, and session management are handled by the service. You do not need direct control over the underlying compute primitive.

**The AgentCore tradeoff:** You cannot call `suspend()` / `resume()` / `terminate()` directly, cannot configure vCPU/memory, and cannot maintain arbitrary in-process data structures outside AgentCore's session model. For workloads that need the compute primitive itself — direct lifecycle control, in-process state with custom memory layout — you need the layer below AgentCore Runtime.

---

### 🟥 AWS Lambda MicroVMs
**Reach for it when:** All six diagnostic signals above are true. VM-level isolation is required. In-process state must survive idle periods. Sessions are time-bounded. You need direct lifecycle control.

**The MicroVM contract:**
- One Firecracker VM per tenant session — no shared kernel, no shared memory
- ACTIVE → SUSPENDED on idle (configurable timeout, default 120s)
- SUSPENDED → ACTIVE on next tool call (MicroVM resumes from checkpoint)
- In-process state (FAISS index, embeddings) survives suspension
- Network connections must be re-established in `resume_hook` — they are not part of the checkpoint
- 8-hour maximum lifecycle (active + suspended combined)

---

## Cost Model

Lambda MicroVMs bill per instance-second in two modes:

| Billing mode | When | Rate |
|---|---|---|
| **Active** | vCPU in use, running tool calls | Full rate (vCPU + memory) |
| **Suspended** | Idle, checkpoint stored | Reduced rate (storage only) |
| **Terminated** | No longer running | No charge |

**Comparison scenario — 100 tenants, each active 5 min/hour:**

```
Fargate (always-on):
  100 tenants × 1 vCPU × 0.25 GB × $0.04048/vCPU-hour
  = $4.05/hour regardless of activity

Lambda MicroVMs (suspend/resume):
  Active:    100 × 5/60 hours × full rate
  Suspended: 100 × 55/60 hours × reduced rate
  → Significant saving vs Fargate at high idle ratio
```

Real cost numbers from this repo's production runs: [`docs/tradeoffs.md`](docs/tradeoffs.md)

---

## Production Checklist

Before going live with Lambda MicroVMs in a multi-tenant system:

```mermaid
flowchart TD
    subgraph checklist["Production Readiness Checklist"]
        C1["☐ tenant_id validated against allowlist\nor regex before use in file paths"]
        C2["☐ resume_hook reinitialises all SDK clients\n(boto3, Langfuse, database connections)"]
        C3["☐ 8-hour session boundary handled explicitly\n(error message + re-ingest path)"]
        C4["☐ DLQ monitored — TERMINATED events\nin DLQ mean cost data is lost"]
        C5["☐ Bedrock quota requested for\npeak concurrent index builds"]
        C6["☐ MicroVM memory sized for\npeak corpus + headroom"]
        C7["☐ VPC + PrivateLink replacing\nINTERNET_EGRESS for regulated workloads"]
        C8["☐ Per-tenant KMS keys if GDPR\nRight to Erasure is required"]
        C9["☐ CloudWatch alarms active:\nerror rate · denial spike · P99 latency"]
        C10["☐ Dockerfile base image pinned\nto digest for reproducible builds"]
    end
```
