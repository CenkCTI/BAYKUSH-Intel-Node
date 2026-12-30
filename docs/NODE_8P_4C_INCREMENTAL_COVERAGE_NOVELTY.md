# NODE-8P.4C.1 — Coverage and novelty audit

Baseline 6c6c447613fe9aa4ea3f902d85ca244f927ef9ef; CI 52752179539 completed successfully (52/52).

## Coverage
Verified src/measurement/coverage/runtime.ts: discoverCoverageJobs scans terminal collection_runs (SUCCEEDED, FAILED, PARTIAL, CANCELLED), excludes existing jobs in every state, orders by created_at and limits output. Unique identity collection_run_id. Claim handles queued and expired running jobs. Preserve acquisition windows, source-specific time axes, dirty bucket revisions, and existing schedule evaluation cursor. A terminal transition event must be atomic with its writer. Inventory all collection, recovery, cancellation and administrative writers before selecting trigger versus explicit producer. Do not assume terminal states cannot change; investigate reopening and existing job semantics. Retain legacy reconciliation.

## Novelty
Verified src/measurement/entities/novelty.ts: scans current history heads, joins revisions and first source, selects ThreatFox IP/DOMAIN/URL/HASH and MalwareBazaar sha256 HASH, checks receipt keyed by history revision and active calculation. Missing calculation rows can consume the limit. Fact application, history input and receipt share a transaction; candidate is currently read outside it. Incremental path must revalidate current head and active calculation under concurrency; do not project stale head blindly. Preserve first-seen time/date, acquisition basis, fingerprint, fact identity and receipt. New calculation versions require historical reconciliation even without new events.

## Staging
4C.2 inventory terminal writers and state transitions; choose atomic handoff and role boundaries.
4C.3 coverage migration/producer/consumer with bounded claim, idempotency, rollback and legacy parity.
4C.4 inventory entity history writers and calculation activation; define revision-aware handoff.
4C.5 novelty implementation with current-head validation, receipt parity, concurrency and version reconciliation.
4C.6 full CI, isolated workload benchmark and cutover criteria. No historical deletion or legacy removal until parity and production-scale evidence. No production migration or deployment.

This is a source audit and proposed design, not implementation or a measured performance result.
