# NODE-8P.4C.6 — Incremental Measurement acceptance

Baseline: 0018985b072bb9c33185c7ad04b1fadc48326c2d; CI 52807514627 succeeded. This is not a production benchmark.

## Required isolated workload matrix
Compare legacy-only, dual-path, and incremental-only candidates on identical restored or synthetic fixtures. Never disable legacy in production for this experiment. Include empty queue with large history, small delta, large backlog, new calculation, reactivation, obsolete revision, missing calculation, terminal run reopening, concurrent workers, rollback and restart. Use bounded batches and identical calculation/source scopes.

## Evidence
Record elapsed time, rows scanned/returned, shared buffer hits/reads, temporary blocks, queue age, committed throughput, transaction duration, lock waits and deadlocks. Alternate variants and report sample count and median/tail latency; do not infer production SLA from synthetic data. Compare exact job identities, active fact identities and values, revision provenance, receipts, dirty buckets and source checkpoints. No missing or duplicate logical output is acceptable.

## NODE-8P.4C.6K.4 — Concurrent facts and dirty buckets

Run `npm run test:node3` with `NODE3_ACCEPTANCE_CONFIRMED=true` only in a freshly migrated disposable PostgreSQL 16 acceptance database with the preceding CI fixtures, at least three connections and no other workers. Synthetic history, facts and aggregates commit. The test requires an empty dirty queue, checks its exact contents before invoking the global aggregator and fails on unexpected keys or revisions. Leave the final invariant audit enabled.

- A committed outbox row must be skipped while locked and become claimable after rollback. Two independent consumers must acknowledge distinct eligible events, preserve their inputs and receipts, and find no work on replay.
- The controlled `NODE8P_NOVELTY_LOCK_PROBE` holds one transaction open until PostgreSQL confirms the second is waiting on its dirty bucket upsert. Both transactions roll back. The observed wait is a lower bound for this forced case only.
- Each `NODE8P_NOVELTY_CONCURRENT_FACT` sample times two drains through independent commits. After one warm-up per case, six paired rounds alternate order. Shared UTC dates yield three dirty keys at revision two. Separate UTC dates yield six at revision one. The real aggregation worker must settle each expected key with the correct distinct value and input count, leaving zero dirty rows. Setup, verification, the probe and aggregation are outside the timed interval.
- Compare medians and paired differences by scope. Different upsert paths and scheduling affect elapsed time, so differences alone cannot quantify time spent waiting for locks.

## Verified subsequent acceptance
- CI #469 (`e9ad386`): revision parity, committed stale revision and writer rollback lock probes passed; PostgreSQL activity snapshots refreshed between polls.
- CI #470 (`cde5453`): default-off coalescing wiring and symmetric rollback warmup passed. Four samples per variant on eight committed events: 1 worker OFF/ON 23.580/24.142 ms; 2 workers 19.135/14.098 ms; 4 workers 19.614/10.537 ms. Synthetic only.
- CI #471 (`a682eb6`): missing active calculation no-starvation and historical reconciliation re-read after concurrent history replacement passed. The cursor query locks identities before reading immutable revision provenance.
- Separate incremental stage telemetry and failure isolation tests exist in `tests/node8p-incremental-stage.test.ts`; all three Compose variants preserve opt-in novelty and coalescing flags.

- CI #472 (`dadab8e`): actual registry activation waited for a pinned consumer calculation head; terminal insert/reopen before claim, rollback and identity tests passed; actual API/ingest/projection role acceptance passed. Reopening an already acknowledged run retains the existing legacy job identity.

- CI #473 (`82a869d`): real writer with reversed entity order waited on the first head while the second remained unlocked; rollback preserved both old outbox events and subsequent receipts. All producer, consumer and reconciliation dirty writes are deferred to a common sorted flush. Non-coalesced mode still writes each reason separately; direct, ordered and coalesced snapshots match.

- CI #474 (`2b50793`): all tests passed, including 101k-row keyset plan fixture, but late cursor median 10.671–11.552 ms vs first page 0.053 ms exposed prefix scanning despite index use. The subsequent candidate replaces broad type predicates with independent typed cursor seeks and asserts entity-key index conditions; final validation is required.

## Open gates
- Coverage re-evaluation after an already completed run is reopened is not implemented by either legacy or incremental job identity; separate policy decision before cutover.
- Historical reconciliation keyset plan under restored workload. `NODE8P_NOVELTY_KEYSET` measures the real selection SQL against a synthetic 101,000-row indexed fixture; records five samples per cursor, exact selected keys, buffer and plan node counters. Not a restored workload result.
- Legacy discovery still executes in dual-path mode: lower incremental cost alone does not establish lower total tick cost. NODE-8P.4D owns backlog drain and old/new candidate parity before cutover. Stop at this boundary.

## Cutover
Keep all legacy paths until exact parity and bounded recovery are demonstrated. No production migration, deployment, deletion or legacy removal authorized here. Record restored workload results and explicit operator approval before any cutover. Rollback must preserve outbox events, immutable history, receipts and checkpoints.
