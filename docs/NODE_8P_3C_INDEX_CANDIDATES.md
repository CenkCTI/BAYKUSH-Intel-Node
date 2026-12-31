# NODE-8P.3C — PostgreSQL index candidate experiments

Base: `b899114edd0471239a05aaf54ad419130f015229`. Full NODE validation [384](https://github.com/CenkCTI/BAYKUSH-Intel-Node/actions/runs/52632245376) passed, including Measurement ordered SELECT parity, legal equal-priority tie tests, actual 31-job canonical/raw INSERT identity, and PostgreSQL role preflight.

## Previous query evidence and decision

Actual NODE8P_MEASUREMENT_SUMMARY medians (milliseconds; 12,000 raw / 12,000 canonical synthetic records, warm alternating runs, no new indexes):

| Scenario | Canonical legacy → scoped-topk | Raw legacy → scoped-topk |
|---|---:|---:|
| All jobs present | 40.033 → 49.543 | 15.798 → 31.991 |
| Near drained | 41.470 → 48.755 | 15.942 → 32.169 |
| Large backlog | 45.590 → 53.743 | 17.026 → 42.493 |
| New calculation | 24.913 → 35.461 | 18.254 → 39.985 |

The proposed scoped-topk SQL is slower than the legacy query on every measured no-index fixture. Equal-priority ties passed priority/membership checks but can choose different IDs within the unspecified tie ordering, as expected. Keep Measurement and Activity workers on exact legacy defaults. Activity's no-index trial also regressed on backlog. Neither synthetic benchmark establishes production performance.

## Existing indexes and hypotheses

Verified from migration bytes: raw source-record index begins with (source_definition_id, source_record_id, received_at DESC); other raw indexes are on received_at / effective_at. Canonical source-record index begins (source_definition_id, source_record_id, created_at DESC); canonical key/effective-time index serves a different access path. Measurement job partial UNIQUE indexes on (measurement_calculation_id, raw_record_id) and (measurement_calculation_id, canonical_record_id) already support all-state identity anti-joins. Activity revision's entity-scoped lookup is (entity_type, entity_key, resolution, bucket_start, revision_number DESC), while head current_revision_id is unique. Convergence and composition receipts have primary keys (activity_bucket_revision_id, policy_revision_id). No duplicate receipt/job identity indexes are proposed.

Five **temporary-table-only** recipes:

| Recipe | Keys | Hypothesis |
|---|---|---|
| activity_order | entity_activity_bucket_revisions (calculated_at,id) | Global current revision priority, especially when a backlog allows cheap ordered early limit. Still must check head and receipt identity. |
| canonical_global | canonical_evidence_records (created_at,id) | Legacy global selection ordering; joins/definition key sorting may prevent use. |
| raw_global | raw_source_records (created_at,id) | Legacy global ordering; received_at index is not equivalent. |
| canonical_source_order | canonical_evidence_records (source_definition_id,created_at,id) INCLUDE (record_kind) | Source-local lateral ordered scan; included column may avoid some heap visits, at extra space/write cost. |
| raw_source_order | raw_source_records (source_definition_id,created_at,id) | Source-local lateral ordered scan; no canonical record-kind predicate. |

No actual migration, default runtime index, or CREATE INDEX CONCURRENTLY operation is included. None modifies unique constraints or removes an existing index. All five are independent hypotheses, not a recommended bundle.

## Experiment protocol

CI extends the existing isolated PG16 fixture benchmarks with an explicit second confirmation flag. Every relation needed by the workload must be session-owned pg_temp with relpersistence='t'. Every DDL and write probe explicitly names pg_temp, with fixed internal identifiers; no caller-supplied SQL. A savepoint per candidate builds exactly one new index, verifies pg_index.indisvalid and indisready and target table identity, records build time and exact index bytes, then rolls back and verifies the index name is absent. No public table DDL or data mutation. The fixture outer transaction is rolled back as before.

Activity: all-receipted, near-drained and new-policy large backlog. Measurement: all jobs present, near-drained, large backlog and new-calculation activation. For each recipe, compare matching legacy/alternative queries at limit 500 before, during and after the index savepoint (bracketed warm controls). Each arm runs three EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON, TIMING OFF, SUMMARY ON, SETTINGS) executions, records actual row count, median execution time, local/shared/temp blocks and index nodes with **Actual Loops > 0**. A plan containing an unused index node is not evidence that the index ran. Full ordered row identities are compared via digest before/indexed/after; query variants must also agree in these unique-priority fixture scenarios. Equal-priority tie behavior remains covered by the separate Measurement test. No raw row values logged.

After all read measurements, run bracketed 128-row INSERT+RETURNING probes with the candidate present and absent. They copy synthetic temp rows, replace identity fields, and roll back every probe, verify no fixture probe rows remain, measure timing and local dirtied/written blocks. JSON conversion and local temp storage are included in both arms. Rollback may leave dead physical tuples until the temp tables disappear, and temp tables are not WAL-logged. This is a limited write-cost signal, not production WAL, write amplification, autovacuum, or FK/trigger evidence. LIKE INCLUDING ALL mirrors indexes/checks but not FKs/triggers. Index builds may warm cache; bracketed controls help reveal drift but do not imply cold-cache results.

Logs:
- NODE8P_INDEX_SUMMARY: ordered parity, index bytes/build time, per-query bracketed median, local blocks and whether trial index executed.
- NODE8P_INDEX_PLAN_DETAILS: individual executed plans' bounded metrics and index names.
- NODE8P_INDEX_WRITE_SUMMARY: bracketed synthetic write metrics.

Five deterministic safety/catalog/plan tests passed locally via Node test-runner adapter. Actual PostgreSQL index trials and full CI pending. Local PostgreSQL was unavailable.

### Explicit fixture-only commands

On the isolated migrated acceptance database and after isolated effective-role setup:
```sh
NODE8P_SQL_FIXTURE_CONFIRMED=true NODE8P_SQL_INDEX_FIXTURE_CONFIRMED=true npx tsx scripts/node8p-activity-query-benchmark.ts fixture
NODE8P_SQL_FIXTURE_CONFIRMED=true NODE8P_SQL_INDEX_FIXTURE_CONFIRMED=true npx tsx scripts/node8p-measurement-query-benchmark.ts fixture
```
Both require loopback and existing DATABASE_URL. The index flag is rejected in restored mode; the existing restored benchmarks remain read-only. Loopback alone does not guarantee isolation. Never forward a production database to these tests.

## Remaining release gates

Review actual index selection, compared plan rows/buffers/timing, bracket drift and build/size/write overhead. Only retain candidates with representative benefit across the relevant workload; do not infer speedup solely because an index is used. A separately authorized **disposable restored data** experiment is required before deciding production DDL: real matching migration ledger/digest, relation/index size and growth, write/replay throughput and WAL, FK/trigger semantics, host capacity, lock/statement budget, disk space and valid-index/restart-safe online DDL protocol. Current migration runner wraps migrations; CONCURRENTLY cannot be put into that transaction. No applied migration bytes changed. Production-scale restored evidence unavailable.

Other audit candidates (global observation/history ordering, geography TTL composite receipt index, hot-state claim indexes, coverage/novelty query paths) remain separate investigation items; they are not assumed beneficial from these five probes. Next phase can continue 8P.3D query hot spots and index acceptance, then 8P.4 event-driven Measurement implementation. No production access, index activation, tuning, deployment, merge or deletion.
