# NODE-8P.2E — Integrated telemetry and acceptance

Baseline: NODE-8P.2D commit `695ae6cb881e959bee245a9beaae2c7b4285aefb`; full NODE validation run [381](https://github.com/CenkCTI/BAYKUSH-Intel-Node/actions/runs/52626045270) concluded success, including lint, typecheck, unit, bounded queue and PostgreSQL catalog acceptance.

## Operator workflow

Keep the existing read-only queue and database collectors. Collect a pair at least one representative workload interval apart. Snapshot timestamps and process epochs are independent; do not aggregate a restarted process into its previous epoch.

```sh
npx tsx src/cli/node8p-queues.ts > queue-before.json
npx tsx src/cli/node8p-db.ts > db-before.json
# After the measurement interval:
npx tsx src/cli/node8p-queues.ts --previous queue-before.json > queue-after.json
npx tsx src/cli/node8p-db.ts --previous db-before.json > db-after.json
```

Save two authenticated `GET /v1/ops/performance` response JSON envelopes, or two metadata JSON objects from the **same** worker heartbeat instance. Use the existing ops:read credential mechanism on an authorized operator host; never embed credentials in the evidence files. Heartbeat metadata includes `performance` and `databasePerformance`; do not export unrelated metadata if sensitive.

```sh
npx tsx src/cli/node8p-compare.ts api-before.json api-after.json > api-interval.json
npx tsx src/cli/node8p-compare.ts worker-before.json worker-after.json > worker-interval.json
```

The comparison is offline, accepts only regular JSON files at most 2 MiB, and returns fixed route/stage labels and typed metrics (no raw inputs). The API, pool and worker snapshots are compared separately; require identical schema, process epoch, startedAt and component plus positive monotonic elapsed time. Epoch comparability is not a data-completeness guarantee: legacy fields, malformed histograms, missing data and counter regressions yield null rather than zero. No baseline is extrapolated from an incomparable epoch.

All thirteen worker stages now have bounded histograms in addition to the prior cumulative/max/last durations. Stage histograms include returned and throwing invocations. API, pool and worker interval percentiles are reconstructed from **bucket count differences**, never subtracting percentile values. Percentiles are approximate upper bounds; empty/overflow percentiles are null. Interval means, rates, status classes and worker error/retry counters are separately scoped. Pool lease duration is not SQL execution time, and unfinished work is outside completion histograms.

## Acceptance matrix

| Gate | Fixture or check |
|---|---|
| Deterministic | 21 targeted tests with Node test-runner adapter locally; original Vitest suite still runs in CI. Bucket delta boundaries, reset/restart, untrusted labels, legacy omissions and cardinality. |
| Worker persistence | Isolated migrated PG16, effective projection login, same heartbeat writer as runtime. Two snapshots across a real transaction workload; verify heartbeat upsert, scoped collector and synthetic committed/retry counter wiring. |
| Real database error | SQLSTATE 57014 from server-enforced 20ms statement timeout; rollback and subsequent pool query; separate stage and transaction error observations. |
| API integration | Effective read-only API login, loopback HTTP server, actual sources query, 401/403/405/429 boundaries, histogram deltas, no DB checkout or heartbeat write from snapshot endpoint. |
| Actual Discovery operations | Extend existing NODE-7 acceptance drain to verify committed enqueue/success/claim counters and histogram observations against actual activity, convergence and discovery batch results. No new business fixtures or behavior changes. |
| Queue/DB | Actual existing bounded 21-query catalog collector and PostgreSQL database/activity collector; optional statement statistics may be unavailable. |
| Bounded overhead | Unit stress: 2000 worker and 2000 API observations with fixed labels/buckets. Payload budgets <32 KiB worker metadata and <64 KiB API snapshot. |

The dedicated integration acceptance has an explicit CI confirmation guard and loopback-only database target. It runs after the existing NODE-8C effective-login test provisions isolated logins. Its worker-side counter observations around SELECT transactions are intentionally synthetic; the NODE-7 fixture tests actual Discovery queue transitions. Neither is a restored production-scale measurement. The script cleans up only its own uniquely named fixture heartbeat rows.

### Optional instrumentation microbenchmark

```sh
npx tsx scripts/node8p-instrumentation-overhead.ts
```

Warm up, then alternate baseline/instrumented order over three rounds of 10,000 synthetic cycles. Each instrumented cycle contains a worker stage, API event lifecycle and pool lease. Report raw rounds, CPU and wall-clock differences and serialized bytes. No CI wall-time threshold (host scheduling and JIT effects vary). Local Node v24.24.0 Linux x64 adapter run: mean additional wall time 9.86 microseconds/cycle, mean CPU time 23.02 microseconds/cycle; serialized worker 6,779 B, API 20,857 B, pool 1,389 B. These are one non-representative in-process measurement, not production throughput bounds, SQL timings or an SLA.

## Status / next gate

No migration, production credentials, tuning, deployment, merge or live database access. Full 8P.2E CI and isolated PostgreSQL integration are pending until the workflow result is recorded. Production performance/overhead evidence, actual Measurement queue processing at production scale, effective topology and restored-data benchmark remain open. Next phase 8P.3 starts with SQL candidate discovery, parity and isolated benchmark; no index or runtime tuning until evidence supports it.
