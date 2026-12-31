# NODE-8P.5C — Incremental novelty acceptance

5C adds a durable handoff from immutable entity history revisions to NEW_ENTITY and HISTORICAL_DISCOVERY jobs. The migration installs a fixed trigger on history revisions and a policy/capability keyed reconciliation cursor. The worker flag is staged and defaults to false.

The incremental discovery batch drains novelty outbox events, reconciles bounded history pages, preserves the existing composition path, and claims only the active DISCOVERY policy. Job identity, discovery receipts and current finding heads remain unchanged.

CI acceptance should verify outbox acknowledgement, rollback, duplicate delivery, current policy filtering, role boundaries and bounded cursor completion on the migrated PostgreSQL fixture before this flag is considered for rollout.
