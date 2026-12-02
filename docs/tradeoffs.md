# Tradeoffs

**ALL NUMBERS IN THIS FILE ARE FROM PRODUCTION RUNS ONLY.**
No estimates. No benchmarks from other repos. No fabricated numbers.
If a field is empty, it has not been measured yet.

---

## Index Build Latency

| Documents | Chunks | Embeddings | build_index latency |
|---|---|---|---|
| [fill] | [fill] | [fill] | [fill] ms |

Notes:
- Bedrock Titan Embeddings V2 — `amazon.titan-embed-text-v2:0`
- Region: `us-west-2`
- MicroVM configuration: [fill vCPU / memory]

---

## Query Latency

| Condition | query_index latency |
|---|---|
| First query (index freshly built) | [fill] ms |
| Query after MicroVM suspension + resume | [fill] ms |
| Index rebuilt from scratch (pre-MicroVM comparison) | [fill] ms |

---

## MicroVM Lifecycle Timing

| Event | Observed time |
|---|---|
| run-microvm to ACTIVE | [fill] seconds |
| resume-microvm to ACTIVE (from SUSPENDED) | [fill] seconds |
| Auto-suspend after idle timeout | [fill] seconds idle |

---

## Cost Per Session

| Scenario | Active minutes | Suspended minutes | Estimated cost |
|---|---|---|---|
| workspace-42: ingest + build + 1 query | [fill] | [fill] | $[fill] |
| workspace-42: ingest + build + 3 queries with idle | [fill] | [fill] | $[fill] |

Fargate equivalent (for comparison):
| Fargate task (always-on, same duration) | — | — | $[fill] |

---

## 8-Hour Lifecycle Boundary

Observations from sessions approaching the 8-hour limit:
- [fill after encountering]

---

## Memory Sizing

| FAISS index size | Required MicroVM memory | OOM observed? |
|---|---|---|
| [fill] MB | [fill] GB | [fill] |

---

## Idle Timeout Observations

| Tenant type | Observed idle pattern | Recommended timeout |
|---|---|---|
| Enterprise (contract review) | [fill] | [fill] minutes |
| High-frequency (API) | [fill] | [fill] seconds |
