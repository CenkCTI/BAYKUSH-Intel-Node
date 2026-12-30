# NODE-8P.4C.6 — Incremental Measurement acceptance

Baseline: 0018985b072bb9c33185c7ad04b1fadc48326c2d; CI 52807514627 succeeded. This is not a production benchmark.

## Required isolated workload matrix
Compare legacy-only, dual-path, and incremental-only candidates on identical restored or synthetic fixtures. Never disable legacy in production for this experiment. Include empty queue with large history, small delta, large backlog, new calculation, reactivation, obsolete revision, missing calculation, terminal run reopening, concurrent workers, rollback and restart. Use bounded batches and identical calculation/source scopes.

## Evidence
Record elapsed time, rows scanned/returned, shared buffer hits/reads, temporary blocks, queue age, committed throughput, transaction duration, lock waits and deadlocks. Alternate variants and report sample count and median/tail latency; do not infer production SLA from synthetic data. Compare exact job identities, active fact identities and values, revision provenance, receipts, dirty buckets and source checkpoints. No missing or duplicate logical output is acceptable.

## Open gates
- Actual concurrent novelty consumers and registry activation, history writer/outbox integration, multi-entity lock ordering and stale joined revision risk.
- Coverage terminal insert/reopen behavior and actual role permissions.
- Separate incremental stage telemetry and failure isolation; current novelty stages share a metric.
- Historical reconciliation keyset plan and missing-calculation starvation.
- Compose opt-in wiring and default-off acceptance.
- Legacy discovery still executes in dual-path mode: lower incremental cost alone does not establish lower total tick cost.

## Cutover
Keep all legacy paths until exact parity and bounded recovery are demonstrated. No production migration, deployment, deletion or legacy removal authorized here. Record restored workload results and explicit operator approval before any cutover. Rollback must preserve outbox events, immutable history, receipts and checkpoints.
