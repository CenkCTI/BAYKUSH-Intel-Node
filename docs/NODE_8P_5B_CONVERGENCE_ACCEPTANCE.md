# NODE-8P.5B — Incremental convergence acceptance

5B connects committed activity bucket revisions to convergence projection jobs through a durable outbox. The legacy activity candidate scan remains the default. The incremental path is enabled only with \`NODE8P_CONVERGENCE_INCREMENTAL_ENABLED=true\`.

The outbox trigger records every appended activity bucket revision, including EMPTY revisions created after retractions or changed windows. The consumer resolves stale events to the current bucket head, inserts an idempotent CONVERGENCE job under the active policy, and acknowledges the event in the same transaction. A policy and capability keyed cursor provides bounded historical reconciliation; policy or capability changes start a new generation.

CI acceptance runs on the isolated migrated PostgreSQL database and verifies:

- three activity heads produce three convergence jobs and receipts;
- rollback leaves both outbox events and jobs unchanged;
- repeated delivery is idempotent;
- current heads are used when an older activity revision event is delivered;
- reconciliation completes in bounded pages and reaches a stable zero-work state;
- the projection role can read and acknowledge the outbox but cannot directly insert or delete events;
- the legacy path remains available for rollback.

This phase does not activate the flag in production, apply a production migration, merge the PR, or remove the legacy scan. Production cutover still requires exclusive worker mode, restored-data parity, queue monitoring, and an explicit release decision.
