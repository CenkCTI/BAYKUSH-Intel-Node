# NODE-8P.5E — Geography TTL Acceptance

The staged geography path adds an IP history outbox and a bounded refresh cursor keyed by the active GEOGRAPHY policy, geography capability signature, provider admission and TTL. New history revisions are captured transactionally; scheduled refreshes are selected only when the current receipt is older than the configured TTL. Legacy geography TTL scanning remains the default behind `NODE8P_GEOGRAPHY_INCREMENTAL_ENABLED=false`.

No provider token, production migration, deployment or merge is changed by this phase. The new path is isolated until PostgreSQL acceptance confirms outbox acknowledgement, provider/admission gating, policy replay, TTL expiry, duplicate delivery and reconciliation completion.
