# NODE-8P.2C — Queue telemetry

8P.2B NODE validation run 52599398038 passed. Production connectivity, effective timeout, deployment digest, and live benchmark are still unverified.

## Queue evidence

The opt-in read-only operator CLI `node dist/cli/node8p-queues.js` collects 21 separate observations from nine queue populations: Measurement projection, coverage reconciliation, four NODE-7 projection kinds, and three dirty queues (measurement, coverage, routing). For job queues report QUEUED, RUNNING, and FAILED separately; NODE-7 FAILED is retry-eligible under existing claim rules while Measurement/coverage FAILED is terminal under the current claim predicates. QUEUED includes delayed jobs; RUNNING is state, not proof of a valid lease or a live worker. Dirty entries are reported together, not as jobs. This does not measure inputs not yet discovered/enqueued.

Each query aggregates at most cap+1 visible matching rows, without a global sort or unbounded completed-history count. Default cap 10,000, max 20,000; EXACT when the entire matching population fits, LOWER_BOUND when truncated (both count and oldest observed age are lower bounds, not estimates of total), UNKNOWN on failure, invalid result or overall budget exhaustion. Empty known queues have count zero and null oldest age. Age uses created_at for job queues and dirty_since for dirty queues, relative to each DB statement time; not available-at wait time or historical bucket age. No cross-query consistent snapshot is claimed. LIMIT bounds visible rows, not disk pages or dead tuples. Queries are sequential, with 750ms server statement timeout, 250ms lock timeout, 12s initiation budget, one connection, default read-only transaction mode. Heartbeat read is separately bounded to 101 rows and 750ms. No poll loop, new migration, index, endpoint, or privileges. Use an existing authorized SELECT-capable database connection, never a new public endpoint.

## Committed transition rates

Existing 8P.2B process telemetry is extended with committedEnqueued, committedSucceeded, committedRemoved counters. Observe inserts only after autocommit or transaction completion; projection and reconciliation count actual successful UPDATE row counts after commit (skipped lease is not success). NODE-7 successful claim processing is counted after its transaction returns true, not on caught failure. Dirty deletes are counted from actual affected rows after commit. No telemetry-specific writes or extra SQL inside worker loops. Partial committed work before a later failed stage remains visible. Dirty enqueues have no reliable single producer boundary and are UNKNOWN; no estimate is invented.

The operator CLI reads only fresh (60s) Measurement/Discovery heartbeat performance metadata and projects an allowlisted counter set. No instance host names, SQL text, connection strings or arbitrary metadata are exported. Missing counters from old binaries are null. Rates compare two observations of the same process epoch, elapsed monotonic time and advancing heartbeat timestamp; resets, regressions or absent prior values produce null. Per-process rates represent observed committed inserts / successes or dirty deletes on this binary, not a durable global event ledger; process crash between commit and observation can lose counts, and old/other workers may not instrument. Exact queue depth differences are computed only for two exact observations with increasing observation times. Net depth change is not the same as arrivals minus success (e.g. retries, cancellations, leases and other producers).

## Usage after approved build, never against an unauthorized DB

Use the existing DATABASE_URL or DATABASE_URL_FILE secret mechanism with a read-only role and restricted output location. On the authorized host (or isolated restored database):

```sh
umask 077
node dist/cli/node8p-queues.js > queue-first.json
# After a meaningful observation interval:
node dist/cli/node8p-queues.js --previous queue-first.json > queue-second.json
```

Optional `--cap 1000` lowers sample cost. Do not raise cap or repeatedly run on a busy small production host without reviewing impact. If production is still running older code, queue snapshots may work with the documented schema, but transition metrics remain null until instrumented workers run. Prefer isolated restore for exact large counts, query plans, throughput and overhead benchmarks. No production execution or deployment has been performed by this PR.

## Acceptance

Deterministic tests cover bounded query shapes, exact/empty/lower-bound/unknown, budgets, retry semantics, process epoch and invalid comparisons, partial committed work and missing counter handling. A CI-only PostgreSQL test checks real migrated query shapes and isolated temporary fixtures. Remaining gates: full PR CI, actual production/representative restore samples, overhead and clean restart. Next 8P.2D — database/API baseline.
