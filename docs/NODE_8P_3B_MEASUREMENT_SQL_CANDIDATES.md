# NODE-8P.3B — Measurement candidate SQL and INSERT parity

Base: `43b59e1b640e4f9462a4b8963c3eafb66d95f8ce`. Full CI [383](https://github.com/CenkCTI/BAYKUSH-Intel-Node/actions/runs/52630477632) passed. 8P.3A activity candidate parity passed all six fixture cases, including exact threshold and overflow. Actual synthetic fixture medians (milliseconds, three warm alternating executed-plan runs, 12,000 heads / 24,000 revisions):

| Scenario | Composition legacy → candidate | Convergence legacy → candidate |
|---|---:|---:|
| All receipted | 11.343 → 5.192 | 10.621 → 5.163 |
| 17 pending | 11.253 → 10.316 | 10.503 → 10.329 |
| 4,097 pending / overflow | 12.814 → 17.995 | 11.702 → 17.518 |
| New policy / 12,000 pending | 13.671 → 18.167 | 12.866 → 22.868 |

The activity candidate is faster in the drained fixture but slower with large backlog, so keep its normal worker default **legacy**. No production speedup or acceptable overload budget is established. Source: recorded NODE8P_SQL_SUMMARY lines of workflow 383.

## Measurement discovery candidate

The legacy Measurement projection discovery scans canonical/raw records across active calculation/definition heads, uses source and kind scopes and anti-joins existing work identities. The raw path has an explicit three-measurement whitelist. Existing partial unique job indexes preserve permanent job identity independent of state; all existing job states block duplicate enqueue. No job history is removed. Canonical consumes the shared batch budget first: raw budget is based on actual canonical INSERT rowCount, including ON CONFLICT DO NOTHING, not candidate count.

The original SELECT and INSERT SQL statements remain byte-equivalent in the fixed query catalog and normal runtime default. The alternative `scoped-topk` query:
1. materializes eligible enabled source / active definition-calculation head pairs, using the same JSON source scope and RAW whitelist;
2. probes at most 65 pairs (64 + overflow); within the non-overflow path, lateral selects at most limit+1 eligible records per pair, using the same canonical record-kind scope and existing-job anti-join;
3. globally ranks by legacy created_at and measurement_key, with input/head ID only as an internal total-order proof;
4. falls back to full legacy eligibility in the same statement snapshot if the pair probe overflows or any legacy-priority tie occurs in the global limit+1 prefix.

Each local top K+1 contains every possible global top K+1 under the internal total order. Final LIMIT and output order are the original priority, not the proof's arbitrary tie-break. Legacy has **no ID tie-breaker**, so exact IDs/order within the same created_at and measurement_key are not guaranteed even between two legacy plans. Do not silently introduce a new ordering contract. Unique-priority prefix tests require exact full row/ID/order parity. Intentionally ambiguous ties test identical priority-prefix, eligible multiset membership and length; exact ID equality may differ legitimately. Restored-data benchmark demands strict ordered parity and fails if identities differ.

The cap bounds materialized scope pairs and the number of local candidates considered for the global prefix. It does not bound the historical index/heap work done by each lateral query. Large backlogs, ties, many source/calculation pairs and missing supporting indexes may degrade performance. Keep the candidate opt-in only for isolated tests; no environment switch, schema or runtime activation.

## CI acceptance and measurement

PostgreSQL 16 migrated-schema role preflight runs SELECTs with the effective projection login, verifying SQL availability and result arity/count. One isolated transaction creates seven temporary copies of actual tables with LIKE INCLUDING ALL (indexes and checks; no foreign keys/triggers). 12,000 RAW / 12,000 canonical rows, enabled/disabled sources, disjoint/overlapping scopes, old and new calculation versions; all five existing job states. Rollback removes fixtures. No public business data mutation.

- Full ordered candidate parity at limits 1, 500, 5000 for all-jobs-present, near-drained mixed targets, large backlog, new calculation version and pair-overflow fallback.
- Artificial equal timestamp prefix checks priority parity and eligible multiset membership.
- Actual legacy/candidate INSERTs via the same shared transaction helper under separate savepoints: compare 31 inserted job identities, canonical/raw split and QUEUED state, then roll back; actual canonical conflict count respected by helper, mocked partial-conflict count tested separately.
- Three alternating executed plans with EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON, TIMING OFF, SUMMARY ON, SETTINGS) on measured scenarios; execution time and root shared/local/temp block metrics, row counts, relation estimates/sizes/index names and settings. Warm synthetic temp tables use local buffers, not representative production I/O or parallel scans.

Four deterministic local query/budget tests passed via Node test-runner adapter; existing source-enablement test updated for extracted SQL and both branches. PostgreSQL parity, INSERT test, benchmark and full CI pending. Local PostgreSQL unavailable.

For a **separate authorized isolated restore** (never production or a local port forwarded to production), use:
```sh
NODE8P_SQL_RESTORED_CONFIRMED=true npx tsx scripts/node8p-measurement-query-benchmark.ts restored > node8p-measurement-benchmark.json
```
Supply existing isolated DATABASE_URL configuration through environment; never put credential in command/output. Loopback-only target and explicit confirmation required. This mode runs one repeatable-read read-only transaction, bounded 30-second statement and 1-second lock timeouts, strict candidate parity and warm alternating plan measurements. Record restored dataset digest, resource context, actual backlog and policy versions. No DDL or writes in restored mode; timeout or mismatch fails instead of producing an apparent performance win.

## Next gate

Review both benchmark families. Remaining 8P.3 work is evidence-based index candidate measurement and further query hot spots (coverage/novelty), not automatic production rollout. No index/migration, tuning, merge, production data access, reordering contract change or deletion. Incremental event-to-work enqueue in 8P.4 is separate from these SELECT candidates; these optimizations do not eliminate historical scanning.
