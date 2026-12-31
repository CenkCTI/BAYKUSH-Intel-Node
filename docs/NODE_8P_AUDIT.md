# NODE-8P.0 — Repository & Production Audit

Date: 2026-12-29. Scope: documentation only. This is a repository audit and a reconciliation of operator-supplied production observations, not a live-host acceptance certificate.

## 1. Evidence and release baseline

* **Verified via GitHub:** default branch `main`, inspected commit [fd440c6611c7104f31eaa45f8f3f25d868f331d0](https://github.com/CenkCTI/BAYKUSH-Intel-Node/commit/fd440c6611c7104f31eaa45f8f3f25d868f331d0) (merge #53, ThreatFox production volume bound). Open PR collection empty before this branch; branch listing includes NODE-8A–J branches and main, but no NODE-8P branch. Main push: NODE validation and Publish NODE image both completed successfully.
* Companion [CIP #111](https://github.com/CenkCTI/CIP/pull/111) is open, draft, unmerged; head `feature/preview-6-global-techint`, SHA `3e280236b8b141468df3e3a80069e305ce65ef0e`. Do not change CIP in this phase.
* Source references below are repository paths and line/function anchors at the inspected SHA, not at a moving branch. NODE-8A–J remains the deployment/security/acceptance foundation.
* **Reported by operator (not live rechecked):** production runs on a small 6.7 GiB RAM / 4 GiB swap host, seven containers (API, postgres, scheduler, collection worker, normalizer, measurement, discovery); PostgreSQL 16, API/DB healthy, PostgreSQL cap 2 GiB; short image ID `cae2883ef620`, creation 2026-09-18. Host deployment directory is not a git checkout and uses a Funnel override. No credential, hostname, public endpoint or raw intelligence payload is included here.
* **Open evidence:** actual running image digest/revision, per-service deployment differences, migration ledger checksums, applied indexes, roles and effective settings are not accessible via GitHub. Do not equate latest main with deployed image. Read-only operator evidence protocol is below. 8P.0 repository deliverables are complete; live reconciliation gate remains open.

## 2. Production baseline (reported observations)

| Metric | Observation | Interpretation |
|---|---:|---|
| PostgreSQL memory | 1.914 / 2 GiB (95.7%) | Point-in-time container pressure |
| PostgreSQL CPU | 155.61% | ~1.56 cores, point-in-time |
| Cumulative block read/write | 14.9 / 6.2 TB | Lifetime counters, not throughput |
| Host disk | 59 GiB total; 38 used; 18 free | Rounded reported values; capacity pressure |
| Normalization queue | 625,581 succeeded; 0 queued | Snapshot only |
| Measurement queue | 1,934,975 succeeded; 127,042 queued; 1 running | Backlog; arrival/drain rates not measured |
| Discovery queue | 4,117,716 succeeded; 0 queued | Not proof of health; discovery SQL can fail before enqueue |
| SQL timeout | SQLSTATE 57014; activity enqueue | Reported log evidence |
| Composition query | ~37.7 s observed | Reported active-query elapsed time; not a successful service latency measurement |

| Relation | Reported total size | Estimated rows |
|---|---:|---:|
| measurement_bucket_revisions | 7.05 GiB | 8.79 M |
| measurement_distribution_values | 4.97 GiB | 15.03 M |
| source_coverage_bucket_revisions | 3.68 GiB | 7.02 M |
| node7_projection_jobs | 2.50 GiB | 4.06 M |
| canonical_evidence_records | 1.58 GiB | 619 K |
| raw_source_records | 1.05 GiB | 628 K |
| discovery_finding_revisions | 1.01 GiB | 1.65 M |
| measurement_facts | 0.75 GiB | 1.22 M |
| measurement_projection_jobs | 0.63 GiB | 2.06 M |

Sizes/estimates and exact job-state counts may come from different snapshots. No inference that historical revisions are redundant; quantify no-op delta versus semantically meaningful revisions and separate heap/index/TOAST before proposing retention.

Reported DB settings: shared_buffers 128 MB; effective_cache_size 4 GB; work_mem 4 MB; maintenance_work_mem 64 MB; statement_timeout 30 s; max_connections 100. Do not change settings based on a single snapshot. Missing baseline: dated interval deltas for I/O, arrival and completion rates, oldest queued age, per-kind query/batch P50/P95/P99, retries/lock waits, autovacuum/bloat, API latency and errors, disk growth, DB pool saturation, backup/restore timings.

## 3. Measurement producer/consumer map

| Verified source anchor | Existing behavior and risk | Required test |
|---|---|---|
| src/runtime/repository.ts:271–338, persistWorkSuccess | Raw INSERT, normalization job INSERT and checkpoint update under existing transaction. Candidate raw-measurement enqueue boundary; preserve duplicate raw handling and checkpoint atomicity. | Crash before/after commit and duplicate delivery; input, queue and checkpoint parity. |
| src/runtime/normalization.ts:112–157 | Canonical insert, entity processing and normalization completion use transaction. Candidate canonical enqueue boundary; prove exact insert/conflict and normalization-version behavior. | Fresh/duplicate/replayed normalization, rollback, version change, canonical identity parity. |
| src/measurement/projection/runtime.ts:88–151, discoverProjectionJobs | Canonical and raw scans CROSS JOIN active definition heads with scope filters and NOT EXISTS against existing jobs. Canonical consumes first shared batch budget; raw can starve. LIMIT bounds output, not historical scan cost. | Restored data EXPLAIN (ANALYZE, BUFFERS), empty/all-receipted and large backlog, candidate set equality, per-source/raw fairness. |
| src/measurement/coverage/runtime.ts:126–148 | Terminal collection run anti-join to reconciliation jobs; job unique by run. | Late/failed/partial/cancelled runs, retry, large completed-run history. Consider terminal-run enqueue only after parity. |
| src/measurement/coverage/runtime.ts:464–544 | Already incremental time cursor evaluated_through; bounded slice across 5-minute/hour/day granularity, dirty inserts then cursor update. Preserve cursor, test crash and concurrent cursor progression; do not replace with full scan. | Crash between dirty insert and cursor update; schedule changes and multi-granularity coverage parity. |
| src/measurement/entities/novelty.ts:28–80 | Current history heads/active calculation with receipt anti-join, sorted by calculated_at. | Large history/no pending, first-seen revision/retraction and version transitions; compare candidate identity. |
| src/measurement/projection/runtime.ts:395–516 and projection/retractions.ts:40+ | Fact fingerprint no-op, append revision and facts inputs, dirty buckets; retractions also dirty affected buckets. | Duplicate candidate, retraction, late event and changed scope; no extra truth/revision for identical input. |
| src/measurement/entities/runtime.ts:124–195, 278+, 322–400 | Append observation/history revisions, update heads, fingerprint guards. Candidate observation/history enqueue boundaries for Discovery and novelty, including retraction paths. | Each actual committed revision triggers required work once, rollback does not leave orphan jobs. |
| src/measurement/routing.ts:454+, db/migrations/0022 | Existing routing dirty-minute claim SKIP LOCKED; writes revisioned routing/measurement and coverage. Keep NODE-6 live/recovery semantics and dirty scheduling. | Late/live/recovered routing minutes, retraction and replay parity. |
| src/measurement/aggregation/engine.ts:13–19 and coverage/runtime.ts:546–852 | Claims dirty buckets; revisioned aggregation and coverage, provenance. Investigate cost/revision amplification, not assume all changes are no-ops. | Same fingerprint recompute; concurrent dirty update during compute; exact distribution/input parity. |
| src/measurement/registry.ts:15+ and backfill.ts:113+ | Active calculation/definition sync and historical backfill planning are control-plane boundaries. | New version bounded reconciliation, no reset of source checkpoints, old version history remains queryable. |
| src/measurement/main.ts:3, config.ts | Serial discovery, reconciliation, projection, novelty, routing, coverage/aggregation. Loop catches errors but skips following stages for failed tick. Defaults discovery 500, projection 250, coverage/aggregation/novelty 100, idle 1s, lease 60s, attempts 5. | Inject one-stage failure, concurrent load, instrument stage duration/lag; prove later stages progress. |

## 4. NODE-7 Discovery producer map

| Verified source anchor | Existing behavior and risk | Required test |
|---|---|---|
| src/discovery/activity.ts:73–126 | All observation revisions matching current CONVERGENCE policy/capability anti-joined to node7 receipts, ordered created_at/id; per-window SHA key inserts. Reported timeout. A completed receipt is not a pending-job marker; check multi-window receipt completeness and queued-but-unreceipted starvation. | All-receipted and partially completed multi-window history, same policy vs changed policy, candidate and window parity. |
| src/discovery/convergence.ts:24–65 | Current activity heads join revisions, anti-join convergence receipts by activity revision/policy, sort calculated_at/id. | Large heads with historical revisions, head replacement, policy replay, no duplicate findings. |
| src/discovery/discovery.ts:36–102 | History revisions (new entity/historical discovery) and current activity heads (composition) queried separately; both policy-scoped receipt anti-joins, sort calculated_at/id. Composition query reported ~37.7 s; if second SELECT fails, neither set gets inserted. | Separate explain and result identity for both; late history, composition change, policy change, predecessor window lineage. |
| src/discovery/geography/runtime.ts:20–77 | Current IP history heads + admission and policy; recent receipt lookup based on refresh hours; per-day idempotency key includes history revision, provider/policy. No token => zero work. | TTL expiry, repeated same day, changed policy/provider, admission revoked, rate limits; do not substitute a one-time event-only queue. |
| src/discovery/worker/main.ts:17–42 | Sequential batches activity/convergence/discovery (500 enqueue/100 process each), geography (250/25); 250ms active or 2s idle. Unhandled stage error ends loop; SIGTERM exits immediately. Compose restart can repeat failing stage. | Inject SQLSTATE 57014 per stage, restart, DB disconnect, graceful termination; other kinds continue and no lost or duplicate truth. |
| src/discovery/activity.ts:158–178,374–410; convergence/discovery/geography claim functions | SKIP LOCKED, state/available_at filters and SHA job uniqueness. Activity claim accepts QUEUED/FAILED, not expired RUNNING directly; compares lease but does not prove orphan RUNNING recovery. Activity handles failure inside transaction; SQL errors may abort transaction before failure update. Examine all kinds separately; not a proven production stuck-job incident. | Real PostgreSQL timeout/rollback, kill worker, expired lease, bounded retries, duplicate delivery, terminal failure and no partial receipt. |

Reported composition plan: Limit > Nested Loop Anti Join > Nested Loop > Gather Merge > Sort > Hash Join > Parallel Seq Scan. Estimated EXPLAIN only; no actual rows/buffers. Do not label proposed index as remedy until measured.

## 5. Schema, indexes and constraints

Verified immutable migration inventory: db/migrations/0001 through 0040 inclusive (40 files); latest 0040_node8g_operational_observability.sql. No new migration in 8P.0. Key verified contracts:

| Migration | Relevant identity, index, lineage |
|---|---|
| 0001, 0004 | Run/work-unit claim indexes, raw source/received/effective indexes; source checkpoints and calculation/definition heads. |
| 0005 | UNIQUE coverage_reconciliation_jobs(collection_run_id), coverage claim index; dirty bucket and source reconciliation state; coverage revisions/head FK. |
| 0006 | Partial UNIQUE (measurement_calculation_id, raw_record_id) and (measurement_calculation_id, canonical_record_id); claim (state, available_at, lease_expires_at, created_at); fact inputs RESTRICT raw/canonical/run references; immutable fact revisions. Existing job rows participate in discovery deduplication. |
| 0007 | Dirty claim (lease_expires_at, dirty_since); bucket revision lookup/as-of indexes, heads range index, distribution lookup (bucket_revision_id, dimension_key, rank); revision-linked distributions CASCADE on deletion, not permission to delete. |
| 0008–0009 | Observation/history revision entity lookup, active observation head indexes, first-seen head indexes; novelty receipt identity (history revision, calculation); lineage FKs including entity history for fact inputs. |
| 0022, 0026 | Routing dirty minute claim; recovery request/segment claim/priority, revision and lineage recovery artifacts. |
| 0033–0034 | Policy/head FK; activity revisions UNIQUE (entity_type, entity_key, resolution, bucket_start, revision_number), lookup by that key, head current revision UNIQUE; node7 job UNIQUE idempotency_key, claim (projection_kind,state,available_at,lease_expires_at,created_at); observation receipt PK (revision,policy,kind,scope). Observation/revision inputs RESTRICT. |
| 0035–0036 | Convergence and discovery receipts PK (input revision, policy); current finding head UNIQUE revision FK; activity/history/predecessor inputs RESTRICT. Existing activity lookup index is entity-scoped, not global calculated_at order. |
| 0037–0038 | Geography receipt PK (subject type/key, provider, policy, lookup_date) vs time-window predicate on looked_up_at; policy/lineage and semantic guards. Verify index selectivity before adding an index. |
| 0039–0040 | Runtime least-privilege roles and operations observability indexes; new producer writes must be authorized narrowly in future phases. |

Candidate investigations (not approved schema changes): global (calculated_at,id) for activity revisions; created_at/id for observation/raw/canonical candidate order where appropriate; TTL composite receipt index; partial claim indexes for hot states. Benchmark index use, write amplification, disk headroom, FK checks and equivalent ordering. Existing PK/unique receipt indexes already exist; do not add redundant duplicates. Never edit applied migration files.

`scripts/migrate.mjs:16–47` validates SHA-256 of exact file bytes against node_schema_migrations and wraps SQL and ledger insert in BEGIN/COMMIT. Several existing SQL files also contain BEGIN/COMMIT (e.g. 0034, 0006); validate effective atomicity on failure in isolated DB before relying on migration+ledger atomicity. CREATE INDEX CONCURRENTLY cannot run inside a transaction block: separate resumable online-index protocol with valid-index verification, crash recovery and ledger semantics required; do not insert concurrent DDL into current transaction wrapper.

## 6. Deployment and API separation

Verified deploy/production/compose.yml pins Node image variable, postgres:16-bookworm, default postgres cap 2g, service-specific memory limits, restart unless-stopped. Production script deploy.sh enforces digest, lock/preflight, durable backup evidence, forward migration with migration credential, role provisioning, runtime up, authenticated smoke and audit. smoke-test.sh checks HTTPS health and authenticated /v1/sources via stdin header; no full TechINT contract check. .github/workflows/publish-image.yml publishes on main and existing NODE-8J branch, not this feature branch. Retain all gates; actual host override topology and image identity unverified.

Node src/api/read-api.ts exposes /v1/sources and /v1/sources/status (coverage/acquisition/backfill LATERAL queries); src/api/auth.ts maps sources to sources:read, other protected paths to their corresponding scopes; src/api/server.ts routes auth/rate limits/errors; src/db/pool.ts uses configured connection max per process (not global). src/api/ops-api.ts provides operations data. CIP client.ts/config.ts/queries.ts/schemas.ts at companion SHA: server-only Bearer request, default 9s timeout, up to 2 attempts, retries 502/503/504 and transport; Zod safeParse, distinct NOT_CONFIGURED/UNAUTHORIZED/FORBIDDEN/RATE_LIMITED/INVALID_RESPONSE/UNAVAILABLE/REMOTE_ERROR (plus INVALID_REQUEST/NOT_FOUND), cached sources/status requests. An API health response is not proof of auth/schema/latency; 9s client deadline may fail before SQL timeout but this is a hypothesis, not confirmed cause. 8P.1 separately test local vs external HTTPS, preview vs production config, scoped requests, 24h/7d/30d status and redacted schema/latency results. Avoid logging tokens or URLs containing secrets.

## 7. Existing CI and acceptance reuse

Verified .github/workflows/ci.yml runs on PR and main push with PostgreSQL 16 service, npm install, lint/typecheck/unit, populated upgrade path, db:migrate twice and migration immutability, runtime, NODE-3/6.2/7 DB acceptance, NODE-8 role/operations/release/resilience/final acceptance, Compose and backup/restore gates. package.json has test:node3, test:node7, test:node8g/h/i/j and test:migration/runtime; no node8p scripts yet. Reuse scripts/test-node7.ts, scripts/test-node7-semantic-hardening.ts, scripts/test-node3-measurement-backbone.ts, scripts/test-migration.mjs, scripts/node8-load-acceptance.mjs (read-only HTTPS allowlist catalog/sources/ops, bounded load, P50/95/99 + error rate). Existing scripts are semantic and limited load checks, not proof of production-scale query performance. Add deterministic small DB tests in PR; large synthetic/appropriately authorized restored dataset benchmarks manual isolated CI with redacted aggregate artifacts, never production writes or secrets in logs. No new workflow or runtime code in this phase.

## 8. Outstanding live reconciliation — operator-only, read-only

To close the live gate, operator exports sanitized data via existing production Compose context (confirm actual override, project and env file; never print compose config, inspect Env, or runtime.env):
1. `docker compose ... ps` and per-service image ID; `docker image inspect --format '{{json .RepoDigests}} {{index .Config.Labels "org.opencontainers.image.revision"}}' IMAGE_ID`. Compare digest with release evidence and SHA; short image ID is not a registry digest. Report only version/digest and service aliases.
2. Run read-only psql in existing postgres service: `SELECT filename, sha256, applied_at FROM node_schema_migrations ORDER BY filename;`. Compare exact hashes with files from the inspected main SHA (e.g. sha256sum on checked-out db/migrations/*.sql on a trusted nonproduction machine). Flag missing/extra/hash mismatch; do not run migrate. Verify pg_indexes for affected tables and FK definitions; distinguish schema drift from code drift.
3. Collect `pg_stat_user_tables` estimated rows/dead tuples, pg_total_relation_size, pg_relation_size, pg_indexes_size; pg_stat_database counters with timestamps/reset time; grouped queue states/oldest age by kind and interval rate; pg_stat_activity wait classifications without SQL text or account details, effective pg_settings subset; scoped API latency/status only. Avoid heavyweight counts/EXPLAIN ANALYZE on busy production.
4. Restore authorized backup on isolated system with representative RAM/capacity; capture baseline EXPLAIN (ANALYZE, BUFFERS, SETTINGS) for read-only SELECT forms, bounded timeout, actual row counts, index plans and warm/cold context. Do not analyze mutating statements against production. Record redacted evidence in follow-up.

## 9. Risk register and phase decision

| ID | Priority | Status |
|---|---|---|
| R1 | P0 | Reported activity timeout and composition slow plan; actual buffer cost unknown. |
| R2 | P0 | CITEM unavailable root cause not diagnosed; connectivity/auth/schema/latency separate. |
| R3 | P0 | Production ledger and running image digest/revision not verified; no deployment permitted. |
| R4 | P1 | Broad anti-joins, serial stage failure and possible fairness/lease gaps; source-confirmed mechanisms, workload impact needs tests. |
| R5 | P1 | Revision/job growth, disk and memory pressure; no deletion until identity and retention proven. |
| R6 | P1 | Online index/migration ledger crash atomicity and role permissions need isolated tests. |
| R7 | P1 | No comparable throughput/latency baseline yet; establish instrumentation before optimizations. |

Repository audit is ready for review as documentation. Live evidence and CI are separate gates, not silently marked passed. Next 8P.1 after operator review; no runtime edit, deployment, merge, applied migration, deletion, checkpoint reset or credential change in this phase.
