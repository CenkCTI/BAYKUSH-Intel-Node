# NODE-8P.4D — Backlog drain and legacy/incremental parity (staged)

Baseline dd51d0e: CI #475 SUCCESS. No merge, deployment, production migration, production backlog processing, or 8P.5 work.

## Candidate
Bounded transactional keyset replay for canonical, RAW and terminal collection-run identities, reusing precisely the existing enqueue primitives. Cursor is a returned value, not durable state: adopt only after commit, repeat from null on interruption with unknown transaction outcome or source/calculation/policy change. Existing unique job identity and ON CONFLICT DO NOTHING retain previous states, leases, attempts and provenance. Independent per-target pages avoid canonical-first starvation. Durable outboxes cover newly committed eligible inputs; an old input without an outbox event (or acknowledged against an old active calculation/disabled source) requires historical replay. Legacy remains enabled; no cutover switch or worker activation. Novelty continues to use its existing calculation reconciliation cursor.

## Isolated acceptance
- Temporary migrated-schema fixture with 12,000 raw, canonical and coverage input rows each; 3 samples per scenario/variant, alternating order. Empty, small delta, historical backlog (half of input rows, sparse outbox), source reactivation and new calculation. Exact drained job identities, state, retry metadata and existing IDs match legacy; pure outbox-only is required to show a residual historical gap. Terminal-to-running coverage event remains pending. Per-pass input bounds, work counts, elapsed wall time and p95 pass time are logged, savepoint rollback restores the original fixture. Note legacy shares a 250 canonical/RAW job budget; dual/replay have separate per-target bounds, so compare total convergence time and identify different work budgets, not an equal-work microbenchmark. Measurements are single-session enqueue/discovery only, not committed worker throughput.
- Real migrated-schema rollback/restart and zero residual legacy candidate checks; source checkpoint digest comparison.
- Real novelty legacy, dual and reconciliation parity compares logical fact identity/value/revision provenance, receipts and dirty-bucket state on identical savepoints.
- Existing concurrent claims/rollback, role, dirty bucket, audit and CI tests remain enabled.

## Release boundary
Retain existing runtime defaults. No historical replay in production until durable cursor/activation orchestration, restored representative data, whole-worker end-to-end throughput, bounded recovery under concurrent arrivals and explicit operator approval are available. Coverage jobs already completed before run reopening retain current identity; re-evaluation requires separate policy. No production SLA conclusions from fixtures.
