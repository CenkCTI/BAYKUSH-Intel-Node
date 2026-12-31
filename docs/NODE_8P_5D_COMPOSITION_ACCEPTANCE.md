# NODE-8P.5D Composition Discovery Acceptance

## Scope

This staged handoff adds an incremental composition outbox for activity-bucket revisions. Legacy discovery remains the default; the incremental worker path is isolated behind `NODE8P_DISCOVERY_INCREMENTAL_ENABLED`.

## Guarantees

- Activity revisions are captured only when the entity capability enables composition.
- Outbox delivery is idempotent and acknowledges events only after an active DISCOVERY policy is read.
- Current activity heads are re-resolved before enqueue, so a superseded predecessor cannot create a stale composition job.
- Composition projection compares the current bucket with the immediately preceding bucket and records both revision IDs in `discovery_finding_inputs`.
- Bounded reconciliation scans current heads and restarts from the beginning when policy or capability signatures change.
- Acceptance covers privilege boundaries, rollback, partial receipt recovery, predecessor resolution, idempotent replay, and reconciliation completion.

## Rollout

Keep the flag disabled until CI acceptance is green. No production migration or deployment is performed by this change.
