# NODE-8P.5A.1 — Activity producer and receipt audit

Baseline 9eb026f, CI #478 successful. Staged design only; no production activation.

## Observed paths
- `src/measurement/entities/runtime.ts`: processEntityObservations appends observation revisions and updates heads; retractMissingObservations also appends revisions and updates heads. Both paths must emit durable events, including retractions. A database AFTER INSERT trigger is a candidate to cover alternate writers; enumerate grants and writers before adopting it.
- `src/discovery/activity.ts`: queuePendingActivityProjectionJobs selects immutable revisions with convergence-enabled capability and current CONVERGENCE policy. It excludes revisions having ANY ENTITY_ACTIVITY receipt for that policy, orders by created_at/id and limits revisions, not windows. INSTANT yields HOUR and DAY; DATE yields DAY. Each job is separately inserted using a SHA256 identity including revision, policy, entity and scope. A partially inserted/receipted revision can therefore be skipped by legacy discovery. Existing jobs and receipts must never be deleted or reset to compensate.
- processNextActivityProjectionJob claims QUEUED/FAILED, recomputes from current ACTIVE observation heads under per-window advisory lock, appends changed bucket revision/members/inputs, updates head, writes scope receipt and marks job SUCCEEDED in one transaction. Claim does not recover RUNNING directly. SQL failure handling in the same aborted transaction is a separate resilience concern (8P.6).

## Candidate implementation sequence
1. Verify all observation writers, role grants, policy activation and capability changes; add append-only event identity keyed by observation revision, pending partial index, least-privilege producer/consumer grants.
2. Extract shared window/job identity builder. Bounded consumer claims pending events SKIP LOCKED, locks/rechecks policy identity and capability, inserts every required window in one transaction, acknowledges only after all expected job identities exist. Missing policy remains pending; disabled capability needs explicit reconciliation on enablement. A receipt is not a substitute for checking every required scope.
3. Historical/policy reconciliation must enumerate immutable revisions (not just current heads), including retractions and partially receipted revisions. Use bounded stable cursor with activation generation; prove late arrival and capability enablement behavior. Preserve existing job identities and legacy default.
4. Test producer rollback, DATE/INSTANT, retraction, duplicate, partial receipt, missing policy, policy activation, capability enablement, concurrent claims, rollback/restart and actual bucket/member/input/receipt parity. Distinguish intentional repair of legacy partial-window omission from parity regression. Benchmark empty, sparse and historical backlog with real migrated schema; no cutover based solely on synthetic selector timing.

## Open gates
Exact migration/role audit, alternate writers, old-policy queued job behavior (head identity does not include policy), concurrent policy activation, and actual restored-data performance remain open. No schema or runtime changes in this audit slice. Next 5A.2: producer and role audit followed by staged outbox migration.
