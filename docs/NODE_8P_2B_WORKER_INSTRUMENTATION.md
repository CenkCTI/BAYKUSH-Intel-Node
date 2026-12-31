# NODE-8P.2B — Worker instrumentation

## Scope and compatibility

8P.1 static diagnosis CI run 52544805382 passed; its production connectivity and effective timeout remain deferred by operator direction. This change instruments the existing nine Measurement stages and four Discovery stages in their existing execution order. No queue claim, lease, retry, failure persistence, scheduling interval, batch limit, database schema, role privilege, API contract or deployment setting is changed.

The fixed-size, in-memory per-process counters are serialized into the existing NODE-8G heartbeat `runtime_heartbeats.metadata.performance` on its existing cadence. No new SQL statements or per-job telemetry writes are added. Normal heartbeat metadata is retained. The API health response is unchanged; access to performance metadata is currently via authorized DB operator inspection, not the CITEM UI. No generic logs or exception messages are emitted by the telemetry.

## Metrics and limitations

- `started`, `returned`, `threw`, `inFlight`: stage invocations, not individual job outcomes. Durations use a monotonic clock and represent entire stage batches including queue discovery/polling, not SQL execution time.
- `returnedUnits`: numeric result from a Measurement stage, e.g. discovered jobs/buckets or truthy tick returns. It is not necessarily committed successes (some existing ticks return true after recording a failure or after an obsolete work claim).
- `queuedUnits` and `processedUnits`: Discovery batch result fields, not independent database-level counters. Counts are accumulated only when the stage returns; partial completed work in a stage that throws is not captured.
- `elapsedMsTotal`, `elapsedMsMax`, `elapsedMsLast`: cumulative completed invocation duration, including escaping errors; maximum/last are null if no invocation completed.
- `handledErrors`: observations at existing job error handling boundaries, including missing projection registration. `escapedErrors`: exceptions that escape the stage. These can both occur in one stage (e.g. original query fails then failure persistence fails), so do not sum them as a count of unique failed jobs. Other internal failures not observed at these boundaries are not guaranteed to be counted.
- SQLSTATE 57014 with recognizable statement-timeout reason is classified as `statementTimeout`; other 57014 is `queryCanceled`. 55P03 with recognizable lock-timeout reason is `lockTimeout`; other errors are `other`. No error text, token, SQL, entity or job identifier is persisted by this telemetry. These are observed application failure classes, not exhaustive PostgreSQL timeout or retry statistics.
- `processEpoch`, `startedAt`, `elapsedSinceStartMs`: counters reset on restart. Compare snapshots from the same component, instance, and process epoch; a missing or stale heartbeat means unknown, not zero. Counter differences over elapsed monotonic time can estimate returned work rates, not exact committed service throughput.

Read-only operator inspection (only in an already authorized database context):
```sql
SELECT component, instance_id, heartbeat_at, metadata->'performance' AS performance
FROM runtime_heartbeats
WHERE component IN ('MEASUREMENT', 'DISCOVERY_WORKER')
ORDER BY component, instance_id;
```

## Acceptance

Seven deterministic tests cover stage cardinality, time/count semantics, result and exception identity, handled versus escaping errors, simultaneous observation isolation, snapshots/restart epochs, and SQL cancellation classification. Existing PR CI covers lint/typecheck/unit/runtime acceptance. Production heartbeat persistence, overhead and live benchmark are not yet verified. No merge or deployment. Next after CI review: 8P.2C queue telemetry, using queue-specific authoritative counts, bounded cost, and age semantics. 8P.2D covers database/API baseline and retry rates.
