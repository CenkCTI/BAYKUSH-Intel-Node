# NODE-8P.3A — Composition and Convergence SQL candidate parity

Base: `00bfc7d0179d79113519ce8715d2a9fe4a6b0f26`. NODE-8P.2E full workflow [382](https://github.com/CenkCTI/BAYKUSH-Intel-Node/actions/runs/52627483476) passed, including migrated PostgreSQL integration and role acceptance. Production baselines remain unverified.

## Why these two first?

The audit recorded a reported composition query running approximately 37.7 seconds (not a completed latency measurement). Composition and Convergence enumerate current activity heads, join current revisions, anti-join policy-scoped receipts, order by revision calculated_at/id, and apply LIMIT. The limit controls returned rows, not historical scan, join, or sort work. The receipt primary keys and current-head current_revision_id UNIQUE already provide identity lookup indexes; adding duplicate indexes is not justified.

## Candidate and invariant

The unchanged production SQL has been extracted to one fixed query catalog and remains the default. The alternative `bounded-receipts` query first probes at most 4,097 unreceipted **current head IDs** using the current policy and the correct receipt identity. It intentionally does not use a pending-job marker or the denormalized head entity type. If there are at most 4,096 unreceipted heads, join only those IDs to the revision table, applying the exact composition capability filter on revision.entity_type. If the probe overflows, fall back to the full legacy eligibility JOIN/anti-join in the same SQL statement snapshot. Both branches order by calculated_at and revision ID, apply the requested LIMIT only after ordering, and return precisely the original columns. No new indexes, hints, or session tuning.

The cap bounds materialized pending rows, **not** PostgreSQL work needed to find them. A large backlog may make the fallback slower because of the additional probe. PostgreSQL may already choose an efficient anti-join for the legacy form. Consequently the candidate is not an asserted improvement and must not be enabled without representative measured evidence. There is no runtime environment switch or automatic activation. The opt-in typed internal variant is used by the existing isolated NODE-7 real job acceptance; normal worker calls still use legacy.

## Isolated acceptance

CI uses the existing PG16 migrated schema and effective projection role created in NODE-8C. The new benchmark verifies both statements on the actual migrated schema with that role. Then one explicitly confirmed loopback fixture transaction creates temporary copies of six actual tables (LIKE INCLUDING ALL copies existing indexes and check constraints; it does not copy foreign keys or triggers). The rollback removes all temporary fixture rows/tables. No business records are mutated. 12,000 current heads, 24,000 historical/current revisions, tied timestamps, EMPTY rows, mixed capabilities, stale receipts and a deliberately mismatched denormalized head type. Compare full ordered output for LIMIT 1/500/5000, plus expected cardinality.

Scenarios:
- all current heads receipted;
- 17 unreceipted heads (near drained);
- exactly 4,096 unreceipted heads and 4,097 (overflow boundary);
- changed current policy with old receipts and full 12,000-head backlog;
- missing current policy.

Measured scenarios run three alternating-order EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON, TIMING OFF, SUMMARY ON, SETTINGS) pairs, after both queries have been read for parity. Collect plan node types/actual rows/loops, execution/planning time, shared/local/temp block counts and median execution time; no result row data or SQL text printed. Temporary-table tests use local buffers and lack production parallel scan behavior. No wall-time threshold is hard-coded into CI; the parity and cardinality checks must pass. The existing actual NODE-7 Discovery/Convergence job, replay, retraction, finding lineage and instrumentation checks run the candidate path, while semantic-hardening acceptance retains legacy.

Local: three deterministic query-catalog tests passed using the Node test-runner adapter; actual PostgreSQL acceptance is pending GitHub Actions. Local PostgreSQL was unavailable.

## Representative restored-data test (operator-only)

On an **isolated authorized restore** with the actual migration ledger, representative resource constraints, and no application workers connected:
```sh
NODE8P_SQL_RESTORED_CONFIRMED=true npx tsx scripts/node8p-activity-query-benchmark.ts restored > node8p-activity-benchmark.json
```
Supply the isolated database connection through the existing DATABASE_URL environment; no credential in the command/output. The script refuses non-loopback hosts and requires explicit confirmation. Loopback on its own does not prove isolation; never forward a live production DB to the test. Uses one repeatable-read read-only transaction, bounded 30-second per statement and 1-second lock timeouts, three warm alternating plan executions per query, full ordered parity and relation estimates, sizes, index names and effective relevant settings. On timeout, fail without treating it as comparable data. Record restore source digest, data date, actual host resources, competing workload, policy activation/receipt ratio and repeated results with the generated evidence. Repeat for queue drain and large backlog. Do not equate synthetic benchmarks to production speedups.

## Next gate

Review real benchmark evidence first. Consider choosing a query variant only if it preserves full ordering/results and shows representative benefit without unacceptable large-backlog overhead. The Measurement cross-join discovery query and candidate indexes for global revision ordering/receipt lookup are separate upcoming work, with equivalent job identities, no change to raw/canonical fairness or migration bytes. All current receipt history remains immutable and existing indexes are retained. No merge, deployed runtime change, live query, applied migration, index, configuration change or production data cleanup in this slice.
