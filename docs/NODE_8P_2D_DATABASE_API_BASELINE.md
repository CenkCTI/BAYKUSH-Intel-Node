# NODE-8P.2D — Database and API baseline

## Read-only operator collection

Run on an authorized operator host using the existing database secret configuration (DATABASE_URL or DATABASE_URL_FILE). No migration, extension installation, statistics reset, tuning, or production workload is part of this phase.

```sh
npx tsx src/cli/node8p-db.ts > db-before.json
# After a representative interval:
npx tsx src/cli/node8p-db.ts --previous db-before.json > db-after.json
```

The CLI opens one connection, sets session-only read-only, statement and lock timeouts, and executes three bounded catalog/extension aggregate queries. It collects current-database connections, PostgreSQL cumulative transactions, buffer hits/reads, temporary bytes/files, deadlocks and block I/O timing (only when enabled). Client activity is grouped by a fixed state/wait-type catalog and excludes the collector itself. Restricted activity visibility produces UNKNOWN states; catalog errors or unavailable statistics are null. No SQL text, connection addresses, user names, or PID values are returned.

Compare only the same database OID, postmaster start and database statistics reset epoch with positive observed time. Counter regressions yield null rather than a misleading negative rate. Bigint counter deltas are decimal strings; rates and ratios are approximate numeric values. Buffer hits represent PostgreSQL shared buffers, not storage-level cache hits. Connections are a point-in-time database count, compared against the instance-wide configured maximum, not a capacity forecast.

Optional pg_stat_statements (if already installed and visible on the session search path) returns only current database totals, without query text: calls, rows, entries, execution time, reset and deallocation counters. Mean execution time is an interval delta only on a matching epoch/reset and unchanged deallocation count; individual statement resets or other composition changes may be undetectable. Null means unavailable, not zero. No per-query percentile, SQL plan or I/O latency is inferred.

## Process-local instrumentation

`GET /v1/ops/performance` uses the existing ops:read authentication, method and rate-limit boundary. It reads no database rows and exposes fixed route templates (never raw entity IDs or query parameters), request counts, aborts, in-flight counts, grouped HTTP response statuses, and completed/2xx latency histograms. The response is a snapshot before its own request finishes. Process epochs distinguish restarts; percentiles are bucket upper bounds (null for empty or overflow), not exact percentiles. Histograms are cumulative within one process and only cover requests handled by that process. No automatic scraping is enabled.

The pool instrumenter records idle, total, non-idle and waiting clients plus configured max. Actual client checkout-to-release duration includes all work holding the client; it is **not SQL execution time**. Explicit withTransaction acquisition and transaction duration are separately measured. Error counters are classified without retaining exception messages; pool release errors and explicit transaction errors may overlap and must not be added as unique incidents. The API endpoint returns its own pool snapshot; other processes attach databasePerformance to their existing heartbeat metadata.

Authorized database operators may inspect fresh worker samples without modifying runtime data:
```sql
SELECT component, heartbeat_at, metadata->'databasePerformance' AS database_performance
FROM runtime_heartbeats
WHERE heartbeat_at >= statement_timestamp() - interval '60 seconds'
  AND metadata ? 'databasePerformance'
LIMIT 100;
```
Only the specific telemetry key is selected. Missing heartbeat or sample does not imply zero load. API production readiness remains probe-only and does not require writes.

Queue worker telemetry now includes committedClaims and committedRetryClaims (attempt number > 1). The existing queue collector produces claimsPerSecond, retryClaimsPerSecond and retryShare over matching process epochs. Retries here mean actual committed reclaims, not scheduled retry events, retryable FAILED depth, or rolled-back attempts. Dirty buckets have no claim denominator; missing old counters or zero claim delta produce null.

## Acceptance

Unit tests cover bounded histograms, lifecycle deduplication, classified errors, retry counters, bigint deltas and reset protection; the API boundary test covers authorization. Isolated PostgreSQL CI exercises the catalog SQL and optional extension fallback. Real production baseline collection, load testing and tuning are deferred to explicit operator acceptance. No production measurements or performance improvement claims are provided here.
