# What Went Wrong First

**[FILL AFTER ENCOUNTERING THE REAL FAILURE IN PRODUCTION]**

This file feeds directly into Slides 17 and 18 of the re:Invent 2026 talk.
It must be filled from a real implementation failure — not invented.

---

## Format

### Assumption
What the naive design expected to happen.

### Actual Behavior
What actually happened. Include the exact error message.

### Technical Reason
Why Firecracker / Lambda MicroVMs behaved this way.
Be precise — this is a Level 300 talk.

### Design Change
What changed in the implementation to fix it.

### Evidence
- Before: Langfuse session URL showing the failure trace
- After: Langfuse session URL showing the corrected trace

---

## Strong Candidate: Bedrock boto3 Connection Stale After Resume

This is the most likely failure based on the architecture:

**Assumption:** Firecracker preserves process state including network connections after suspension.

**Actual (expected):** boto3's internal connection pool holds TCP connections to Bedrock's regional endpoint. After Firecracker checkpoints and restores the MicroVM, the TCP connections are gone. The first `bedrock-runtime.invoke_model()` call after resume fails with a connection error.

**Technical reason:** Firecracker preserves memory and disk state (RAM + filesystem). It does not restore TCP connections — those require kernel TCP stack state that Firecracker does not checkpoint. boto3 uses `urllib3` connection pools which are in-memory objects; their underlying file descriptors are invalid after restore.

**Design change:** `resume_hook.py` must call `_bedrock_client.reinit()` to create a fresh boto3 client with a new connection pool before any tool call proceeds.

**Evidence:** Fill from `demo/07-capture-naive-failure.sh` and `demo/08-apply-fix-capture-proof.sh` output.

---

*This section is intentionally left as a template until production runs surface the real failure.*
*Do not fabricate numbers or invent a failure scenario.*
