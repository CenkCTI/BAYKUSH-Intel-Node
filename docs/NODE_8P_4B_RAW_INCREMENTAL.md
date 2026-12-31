# NODE-8P.4B.1 — RAW producer audit

Baseline: d200ecb03b4bed265ba4c4fbeb691c7e0197d91d; CI run 52697486091 completed successfully (52 steps).

## Verified source
`src/runtime/repository.ts`: insertRawBatch inserts immutable raw records, deduplicates by (source_definition_id, source_record_id, payload_sha256), and returns only newly inserted IDs. persistWorkSuccess asserts lease and performs batched raw inserts, normalization enqueue, checkpoint revision, work/run state and health updates in one transaction. Proposed handoff is a bounded set-based outbox insert using returned IDs in that same transaction. No direct projection grants to ingest. Duplicate raw records must not create duplicate events. Preserve checkpoint rollback and provenance.

`src/measurement/projection/candidate-sql.ts`: RAW eligibility is enabled source, definition source scope, active definition/calculation heads, and exact RAW_MEASUREMENT_KEYS whitelist (vulnerability.cisa_kev.membership_removals_observed, vulnerability.cisa_kev.catalog_size, exploitation.epss.scored_records). No canonical record-kind filter. Existing job identity applies across all states. Preserve legacy reconciliation for historical records, calculation changes and source reactivation.

## Staged design
Separate raw outbox with identity FK, pending partial index, ingest INSERT only, projection SELECT and acknowledgement UPDATE only. Consumer bounded SKIP LOCKED claim, projection insertion and acknowledgement in one transaction. Reuse shared RAW whitelist; no duplicated source eligibility rules at producer. Evaluate storage amplification from all-source events and producer failure coupling before activation. Review every alternate raw writer and fixture cleanup before claiming complete coverage. No historical backfill or deletion.

## Acceptance
Actual role tests; producer checkpoint rollback and duplicate replay; consumer job/ack rollback; concurrent claims; disabled source and new calculation reconciliation; scoped legacy identity parity; CISA KEV and EPSS fixtures; full CI. Production scale, storage cost and throughput remain unverified. This phase is documentation only; no migration, runtime change, merge or deployment.
