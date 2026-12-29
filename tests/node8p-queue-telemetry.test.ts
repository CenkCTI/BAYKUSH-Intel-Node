import assert from "node:assert/strict";
import { test } from "vitest";
import { collectQueueSamples, collectWorkerSamples, parseWorkerSample, queueDepthChanges, workerRates, sampleCap } from "../src/runtime/queue-telemetry.js";
import { observeCommittedQueueTransition, observeCommittedClaim, WorkerTelemetry } from "../src/runtime/worker-telemetry.js";

const observedAt = new Date("2026-12-29T12:00:00Z");
const epoch = "11111111-2222-4333-8444-555555555555";
function result(count: number, age: number | null) {
  return [{ sampled_count: count, oldest_age_seconds: age, observed_at: observedAt }];
}

test("bounded samples distinguish exact zero, lower bounds and errors; all 21 states covered", async () => {
  const calls: { sql: string; args: readonly unknown[] }[] = [];
  const samples = await collectQueueSamples(async (sql, args) => {
    calls.push({ sql, args });
    if (calls.length === 1) return result(4, 90);
    if (calls.length === 2) throw new Error("private connection detail");
    return result(0, null);
  }, 3, () => 0);
  assert.equal(samples.length, 21);
  assert.equal(samples[0]?.accuracy, "LOWER_BOUND");
  assert.equal(samples[0]?.count, 4);
  assert.equal(samples[0]?.oldestAgeSeconds, 90);
  assert.equal(samples[1]?.accuracy, "UNKNOWN");
  assert.equal(samples[1]?.count, null);
  assert.equal(samples[2]?.accuracy, "EXACT");
  assert.equal(samples[2]?.count, 0);
  assert.equal(samples[2]?.oldestAgeSeconds, null);
  assert.ok(calls.every(({ sql, args }) => sql.includes("LIMIT $1") && args[0] === 4 && !/ORDER BY|FOR UPDATE/i.test(sql)));
  assert.equal(samples.find((item) => item.queue === "activity" && item.state === "FAILED")?.failedRetryable, true);
  assert.equal(samples.find((item) => item.queue === "measurementProjection" && item.state === "FAILED")?.failedRetryable, false);
  assert.ok(!JSON.stringify(samples).includes("private connection detail"));
});

test("global budget stops issuing more queries and invalid response remains unknown", async () => {
  let now = 0;
  let calls = 0;
  const samples = await collectQueueSamples(async () => { calls++; now = 13_000; return result(9, null); }, 3, () => now);
  assert.equal(calls, 1);
  assert.equal(samples[0]?.reason, "INVALID_RESULT");
  assert.ok(samples.slice(1).every((item) => item.reason === "BUDGET_EXHAUSTED"));
  assert.throws(() => sampleCap(20_001));
  assert.throws(() => sampleCap(0));
});

test("committed counters retain earlier committed work even if later batch errors", async () => {
  const telemetry = new WorkerTelemetry("DISCOVERY_WORKER");
  observeCommittedQueueTransition("committedSucceeded", 50);
  await assert.rejects(telemetry.measure("activity", async () => {
    observeCommittedQueueTransition("committedEnqueued", 2);
    observeCommittedQueueTransition("committedSucceeded", 1);
    observeCommittedClaim(1);
    observeCommittedClaim(2);
    observeCommittedQueueTransition("committedSucceeded", -10);
    throw new Error("later job failed");
  }));
  const stage = telemetry.snapshot().stages.activity!;
  assert.equal(stage.committedEnqueued, 2);
  assert.equal(stage.committedSucceeded, 1);
  assert.equal(stage.committedClaims, 2);
  assert.equal(stage.committedRetryClaims, 1);
  assert.equal(stage.processedUnits, 0);
  assert.equal(stage.threw, 1);
});

function worker(elapsed: number, enqueued: number, completed: number, processEpoch = epoch) {
  return parseWorkerSample({
    component: "MEASUREMENT", heartbeat_at: new Date(observedAt.getTime() + elapsed),
    telemetry: {
      schemaVersion: "NODE8P_WORKER_TELEMETRY_V1", component: "MEASUREMENT", processEpoch,
      elapsedSinceStartMs: elapsed,
      stages: { discoverProjectionJobs: { committedEnqueued: enqueued }, projection: { committedSucceeded: completed, committedClaims: enqueued, committedRetryClaims: completed }, aggregation: { committedRemoved: 5 } },
      rawSecret: "private",
    },
  })!;
}
test("rates use matching process epoch and monotonic interval; resets and missing data remain unknown", () => {
  const previous = { schemaVersion: "NODE8P_QUEUE_SNAPSHOT_V1", workers: [worker(1000, 10, 4)] };
  const current = worker(3000, 20, 12);
  const rates = workerRates([current], previous);
  const projection = rates.find((item) => item.queue === "measurementProjection")!;
  assert.equal(projection.intervalSeconds, 2);
  assert.equal(projection.enqueuedPerSecond, 5);
  assert.equal(projection.completedPerSecond, 4);
  assert.equal(projection.claimsPerSecond, 5);
  assert.equal(projection.retryClaimsPerSecond, 4);
  assert.equal(projection.retryShare, 0.8);
  assert.equal(rates.find((item) => item.queue === "measurementDirty")?.enqueuedPerSecond, null);
  assert.equal(workerRates([worker(3000, 20, 12, "11111111-2222-4333-8444-555555555556")], previous)[0]?.completedPerSecond, null);
  assert.equal(workerRates([worker(3000, 2, 1)], previous)[0]?.completedPerSecond, null);
  assert.equal(workerRates([worker(1000, 10, 4)], previous)[0]?.completedPerSecond, null);
  assert.ok(!JSON.stringify(current).includes("private"));
});

test("older heartbeat fields and partial workers do not imply zero work", async () => {
  const row = { component: "MEASUREMENT", heartbeat_at: observedAt, telemetry: {
    schemaVersion: "NODE8P_WORKER_TELEMETRY_V1", component: "MEASUREMENT", processEpoch: epoch, elapsedSinceStartMs: 1000, stages: {},
  }};
  const sample = parseWorkerSample(row)!;
  assert.equal(sample.queues.measurementProjection?.completed, null);
  assert.equal(sample.queues.measurementProjection?.retryClaims, null);
  const result = await collectWorkerSamples(async (sql) => {
    assert.ok(sql.includes("interval '60 seconds'"));
    return [row];
  });
  assert.equal(result.status, "UNKNOWN_OR_PARTIAL");
  assert.equal((await collectWorkerSamples(async () => { throw new Error("private"); })).status, "UNKNOWN");
});

test("net depth changes are computed only between exact samples", async () => {
  const earlier = await collectQueueSamples(async () => result(2, 50), 3, () => 0);
  const later = await collectQueueSamples(async () => [{ sampled_count: 1, oldest_age_seconds: 30, observed_at: new Date(observedAt.getTime() + 2000) }], 3, () => 0);
  const previous = { schemaVersion: "NODE8P_QUEUE_SNAPSHOT_V1", samples: earlier };
  assert.equal(queueDepthChanges(later, previous)[0]?.netChangePerSecond, -0.5);
  const capped = await collectQueueSamples(async () => result(4, 50), 3, () => 0);
  assert.equal(queueDepthChanges(later, { ...previous, samples: capped })[0]?.delta, null);
});
