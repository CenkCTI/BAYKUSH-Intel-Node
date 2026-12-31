import assert from "node:assert/strict";
import { test } from "vitest";
import { WorkerTelemetry, WORKER_STAGES, classifyWorkerError, observeHandledWorkerError } from "../src/runtime/worker-telemetry.js";

test("registers exactly the fourteen measurement and four discovery stages", () => {
  assert.deepEqual([...WORKER_STAGES.MEASUREMENT], [
    "canonicalOutbox", "rawOutbox", "coverageOutbox", "noveltyOutbox", "noveltyReconciliation",
    "discoverCoverageJobs", "discoverProjectionJobs", "discoverCoverageBuckets",
    "reconcileCoverage", "projection", "novelty", "routing", "coverageAggregation", "aggregation",
  ]);
  assert.equal(WORKER_STAGES.DISCOVERY_WORKER.length, 4);
  for (const component of ["MEASUREMENT", "DISCOVERY_WORKER"] as const) {
    const snapshot = new WorkerTelemetry(component).snapshot();
    assert.deepEqual(Object.keys(snapshot.stages), [...WORKER_STAGES[component]]);
    for (const counters of Object.values(snapshot.stages)) {
      assert.equal(counters.started, 0);
      assert.equal(counters.elapsedMsLast, null);
      assert.equal(counters.inFlight, 0);
    }
  }
});

test("records elapsed batch time and numeric return counts without changing results", async () => {
  let now = 0;
  const telemetry = new WorkerTelemetry("MEASUREMENT", () => now);
  assert.equal(await telemetry.measure("projection", async () => { now += 60; return 3; }), 3);
  assert.equal(await telemetry.measure("projection", async () => { now += 5; return 0; }), 0);
  const counters = telemetry.snapshot().stages.projection!;
  assert.equal(counters.started, 2);
  assert.equal(counters.returned, 2);
  assert.equal(counters.returnedUnits, 3);
  assert.equal(counters.elapsedMsTotal, 65);
  assert.equal(counters.elapsedMsMax, 60);
  assert.equal(counters.elapsedMsLast, 5);
});

test("keeps discovery queue and processed counts separate and returns original object", async () => {
  const telemetry = new WorkerTelemetry("DISCOVERY_WORKER");
  const result = { queued: 500, processed: 100 };
  assert.equal(await telemetry.measure("activity", async () => result), result);
  const counters = telemetry.snapshot().stages.activity!;
  assert.equal(counters.queuedUnits, 500);
  assert.equal(counters.processedUnits, 100);
  assert.equal(counters.returnedUnits, 0);
});

test("counts handled and escaping errors separately without exposing error text", async () => {
  let now = 10;
  const telemetry = new WorkerTelemetry("MEASUREMENT", () => now);
  const timeout = Object.assign(new Error("canceling statement due to statement timeout; private detail"), { code: "57014" });
  const fatal = Object.assign(new Error("canceling statement due to user request; private detail"), { code: "57014" });
  await telemetry.measure("projection", async () => {
    observeHandledWorkerError(timeout);
    now += 10;
    return 1;
  });
  await assert.rejects(telemetry.measure("projection", async () => {
    now += 20;
    throw fatal;
  }), (error: unknown) => error === fatal);
  const snapshot = telemetry.snapshot();
  const counters = snapshot.stages.projection!;
  assert.equal(counters.returned, 1);
  assert.equal(counters.threw, 1);
  assert.equal(counters.handledErrors.statementTimeout, 1);
  assert.equal(counters.escapedErrors.queryCanceled, 1);
  assert.equal(counters.escapedErrors.statementTimeout, 0);
  assert.equal(counters.elapsedMsTotal, 30);
  assert.equal(counters.inFlight, 0);
  assert.ok(!JSON.stringify(snapshot).includes("private detail"));
});

test("shows in-flight work and separates observation contexts", async () => {
  const telemetry = new WorkerTelemetry("DISCOVERY_WORKER");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const first = telemetry.measure("activity", async () => {
    await gate;
    observeHandledWorkerError(new Error("private activity detail"));
    return { queued: 0, processed: 0 };
  });
  assert.equal(telemetry.snapshot().stages.activity!.inFlight, 1);
  await telemetry.measure("geography", async () => {
    observeHandledWorkerError({ code: "55P03", message: "canceling statement due to lock timeout" });
    return { queued: 0, processed: 0 };
  });
  observeHandledWorkerError(new Error("outside any measure"));
  release();
  await first;
  const { stages } = telemetry.snapshot();
  assert.equal(stages.activity!.handledErrors.other, 1);
  assert.equal(stages.geography!.handledErrors.lockTimeout, 1);
  assert.equal(stages.geography!.handledErrors.other, 0);
  assert.equal(stages.activity!.inFlight, 0);
});

test("snapshots are independent and epochs distinguish worker restarts", async () => {
  const telemetry = new WorkerTelemetry("MEASUREMENT");
  const before = telemetry.snapshot();
  await telemetry.measure("projection", async () => {
    observeHandledWorkerError(new Error("handled"));
    return 1;
  });
  const after = telemetry.snapshot();
  assert.equal(before.stages.projection!.handledErrors.other, 0);
  assert.equal(after.stages.projection!.handledErrors.other, 1);
  assert.equal(before.processEpoch, after.processEpoch);
  assert.notEqual(after.processEpoch, new WorkerTelemetry("MEASUREMENT").snapshot().processEpoch);
});

test("does not falsely classify SQL cancellation or lock contention as a timeout", () => {
  assert.equal(classifyWorkerError({ code: "57014" }), "queryCanceled");
  assert.equal(classifyWorkerError({ code: "57014", message: "canceling statement due to user request" }), "queryCanceled");
  assert.equal(classifyWorkerError({ code: "55P03", message: "could not obtain lock" }), "other");
  assert.equal(classifyWorkerError(new Error("statement timeout")), "other");
  assert.equal(classifyWorkerError(null), "other");
});
