import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { LatencyHistogram } from "./performance-metrics.js";

export const WORKER_STAGES = {
  MEASUREMENT: [
    "canonicalOutbox", "rawOutbox", "coverageOutbox", "noveltyOutbox", "noveltyReconciliation",
    "discoverCoverageJobs", "discoverProjectionJobs", "discoverCoverageBuckets",
    "reconcileCoverage", "projection", "novelty", "routing",
    "coverageAggregation", "aggregation",
  ],
  DISCOVERY_WORKER: ["activity", "convergence", "discovery", "geography"],
} as const;

type Component = keyof typeof WORKER_STAGES;
type Stage = (typeof WORKER_STAGES)[Component][number];
type WorkResult = number | { queued: number; processed: number };
type FailureClass = "statementTimeout" | "queryCanceled" | "lockTimeout" | "other";
type ErrorCounts = Record<FailureClass, number>;

function errorCounts(): ErrorCounts {
  return { statementTimeout: 0, queryCanceled: 0, lockTimeout: 0, other: 0 };
}

// SQLSTATE 57014 alone means query cancellation, not necessarily a timeout.
// Use only the recognized reason for classification, never retain the error text.
export function classifyWorkerError(error: unknown): FailureClass {
  try {
    if (typeof error !== "object" || error === null) return "other";
    const { code, message } = error as { code?: unknown; message?: unknown };
    if (code === "57014") {
      return typeof message === "string" && /\bstatement timeout\b/i.test(message)
        ? "statementTimeout" : "queryCanceled";
    }
    if (code === "55P03" && typeof message === "string" && /\block timeout\b/i.test(message)) return "lockTimeout";
  } catch {
    // An unusual error object must not interfere with worker error propagation.
  }
  return "other";
}

interface StageCounters {
  started: number;
  returned: number;
  threw: number;
  returnedUnits: number;
  queuedUnits: number;
  processedUnits: number;
  committedEnqueued: number;
  committedSucceeded: number;
  committedRemoved: number;
  committedClaims: number;
  committedRetryClaims: number;
  elapsedMsTotal: number;
  elapsedMsMax: number | null;
  elapsedMsLast: number | null;
  latency: LatencyHistogram;
  handledErrors: ErrorCounts;
  escapedErrors: ErrorCounts;
}

function stageCounters(): StageCounters {
  return {
    started: 0, returned: 0, threw: 0,
    returnedUnits: 0, queuedUnits: 0, processedUnits: 0,
    committedEnqueued: 0, committedSucceeded: 0, committedRemoved: 0,
    committedClaims: 0, committedRetryClaims: 0,
    elapsedMsTotal: 0, elapsedMsMax: null, elapsedMsLast: null,
    latency: new LatencyHistogram(),
    handledErrors: errorCounts(), escapedErrors: errorCounts(),
  };
}

const activeObservation = new AsyncLocalStorage<{ counters: StageCounters; active: boolean }>();

// Called only at existing failure handling boundaries. Outside an observed
// worker stage this is a no-op (including direct CLI or test calls).
export function observeHandledWorkerError(error: unknown): void {
  const observation = activeObservation.getStore();
  if (observation?.active) observation.counters.handledErrors[classifyWorkerError(error)] += 1;
}

// Call after a successful autocommit statement or after withTransaction resolves.
// These are observed committed transitions, not durable global totals.
export function observeCommittedQueueTransition(kind: "committedEnqueued" | "committedSucceeded" | "committedRemoved", count: number): void {
  const observation = activeObservation.getStore();
  if (observation?.active) observation.counters[kind] += units(count);
}

// Observe only after the claim transaction resolves. A retry/reclaim is a
// committed claim with attempt_count > 1, not necessarily a scheduled retry.
export function observeCommittedClaim(attemptCount: number): void {
  if (!Number.isSafeInteger(attemptCount) || attemptCount < 1) return;
  const observation = activeObservation.getStore();
  if (!observation?.active) return;
  observation.counters.committedClaims++;
  if (attemptCount > 1) observation.counters.committedRetryClaims++;
}

function units(value: number): number {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

export class WorkerTelemetry {
  private readonly counters = new Map<Stage, StageCounters>();
  private readonly processEpoch = randomUUID();
  private readonly startedAt = new Date().toISOString();
  private readonly startMs: number;

  constructor(private readonly component: Component, private readonly clock: () => number = () => performance.now()) {
    this.startMs = clock();
    for (const stage of WORKER_STAGES[component]) this.counters.set(stage, stageCounters());
  }

  async measure<T extends WorkResult>(stage: Stage, work: () => Promise<T>): Promise<T> {
    const counters = this.counters.get(stage);
    if (!counters) throw new Error("Unregistered worker telemetry stage");
    const started = this.clock();
    counters.started += 1;
    const observation = { counters, active: true };
    try {
      const result = await activeObservation.run(observation, work);
      counters.returned += 1;
      if (typeof result === "number") counters.returnedUnits += units(result);
      else {
        counters.queuedUnits += units(result.queued);
        counters.processedUnits += units(result.processed);
      }
      return result;
    } catch (error) {
      counters.threw += 1;
      counters.escapedErrors[classifyWorkerError(error)] += 1;
      throw error;
    } finally {
      observation.active = false;
      const elapsed = Math.max(0, this.clock() - started);
      counters.latency.observe(elapsed);
      counters.elapsedMsTotal += elapsed;
      counters.elapsedMsMax = Math.max(counters.elapsedMsMax ?? 0, elapsed);
      counters.elapsedMsLast = elapsed;
    }
  }

  snapshot() {
    return {
      schemaVersion: "NODE8P_WORKER_TELEMETRY_V1",
      component: this.component,
      processEpoch: this.processEpoch,
      startedAt: this.startedAt,
      elapsedSinceStartMs: Math.max(0, this.clock() - this.startMs),
      stages: Object.fromEntries([...this.counters].map(([stage, counters]) => [
        stage,
        {
          ...counters,
          latency: counters.latency.snapshot(),
          inFlight: counters.started - counters.returned - counters.threw,
          handledErrors: { ...counters.handledErrors },
          escapedErrors: { ...counters.escapedErrors },
        },
      ])),
    };
  }
}
