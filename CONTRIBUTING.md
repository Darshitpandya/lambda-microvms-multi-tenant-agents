# Contributing

This is a conference talk companion repo for **AWS re:Invent 2026 — Lambda MicroVMs: The Missing Serverless Primitive for Multi-Tenant Agents** (Level 300, Breakout Session).

The primary purpose is demonstration. The architecture is real and deployable, but it is scoped to the talk's use case: private RAG with per-tenant FAISS indexes and VM-level isolation across two tenants. It is not a general-purpose library or platform SDK.

Contributions that make the demo more correct, more reproducible, or easier for the audience to run in their own environment are welcome.

---

## Ground Rules

1. **No fabricated numbers.** `docs/tradeoffs.md` is filled from real production runs only. Do not invent timing, cost, or latency data.
2. **No hardcoded credentials.** All secrets go through `.env` → SSM → runtime injection. Any PR containing a credential key or value is immediately rejected.
3. **No new dependencies without justification.** The dependency set is locked to what the talk describes. A new package must solve a problem the existing set cannot.
4. **Demo scripts must be idempotent.** Every script in `demo/` must be safe to re-run, with one documented exception: `02-capture-hook-screenshot.sh` has a one-time capture window that closes permanently after `03-deploy-microvms.sh` runs.
5. **Keep the tenant names.** `workspace-42` and `workspace-17` are the talk's tenants. Changes that swap in different names break the evidence map and the Cedar policy in one shot.
6. **Definition of done.** A code change is complete when `uv run pytest` (Python) and `npx tsc --noEmit` (TypeScript) both exit 0. Provide the commands and exit codes in your PR description.

---

## What to Contribute

**Reproductions and corrections** — the most valuable contributions:
- A demo script fails on a fresh account → fix it and document what was wrong
- A CDK stack has a dependency ordering bug → fix with a test that proves it
- A Python test is incomplete or missing a negative case → add it

**Consumer experience improvements:**
- README or `.env.example` missing a step that blocked your deployment → fix it
- A prerequisite check in `00-preflight.sh` that would have caught your mistake → add it

**Observability:**
- Additional Langfuse span attributes that make the session trace clearer
- CloudWatch metric or alarm additions to `src/infra/lib/observability-stack.ts`

**Documentation fixes:**
- Anything in `ARCHITECTURE.md`, `docs/`, or `diagrams/` that is ambiguous, stale, or wrong

---

## What This Repo Will Not Accept

- **New tenants or new use cases** — the two-tenant RAG pattern is intentional; scope creep breaks the talk narrative
- **A VPC or PrivateLink layer** — the default architecture uses internet egress for Bedrock; network hardening is a valid extension but belongs in a fork
- **Alternative vector stores** (Pinecone, OpenSearch, etc.) — FAISS in-process is the architecture point; swapping it out removes the state continuity demonstration
- **Managed Langfuse or self-hosted Langfuse** — Langfuse US cloud is the evidence source; alternative deployments change the screenshot instructions and break the slide map
- **Anything that makes `./up.sh` require more than one command** — the single-command deploy is a feature, not a convenience

---

## How to Contribute

```bash
# 1. Fork the repo and create a feature branch
git checkout -b fix/your-change

# 2. Make your change

# 3. Run the full check suite
cd src/microvm && uv run pytest tests/ -v        # Python tests
cd src/infra && npx tsc --noEmit                  # CDK TypeScript
npx tsc --noEmit --target ES2020 --module commonjs --strict --esModuleInterop \
  --resolveJsonModule --skipLibCheck \
  ../lambdas/session-manager/handler.ts \
  ../lambdas/session-manager/microvm-client.ts \
  ../lambdas/lifecycle-handler/handler.ts         # Lambda handler types

# 4. Open a pull request
```

**PR description must answer:**
- What problem does this fix or improve?
- Which demo script, slide, or audience scenario does it affect?
- What did you test and what were the exit codes?

---

## Bug Reports

Open a GitHub issue with:
- Which script or command failed and the exact command you ran
- Full terminal output (redact any secret values — replace with `[REDACTED]`)
- AWS region, OS, Node.js version (`node --version`), Python version (`python3 --version`)
- Whether `./demo/00-preflight.sh` passed all checks

---

## Issue Labels

| Label | Use |
|---|---|
| `bug` | A script, stack, or demo step that doesn't work as documented |
| `consumer-experience` | A step that's missing, unclear, or blocked a fresh deploy |
| `good first issue` | Docs, preflight checks, minor script fixes |
| `architecture` | Changes to the CDK stacks or MicroVM agent — open an issue first |
| `question` | Adapting the pattern to a different use case |

---

## Reporting Security Vulnerabilities

Do not open a public issue for security vulnerabilities.
Email: darshit.pandya1988@gmail.com

Sensitive paths: IAM role permissions, Cedar policy logic, Langfuse key handling, MicroVM auth token flow.

---

## Code of Conduct

[Contributor Covenant](https://www.contributor-covenant.org/)
