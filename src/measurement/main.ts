import { config } from "../config.js";
import { pool, withTransaction } from "../db/pool.js";
import { startHeartbeatLoop } from "../runtime/heartbeat.js";
import { WorkerTelemetry } from "../runtime/worker-telemetry.js";
import { aggregationTick } from "./aggregation/engine.js";
import { measurementConfig } from "./config.js";
import { coverageAggregationTick, discoverCoverageBuckets, discoverCoverageJobs, reconcileCoverageJobTick } from "./coverage/runtime.js";
import { drainCoverageOutbox, MAX_COVERAGE_OUTBOX_BATCH } from "./coverage/incremental.js";
import { syncNoveltyFacts, drainNoveltyOutboxTransaction, reconcileNoveltyCalculationTransaction } from "./entities/novelty.js";
import { drainCanonicalOutbox, MAX_CANONICAL_ENQUEUE_IDS } from "./projection/incremental-canonical.js";
import { drainRawOutbox, MAX_RAW_ENQUEUE_IDS } from "./projection/incremental-raw.js";
import { discoverProjectionJobs, projectionTick } from "./projection/runtime.js";
import { syncMeasurementRegistry } from "./registry.js";
import { routingMeasurementTick } from "./routing.js";

let stopping = false;
const telemetry = new WorkerTelemetry("MEASUREMENT");
const stopHeartbeat = startHeartbeatLoop("MEASUREMENT", () => ({
  subsystem: "historical-measurement",
  schemaVersion: "NODE6_RUNTIME_V1",
  performance: telemetry.snapshot(),
}));
const sleep = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function drainTicks(limit: number, tick: () => Promise<boolean>): Promise<number> {
  let processed = 0;
  for (let index = 0; index < limit && !stopping; index += 1) {
    if (!(await tick())) break;
    processed += 1;
  }
  return processed;
}

async function incrementalStage(stage: "canonicalOutbox" | "rawOutbox" | "coverageOutbox" | "noveltyOutbox" | "noveltyReconciliation", work: () => Promise<number>): Promise<number> {
  if (stopping) return 0;
  try {
    return await telemetry.measure(stage, work);
  } catch (error) {
    console.error("incremental measurement stage failed", stage, error);
    return 0;
  }
}

async function measurementLoop(): Promise<void> {
  await syncMeasurementRegistry();
  while (!stopping) {
    if (!measurementConfig.enabled) {
      await sleep(measurementConfig.tickMs);
      continue;
    }
    try {
      const drainedCanonical = await incrementalStage("canonicalOutbox", () => drainCanonicalOutbox(Math.min(measurementConfig.discoveryBatch, MAX_CANONICAL_ENQUEUE_IDS)));
      const drainedRaw = await incrementalStage("rawOutbox", () => drainRawOutbox(Math.min(measurementConfig.discoveryBatch, MAX_RAW_ENQUEUE_IDS)));
      const drainedCoverage = await incrementalStage("coverageOutbox", () => drainCoverageOutbox(Math.min(measurementConfig.discoveryBatch, MAX_COVERAGE_OUTBOX_BATCH)));
      const discoveredCoverageJobs = await telemetry.measure("discoverCoverageJobs", () => discoverCoverageJobs(measurementConfig.discoveryBatch));
      const discoveredProjectionJobs = await telemetry.measure("discoverProjectionJobs", () => discoverProjectionJobs(measurementConfig.discoveryBatch));
      const discoveredCoverageBuckets = await telemetry.measure("discoverCoverageBuckets", () => discoverCoverageBuckets(new Date(), measurementConfig.discoveryBatch));
      const reconciledRuns = await telemetry.measure("reconcileCoverage", () => drainTicks(measurementConfig.coverageBatch, () => reconcileCoverageJobTick(config.instanceId)));
      const projected = await telemetry.measure("projection", () => drainTicks(measurementConfig.projectionBatch, () => projectionTick(config.instanceId)));
      // Explicit opt-in; legacy discovery remains authoritative during acceptance.
      let incrementalNovelty = 0;
      if (process.env.NODE8P_NOVELTY_INCREMENTAL_ENABLED === "true") {
        const batch = Math.min(measurementConfig.noveltyBatch, 100);
        incrementalNovelty += await incrementalStage("noveltyOutbox", () => withTransaction(client => drainNoveltyOutboxTransaction(client, batch)));
        incrementalNovelty += await incrementalStage("noveltyReconciliation", () => withTransaction(client => reconcileNoveltyCalculationTransaction(client, batch)));
      }
      const novelty = await telemetry.measure("novelty", () => syncNoveltyFacts(measurementConfig.noveltyBatch));
      const routing = await telemetry.measure("routing", () => drainTicks(measurementConfig.aggregationBatch, () => routingMeasurementTick()));
      const coverageBuckets = await telemetry.measure("coverageAggregation", () => drainTicks(measurementConfig.coverageBatch, () => coverageAggregationTick(config.instanceId)));
      const aggregates = await telemetry.measure("aggregation", () => drainTicks(measurementConfig.aggregationBatch, () => aggregationTick(config.instanceId)));
      const didWork = drainedCanonical + drainedRaw + drainedCoverage + discoveredCoverageJobs + discoveredProjectionJobs + discoveredCoverageBuckets
        + reconciledRuns + projected + novelty + incrementalNovelty + routing + coverageBuckets + aggregates;
      if (didWork === 0) await sleep(measurementConfig.tickMs);
    } catch (error) {
      console.error("measurement tick failed", error);
      await sleep(measurementConfig.tickMs);
    }
  }
}

function requestShutdown(signal: string): void {
  if (stopping) return;
  console.log(`measurement received ${signal}; shutting down`);
  stopping = true;
  stopHeartbeat();
}
process.once("SIGINT", () => requestShutdown("SIGINT"));
process.once("SIGTERM", () => requestShutdown("SIGTERM"));
await measurementLoop();
await pool.end();
