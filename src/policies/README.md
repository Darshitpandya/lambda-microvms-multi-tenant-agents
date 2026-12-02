# Cedar Authorization Policy

`src/policies/tenant-policy.cedar` contains the Cedar policy that enforces tenant-to-session binding for this platform. It is deployed automatically as part of `AgentCoreStack` via `AWS::BedrockAgentCore::Policy` — no manual console steps required.

## What Cedar Does Here

Cedar enforces the tenant-to-session binding **before** any tool call reaches a Lambda MicroVM.

When workspace-17 attempts to access ws42-contract-review-q4-2026 (which belongs to workspace-42):

1. The request arrives at the AgentCore Gateway
2. Cedar evaluates `tenant-policy.cedar` against the request
3. The `forbid` rule fires: `resource.tenant_id != principal.id`
4. The request is DENIED — no document chunk, no embedding, no index is ever accessed
5. `session-manager` emits a Langfuse ERROR span with the Cedar denial reason

This is the Slide 14 evidence: "Cedar rejected it before a single document chunk was accessible."

## Two Distinct Isolation Layers

Cedar and Firecracker serve different roles — they must not be collapsed into one claim:

| Layer | What it does |
|---|---|
| **Cedar** (AgentCore Policy) | Controls **who** is authorized to reach **which session** |
| **Firecracker** (Lambda MicroVMs) | Controls **what runs** inside the execution boundary |

## How It Is Deployed

`AgentCoreStack` (`src/infra/lib/agentcore-stack.ts`) provisions:

1. `AWS::BedrockAgentCore::PolicyEngine` — the Cedar policy engine
2. `AWS::BedrockAgentCore::Policy` — reads `src/policies/tenant-policy.cedar` at CDK synth time and inlines the Cedar statement
3. `AWS::BedrockAgentCore::Gateway` — references the PolicyEngine with `mode: ENFORCE`

Run `./up.sh` or `./demo/01-deploy-platform.sh` to deploy the complete stack. Cedar policy is active immediately after `AgentCoreStack` deploys.

## Policy Structure

The policy in `tenant-policy.cedar` has three rules:

1. `permit` workspace-42 → ws42-contract-review-q4-2026
2. `permit` workspace-17 → ws17-msa-review-q4-2026
3. `forbid` any tenant → session where `resource.tenant_id != principal.id`

The `forbid` rule fires for any cross-tenant access attempt. Cedar uses deny-wins semantics — if any `forbid` rule matches, the request is denied regardless of permit rules.
