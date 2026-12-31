# NODE-8P.10 — Regression and Performance Acceptance Contract

The 8P regression gate is defined as a matrix, not as one aggregate pass:

| Case | Required evidence |
|---|---|
| Small fixture | exact receipts, heads, lineage and API schema parity |
| Medium fixture | p50/p95 timing, queue age, retry/lease behavior and no duplicate truth |
| Large/restored fixture | actual rows/buffers, relation sizes, resource context and bounded timeout |
| Duplicate delivery | idempotent job identity and unchanged finding/fact revisions |
| Restart/lease recovery | expired lease reclaim and no partial receipt/head |
| Policy replay | generation reset, bounded cursor completion and current policy identity |
| Populated upgrade | migration ledger/checksum, old/new candidate parity and rollback control |

CI results are recorded separately from restored-data or production evidence. No target is an SLA until hardware, dataset, concurrency, duration and baseline are named. The contract does not authorize load against production, retention/deletion, migration application, deployment or merge.
