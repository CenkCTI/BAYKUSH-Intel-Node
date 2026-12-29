import { performance } from "node:perf_hooks";

const jobQueues = [
  { id: "measurementProjection", table: "measurement_projection_jobs", kind: null, component: "MEASUREMENT", arrivalStage: "discoverProjectionJobs", completionStage: "projection" },
  { id: "coverageReconciliation", table: "coverage_reconciliation_jobs", kind: null, component: "MEASUREMENT", arrivalStage: "discoverCoverageJobs", completionStage: "reconcileCoverage" },
  { id: "activity", table: "node7_projection_jobs", kind: "ENTITY_ACTIVITY", component: "DISCOVERY_WORKER", arrivalStage: "activity", completionStage: "activity" },
  { id: "convergence", table: "node7_projection_jobs", kind: "CONVERGENCE", component: "DISCOVERY_WORKER", arrivalStage: "convergence", completionStage: "convergence" },
  { id: "discovery", table: "node7_projection_jobs", kind: "DISCOVERY", component: "DISCOVERY_WORKER", arrivalStage: "discovery", completionStage: "discovery" },
  { id: "geography", table: "node7_projection_jobs", kind: "GEOGRAPHY", component: "DISCOVERY_WORKER", arrivalStage: "geography", completionStage: "geography" },
] as const;
const dirtyQueues = [
  { id: "measurementDirty", table: "measurement_dirty_buckets", component: "MEASUREMENT", completionStage: "aggregation" },
  { id: "coverageDirty", table: "source_coverage_dirty_buckets", component: "MEASUREMENT", completionStage: "coverageAggregation" },
  { id: "routingDirty", table: "routing_measurement_dirty_minutes", component: "MEASUREMENT", completionStage: "routing" },
] as const;
export const DEFAULT_QUEUE_SAMPLE_CAP = 10_000;
export const MAX_QUEUE_SAMPLE_CAP = 20_000;
export const QUEUE_SAMPLE_BUDGET_MS = 12_000;
const WORKER_LIMIT = 100;
export type QueryRows = (sql: string, values: readonly unknown[]) => Promise<readonly Record<string, unknown>[]>;

const jobStates = ["QUEUED", "RUNNING", "FAILED"] as const;
type QueueState = typeof jobStates[number] | "DIRTY";
type QueueSample = {
  queue: string; state: QueueState; failedRetryable: boolean | null;
  accuracy: "EXACT" | "LOWER_BOUND" | "UNKNOWN";
  count: number | null; oldestAgeSeconds: number | null;
  observedAt: string | null; reason: string | null;
};

function integer(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}
function finiteNonnegative(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}
function date(value: unknown): string | null {
  if (!(value instanceof Date) && typeof value !== "string") return null;
  const parsed = value instanceof Date ? value : new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
}
function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function sampleCap(value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > MAX_QUEUE_SAMPLE_CAP) throw new Error("Invalid queue sample cap");
  return value;
}

function sampleSql(table: string, ageColumn: "created_at" | "dirty_since", predicate: string): string {
  // Identifiers and predicates come only from the fixed catalog below.
  // LIMIT bounds visible rows aggregated; server statement_timeout bounds work
  // when the planner must inspect additional or dead tuples.
  return `SELECT count(*)::int AS sampled_count,
    CASE WHEN count(*) = 0 THEN NULL ELSE
      GREATEST(0, EXTRACT(EPOCH FROM (statement_timestamp() - min(age_origin))))::double precision
    END AS oldest_age_seconds,
    statement_timestamp() AS observed_at
    FROM (SELECT ${ageColumn} AS age_origin FROM ${table} ${predicate} LIMIT $1) AS bounded`;
}

export async function collectQueueSamples(query: QueryRows, cap = DEFAULT_QUEUE_SAMPLE_CAP, clock = () => performance.now()): Promise<QueueSample[]> {
  sampleCap(cap);
  const started = clock();
  const result: QueueSample[] = [];
  async function collect(queue: string, state: QueueState, retryable: boolean | null, sql: string, values: readonly unknown[]) {
    const base = { queue, state, failedRetryable: retryable };
    const unknown = (reason: string): QueueSample => ({ ...base, accuracy: "UNKNOWN", count: null, oldestAgeSeconds: null, observedAt: null, reason });
    if (clock() - started >= QUEUE_SAMPLE_BUDGET_MS) { result.push(unknown("BUDGET_EXHAUSTED")); return; }
    try {
      const row = (await query(sql, values))[0];
      const count = integer(row?.sampled_count);
      const age = finiteNonnegative(row?.oldest_age_seconds);
      const observedAt = date(row?.observed_at);
      if (count === null || count > cap + 1 || !observedAt || (count > 0 && age === null) || (count === 0 && row?.oldest_age_seconds !== null)) {
        result.push(unknown("INVALID_RESULT")); return;
      }
      result.push({ ...base, accuracy: count > cap ? "LOWER_BOUND" : "EXACT", count, oldestAgeSeconds: age, observedAt, reason: null });
    } catch { result.push(unknown("QUERY_FAILED")); }
  }
  for (const queue of jobQueues) {
    for (const state of jobStates) {
      const predicate = queue.kind === null ? "WHERE state = $2" : "WHERE state = $2 AND projection_kind = $3";
      const values = queue.kind === null ? [cap + 1, state] : [cap + 1, state, queue.kind];
      await collect(queue.id, state, state === "FAILED" ? queue.kind !== null : null, sampleSql(queue.table, "created_at", predicate), values);
    }
  }
  for (const queue of dirtyQueues) {
    await collect(queue.id, "DIRTY", null, sampleSql(queue.table, "dirty_since", ""), [cap + 1]);
  }
  return result;
}

type QueueCounters = { enqueued: number | null; completed: number | null; claimed: number | null; retryClaims: number | null };
type WorkerSample = {
  component: "MEASUREMENT" | "DISCOVERY_WORKER"; processEpoch: string;
  heartbeatAt: string; elapsedMs: number; queues: Record<string, QueueCounters>;
};

export function parseWorkerSample(row: Record<string, unknown>): WorkerSample | null {
  const component = row.component;
  if (component !== "MEASUREMENT" && component !== "DISCOVERY_WORKER") return null;
  const telemetry = object(row.telemetry);
  const epoch = telemetry.processEpoch;
  const elapsedMs = finiteNonnegative(telemetry.elapsedSinceStartMs);
  const heartbeatAt = date(row.heartbeat_at);
  if (telemetry.schemaVersion !== "NODE8P_WORKER_TELEMETRY_V1" || telemetry.component !== component
    || typeof epoch !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(epoch)
    || elapsedMs === null || !heartbeatAt) return null;
  const stages = object(telemetry.stages);
  const queues: Record<string, QueueCounters> = {};
  for (const queue of jobQueues) {
    if (queue.component !== component) continue;
    queues[queue.id] = {
      enqueued: integer(object(stages[queue.arrivalStage]).committedEnqueued),
      completed: integer(object(stages[queue.completionStage]).committedSucceeded),
      claimed: integer(object(stages[queue.completionStage]).committedClaims),
      retryClaims: integer(object(stages[queue.completionStage]).committedRetryClaims),
    };
  }
  for (const queue of dirtyQueues) {
    if (queue.component !== component) continue;
    queues[queue.id] = { enqueued: null, completed: integer(object(stages[queue.completionStage]).committedRemoved), claimed: null, retryClaims: null };
  }
  return { component, processEpoch: epoch, heartbeatAt, elapsedMs, queues };
}

export async function collectWorkerSamples(query: QueryRows) {
  try {
    const rows = await query(`SELECT component, heartbeat_at, metadata->'performance' AS telemetry
      FROM runtime_heartbeats WHERE component IN ('MEASUREMENT','DISCOVERY_WORKER')
        AND heartbeat_at >= statement_timestamp() - interval '60 seconds'
      LIMIT $1`, [WORKER_LIMIT + 1]);
    const workers = rows.slice(0, WORKER_LIMIT).map(parseWorkerSample).filter((row): row is WorkerSample => row !== null);
    return { status: rows.length > WORKER_LIMIT ? "TRUNCATED" : workers.length !== rows.length || !workers.some((worker) => worker.component === "MEASUREMENT") || !workers.some((worker) => worker.component === "DISCOVERY_WORKER") ? "UNKNOWN_OR_PARTIAL" : "OBSERVED", workers };
  } catch { return { status: "UNKNOWN", workers: [] as WorkerSample[] }; }
}

function rate(current: number | null, previous: unknown, seconds: number | null): number | null {
  const old = integer(previous);
  return seconds !== null && current !== null && old !== null && current >= old ? (current - old) / seconds : null;
}

function retryShare(counters: QueueCounters, prior: Record<string, unknown>, seconds: number | null): number | null {
  const claimed = rate(counters.claimed, prior.claimed, seconds);
  const retry = rate(counters.retryClaims, prior.retryClaims, seconds);
  return claimed !== null && claimed > 0 && retry !== null && retry <= claimed ? retry / claimed : null;
}

export function workerRates(workers: readonly WorkerSample[], previous: unknown) {
  const prior = object(previous);
  const candidates = prior.schemaVersion === "NODE8P_QUEUE_SNAPSHOT_V1" && Array.isArray(prior.workers) ? prior.workers.slice(0, WORKER_LIMIT).map(object) : [];
  return workers.flatMap((worker) => {
    const matches = candidates.filter((row) => row.component === worker.component && row.processEpoch === worker.processEpoch);
    const old = matches.length === 1 ? matches[0] : undefined;
    const oldElapsed = finiteNonnegative(old?.elapsedMs);
    const oldHeartbeat = date(old?.heartbeatAt);
    const seconds = oldElapsed !== null && worker.elapsedMs > oldElapsed && oldHeartbeat !== null && worker.heartbeatAt > oldHeartbeat
      ? (worker.elapsedMs - oldElapsed) / 1000 : null;
    const oldQueues = object(old?.queues);
    return Object.entries(worker.queues).map(([queue, counters]) => ({
      component: worker.component, processEpoch: worker.processEpoch, queue,
      intervalSeconds: seconds,
      enqueuedPerSecond: rate(counters.enqueued, object(oldQueues[queue]).enqueued, seconds),
      completedPerSecond: rate(counters.completed, object(oldQueues[queue]).completed, seconds),
      claimsPerSecond: rate(counters.claimed, object(oldQueues[queue]).claimed, seconds),
      retryClaimsPerSecond: rate(counters.retryClaims, object(oldQueues[queue]).retryClaims, seconds),
      retryShare: retryShare(counters, object(oldQueues[queue]), seconds),
    }));
  });
}

export function queueDepthChanges(samples: readonly QueueSample[], previous: unknown) {
  const prior = object(previous);
  const oldSamples = prior.schemaVersion === "NODE8P_QUEUE_SNAPSHOT_V1" && Array.isArray(prior.samples) ? prior.samples.slice(0, 100).map(object) : [];
  return samples.map((current) => {
    const matches = oldSamples.filter((row) => row.queue === current.queue && row.state === current.state);
    const old = matches.length === 1 ? matches[0] : undefined;
    const oldCount = integer(old?.count);
    const oldAt = date(old?.observedAt);
    const seconds = current.observedAt && oldAt ? (Date.parse(current.observedAt) - Date.parse(oldAt)) / 1000 : 0;
    const delta = current.accuracy === "EXACT" && old?.accuracy === "EXACT" && oldCount !== null && current.count !== null && seconds > 0
      ? current.count - oldCount : null;
    return { queue: current.queue, state: current.state, delta, intervalSeconds: delta === null ? null : seconds, netChangePerSecond: delta === null ? null : delta / seconds };
  });
}
