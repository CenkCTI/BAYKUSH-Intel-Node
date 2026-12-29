# NODE-8P — Performance, Scalability & Reliability Roadmap

Date: 2026-12-29. Starting point: Node main `fd440c6611c7104f31eaa45f8f3f25d868f331d0`, CIP #111 draft at `3e280236b8b141468df3e3a80069e305ce65ef0e`. See [NODE_8P_AUDIT.md](NODE_8P_AUDIT.md). This extends NODE-8A–J, not a rewrite. Each phase is reviewed before proceeding.

## Non-negotiable invariants

Raw/canonical evidence immutable, provenance/lineage, revisions, receipts and calculation/policy identities preserved; no source checkpoint reset, no private CIP investigation data ingested. UNKNOWN is not zero; coverage gaps are not absence of activity; IOC count is not attack count; infrastructure geography is not attacker origin. API v1 response shapes, scopes and pagination remain backward compatible. No merge, deployment, applied production migration, data deletion, credential change or volume deletion without explicit operator authorization. Applied migration bytes never modified. No runtime edits in 8P.0.

## Incremental architecture (design candidate, not implementation)

Keep existing durable storage and job tables where possible. New input committed -> transactionally enqueue only affected version/policy work -> bounded claim/process -> atomic truth/receipt/head/dirty state; bounded, resumable reconciliation handles historical gaps, version/policy activation and recovery. No normal-loop full-history scan after parity proven. Raw and canonical production paths are distinct, as are observation/history revisions and current activity heads. Geography needs TTL and admission/provider scheduling independently. Existing coverage cursor and routing dirty minutes already implement incremental patterns; preserve them. Do not equate an enqueued job with a completed receipt. Durable queue identity survives replay and any future archival.

### Proposed boundaries to validate

| Producer | Work identity and atomicity boundary |
|---|---|
| Raw insert (runtime/repository.ts persistWorkSuccess) | Calculation version + raw ID, with existing normalization/checkpoint tx; distinguish inserted vs existing raw and source eligibility. |
| Canonical normalization (runtime/normalization.ts) | Calculation version + canonical ID, same transaction as committed canonical record; normalization versions and replay. |
| Terminal run transition | Coverage reconciliation keyed by run ID; all terminal outcomes, no checkpoint mutation. |
| Observation/history revision (measurement/entities/runtime.ts) | Activity policy + observation revision + resolution/window; novelty calculation + history revision; Discovery policy + history revision. Include retractions and changed head semantics; verify activity multi-window receipt completeness. |
| Activity bucket revision/heads (discovery/activity.ts) | Convergence and composition policy + affected current activity revision, preserving previous window dependency and lineage. |
| Policy/calculation activation | Explicit bounded backfill/reconciliation cursor by stable time/ID with durable completion state; concurrent/replayed inputs must not be missed. |
| Geography | Provider/policy/subject/history revision + refresh eligibility; preserve TTL, daily key, admission, rate control and receipt history. |

These are audit-derived design candidates; test all call sites and role grants in corresponding implementation phases. Start dual-path parity in isolated DB, produce dry-run candidate differences, then switch behind controlled rollout; no permanent dual writing or dropping legacy reconciliation until equivalence validated.

## Phase gates

| Phase | Priority | Scope / deliverable | Acceptance gate |
|---|---|---|---|
| 8P.0 | P0 | Repository and reported production audit, documentation branch / draft PR only. | Commit-pinned evidence, risk/test map, CI result, operator-only live ledger/digest check outstanding. |
| 8P.1 | P0 | Separate API connectivity/failure diagnosis. | Local vs external HTTPS; auth scopes, HTTP/error classes; CIP preview vs production 24h/7d/30d response validation. Root cause evidenced, no secret exposure. |
| 8P.2 | P1 | Instrumentation using NODE-8G ops health, not new monitoring stack. | Comparable per-stage duration/queue age/throughput and DB/API baseline, overhead bound, ops:read required. |
| 8P.3 | P1 | Immediate SQL optimization; first no-schema query changes, then evidence-based index candidates. | Identical candidate IDs/order, actual buffers/time improvement restored-data benchmark, migration failure/ledger/role checks. |
| 8P.4 | P1 | Incremental Measurement, staged by canonical, raw, coverage/novelty reconciliation and cutover. | New inputs processed without historical scan, 127k reported backlog preserved, version/replay/backfill parity and fairness. |
| 8P.5 | P1 | Incremental Discovery, one subtype at a time: A Activity, B Convergence, C new entity, D composition, E geography TTL, F policy reconciliation. | Same findings/current heads/lineage/receipt identities; no historical scan in normal loop; tested concurrency and retries. |
| 8P.6 | P1 | Queue lifecycle and worker resilience; lease recovery, retry cap/backoff/jitter, failure isolation, graceful shutdown, controlled concurrency/backpressure. | Real SQL cancellation, worker kill, DB restart, duplicate delivery, stall and terminal failure tests; no lost truth. |
| 8P.7 | P2 | Storage amplification, no-op recomputation, retention/partition/archive options and backup timings. | Growth classified per relation and index; dedup and retention invariants proven; explicit operator approval before destructive work. |
| 8P.8 | P2 | PostgreSQL small-host budget: connections, RAM, work_mem/parallel workers, autovacuum, CPU/I/O and container caps. | Benchmark on representative 6.7 GiB / 2 GiB DB allocation; quantify peak RSS, swap, latency and query throughput before tuning. |
| 8P.9 | P1 | API performance and CIP compatibility. | Endpoint P95 and error budget; bounded pagination/date range/fan-out; 7 CIP views and v1 schema parity; API/worker isolation. |
| 8P.10 | P1 | Regression and performance acceptance. | Small, medium, production-scale and mixed load, restart, duplicate, historical/policy replay and populated upgrade matrix. |
| 8P.11 | P1 | Safe release using existing NODE-8H–J deployment/rollback/acceptance machinery. | Digest-pinned release, encrypted off-host backup + restore proof, migration gate, host override preflight, authenticated smoke, CIP live acceptance, rollback plan and explicit approvals. |

## Phase 8P.1 checklist

Node: src/api/server.ts, read-api.ts, auth.ts, ops-api.ts, src/db/pool.ts, deploy/production/scripts/smoke-test.sh. CIP #111: src/lib/baykush-node/client.ts, config.ts, queries.ts, schemas.ts. Query same endpoints locally and through authorized external HTTPS: /v1/health, /v1/sources, /v1/sources/status with identical bounded windows (24h, 7d, 30d). Record HTTP code, client error category, timing, safe schema validation result and environment (preview vs prod) without request credentials, full headers or intelligence payload. 9s default CIP timeout vs reported 30s DB statement timeout is hypothesis only. Diagnose failure independently of DB optimizations; do not extend timeout blindly. Do not touch CIP until relevant evidence and explicit scope are established.

## 8P.2–3 measurement protocol

Before/after record dataset version and row estimates, policy/calculation versions, head counts, current index definitions, concurrency and hardware/resource budget, warm/cold state, p50/p95/p99, actual rows/buffers, rows selected, query plan, oldest queue age and arrival/completion rates, errors/retries, CPU/RAM/I/O. Keep all query results semantically equivalent. Compare all-receipted, large backlog, partial receipt, mixed source and new policy cases; use restored authorized sanitized data or synthetic generated fixtures in isolated environment only. Candidate global order/claim/receipt indexes are not adopted based on estimated plan. Existing PKs/unique constraints must be retained. No CREATE INDEX CONCURRENTLY inside migrate.mjs transaction; design separate online DDL protocol with restart-safe valid-index checks and ledger evidence. Test nested transaction/ledger failure handling in isolated DB.

## 8P.4–6 implementation slices

* 4A canonical path and exact same existing job identity; 4B raw path and source fairness; 4C terminal coverage and novelty reconciliation plus version-change cursor; 4D backlog drain and old/new candidate parity before cutover.
* 5A observation revision -> activity windows; 5B activity heads -> convergence; 5C history revision -> new entity; 5D composition with predecessor dependency; 5E geography refresh/expiry; 5F explicit policy activation/reconciliation. Each adds duplicate/crash/late-arrival/receipt tests; do not remove legacy scan as fallback prematurely.
* 6A per-kind claim and expired lease state audit; 6B transactional failure/rollback and bounded retry classification; 6C graceful shutdown and failure isolation; 6D rate/backpressure/load tests. Preserve SKIP LOCKED and validate concurrency under actual DB transaction cancellation. Measure fairness before changing worker counts.

## Storage, API and acceptance constraints

No cleanup in 8P.7 until completed queue entries' role in deduplication is accounted for permanently; existing NOT EXISTS can requeue deleted job history, and FKs may cascade. Retain raw/canonical, provenance, immutable revisions and receipts. Any archive/partition strategy must preserve read semantics and dedup, be restore-tested and separately authorized. Measure no-op versus changed-input revision creation and index/heap/TOAST separately.

8P.9 covers /v1/health, /v1/sources, /v1/sources/status, /v1/techint/{measurements,comparison,records,changes,discovery,convergence,geography/map}, plus exact entity profile/lineage/geography/infrastructure context. Compare bounded date ranges and concurrent CIP fan-out; test auth, rate limits and error/unknown semantics. CIP PREVIEW-6L final acceptance only after real Node data and browser verification; current CIP draft remains unchanged in 8P.0.

Provisional 8P.10 targets (not an SLA): source registry p95 <1s, normal TechINT read p95 <5s, no recurring SQL timeouts on representative large dataset, backlog non-growing under normal arrival, zero duplicate canonical/projection truth or provenance loss, bounded disk growth and no persistent API/worker starvation. Agree target hardware, dataset and concurrency, duration and measured baseline first; record failures, not just averages.

## GitHub Actions strategy / phase reporting

Use existing NODE validation CI (PR, main push) and prior NODE-3/7, NODE-8G/H/I/J, migration, runtime, recovery and role tests. Keep normal PR fixture tests deterministic and bounded; future scripts (not yet implemented) test:node8p, test:node8p-db, test:node8p-performance, test:node8p-upgrade, test:node8p-api. Heavy benchmark isolated manual workflow; no indiscriminate live load. Reuse node8-load-acceptance.mjs for bounded read-only catalog/sources/ops test, extend only after review. No local or production tests invoked in 8P.0; CI triggered by the documentation PR.

For each phase, record:
- base/head commit, files, draft PR link, CI run status and conclusion (pending is not pass);
- evidence with actual values vs hypotheses, dataset and resource context, parity results;
- risks, incomplete gates, rollback/control-plane implications and next small phase;
- explicit approval required for merge/deploy/migrations/deletion/credentials, not implied by CI success.

8P.0 is a **documentation-only repository audit**. Live migration ledger/checksum, image digest, effective host topology and production performance baseline are outstanding. 8P.1 is next after review; no runtime modifications until approved to proceed.
