import { LATENCY_BUCKETS_MS } from "./performance-metrics.js";
import { API_PERFORMANCE_ROUTES } from "../api/performance.js";
import { WORKER_STAGES } from "./worker-telemetry.js";

const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const finite = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
const integer = (value: unknown): number | null => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
const epoch = (value: unknown): boolean => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value);
export const PERF_SCHEMAS = ["NODE8P_API_PERFORMANCE_V1", "NODE8P_DB_POOL_V1", "NODE8P_WORKER_TELEMETRY_V1"] as const;

export function comparableSeconds(current: unknown, previous: unknown): number | null {
  const a = object(current), b = object(previous);
  const elapsed = finite(a.elapsedSinceStartMs), old = finite(b.elapsedSinceStartMs);
  if (!PERF_SCHEMAS.some((schema) => schema === a.schemaVersion) || a.schemaVersion !== b.schemaVersion
      || !epoch(a.processEpoch) || a.processEpoch !== b.processEpoch
      || typeof a.startedAt !== "string" || a.startedAt !== b.startedAt
      || a.component !== b.component
      || elapsed === null || old === null || elapsed <= old) return null;
  return (elapsed - old) / 1000;
}

type Histogram = { buckets: number[]; count: number; totalMs: number };
function histogram(value: unknown): Histogram | null {
  const row = object(value), bounds = row.bucketUpperBoundsMs, counts = row.bucketCounts;
  if (!Array.isArray(bounds) || bounds.length !== LATENCY_BUCKETS_MS.length
      || !LATENCY_BUCKETS_MS.every((bound, i) => bounds[i] === bound)
      || !Array.isArray(counts) || counts.length !== LATENCY_BUCKETS_MS.length) return null;
  const buckets = counts.map(integer);
  const overflow = integer(row.overflowCount), count = integer(row.count), totalMs = finite(row.totalMs);
  if (buckets.some((n) => n === null) || overflow === null || count === null || totalMs === null) return null;
  const all = [...buckets as number[], overflow];
  if (all.reduce((a, b) => a + b, 0) !== count) return null;
  return { buckets: all, count, totalMs };
}

export function histogramInterval(current: unknown, previous: unknown, seconds: number | null) {
  const a = histogram(current), b = histogram(previous);
  if (seconds === null || !Number.isFinite(seconds) || seconds <= 0 || !a || !b || a.count < b.count || a.totalMs < b.totalMs) return null;
  const count = a.count - b.count, totalMs = a.totalMs - b.totalMs;
  const buckets = a.buckets.map((n, i) => n - (b.buckets[i] ?? 0));
  if (buckets.some((n) => n < 0) || buckets.reduce((x, y) => x + y, 0) !== count || (count === 0 && totalMs !== 0)) return null;
  const percentile = (p: number) => {
    if (count === 0) return null;
    let seen = 0;
    for (let i = 0; i < LATENCY_BUCKETS_MS.length; i++) {
      seen += buckets[i] ?? 0;
      if (seen >= Math.ceil(count * p)) return LATENCY_BUCKETS_MS[i] ?? null;
    }
    return null;
  };
  return {
    count, samplesPerSecond: count / seconds, meanMs: count === 0 ? null : totalMs / count,
    p50UpperBoundMs: percentile(0.5), p95UpperBoundMs: percentile(0.95), p99UpperBoundMs: percentile(0.99),
    overflowCount: buckets[LATENCY_BUCKETS_MS.length] ?? 0,
  };
}

function counterDelta(current: unknown, previous: unknown, interval: number) {
  const a = integer(current), b = integer(previous);
  return a !== null && b !== null && a >= b ? (a - b) / interval : null;
}

function routeMap(value: unknown): Map<string, Record<string, unknown>> {
  const rows = new Map<string, Record<string, unknown>>();
  if (!Array.isArray(value) || value.length > API_PERFORMANCE_ROUTES.length) return rows;
  for (const raw of value) {
    const row = object(raw);
    const route = row.route;
    if (typeof route !== "string" || !API_PERFORMANCE_ROUTES.some((label) => label === route) || rows.has(route)) return new Map();
    rows.set(route, row);
  }
  return rows;
}

function counterRates(current: unknown, prior: unknown, keys: readonly string[], interval: number) {
  const a = object(current), b = object(prior);
  return Object.fromEntries(keys.map((key) => [key, counterDelta(a[key], b[key], interval)]));
}

const httpStatuses = ["success2xx", "unauthorized401", "forbidden403", "rateLimited429", "other4xx", "server5xx", "other"] as const;
const errorClasses = ["statementTimeout", "queryCanceled", "lockTimeout", "other"] as const;
const workerCounts = ["started", "returned", "threw", "returnedUnits", "queuedUnits", "processedUnits", "committedEnqueued", "committedSucceeded", "committedRemoved", "committedClaims", "committedRetryClaims"] as const;

/** A fixed-cardinality, sanitized comparison; prior snapshots are not trusted. */
export function comparePerformanceSnapshot(current: unknown, previous: unknown) {
  const a = object(current), b = object(previous);
  const seconds = comparableSeconds(a, b);
  if (seconds === null) return { status: "UNKNOWN_OR_INCOMPARABLE", intervalSeconds: null };
  if (a.schemaVersion === "NODE8P_API_PERFORMANCE_V1") {
    const now = routeMap(a.routes), old = routeMap(b.routes);
    return {
      status: "COMPARABLE", kind: "API", intervalSeconds: seconds,
      routes: API_PERFORMANCE_ROUTES.map((route) => {
        const c = now.get(route) ?? {}, p = old.get(route) ?? {};
        return { route, rates: counterRates(c, p, ["started", "finished", "aborted"], seconds),
          statusRates: counterRates(c.statuses, p.statuses, httpStatuses, seconds),
          completed: histogramInterval(c.completed, p.completed, seconds),
          successful: histogramInterval(c.successful, p.successful, seconds) };
      }),
    };
  }
  if (a.schemaVersion === "NODE8P_DB_POOL_V1") {
    const gauges = object(a.pool);
    return {
      status: "COMPARABLE", kind: "POOL", intervalSeconds: seconds,
      gauges: Object.fromEntries(["configuredMax", "total", "idle", "waiting", "nonIdle"].map((key) => [key, integer(gauges[key])])),
      rates: counterRates(a, b, ["acquired", "released", "unmatchedReleases"], seconds),
      lease: histogramInterval(a.lease, b.lease, seconds),
      explicitTransactionAcquire: histogramInterval(a.explicitTransactionAcquire, b.explicitTransactionAcquire, seconds),
      explicitTransaction: histogramInterval(a.explicitTransaction, b.explicitTransaction, seconds),
      leaseErrorRates: counterRates(a.leaseErrors, b.leaseErrors, errorClasses, seconds),
      acquireErrorRates: counterRates(a.acquireErrors, b.acquireErrors, errorClasses, seconds),
      transactionErrorRates: counterRates(a.transactionErrors, b.transactionErrors, errorClasses, seconds),
    };
  }
  const component = a.component;
  if (component !== "MEASUREMENT" && component !== "DISCOVERY_WORKER") return { status: "UNKNOWN_OR_INCOMPARABLE", intervalSeconds: null };
  const now = object(a.stages), old = object(b.stages);
  return {
    status: "COMPARABLE", kind: "WORKER", component, intervalSeconds: seconds,
    stages: WORKER_STAGES[component].map((stage) => {
      const c = object(now[stage]), p = object(old[stage]);
      return { stage, rates: counterRates(c, p, workerCounts, seconds),
        handledErrorRates: counterRates(c.handledErrors, p.handledErrors, errorClasses, seconds),
        escapedErrorRates: counterRates(c.escapedErrors, p.escapedErrors, errorClasses, seconds),
        latency: histogramInterval(c.latency, p.latency, seconds) };
    }),
  };
}

// Accept a direct telemetry snapshot, an existing ops API envelope or a
// runtime heartbeat metadata object. Never copy arbitrary input into output.
export function comparePerformanceEvidence(current: unknown, previous: unknown) {
  const selection = (value: unknown) => {
    const row = object(value), data = object(row.data);
    if (PERF_SCHEMAS.some((schema) => schema === row.schemaVersion)) return { primary: row, pool: undefined };
    return { primary: data.api ?? row.performance, pool: data.databasePool ?? row.databasePerformance };
  };
  const now = selection(current), old = selection(previous);
  return {
    schemaVersion: "NODE8P_PERFORMANCE_INTERVAL_V1",
    primary: comparePerformanceSnapshot(now.primary, old.primary),
    pool: comparePerformanceSnapshot(now.pool, old.pool),
  };
}
