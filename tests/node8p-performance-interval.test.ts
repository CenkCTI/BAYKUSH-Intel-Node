import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import { test } from "vitest";
import { ApiPerformanceTelemetry } from "../src/api/performance.js";
import { DatabasePoolTelemetry } from "../src/db/pool-telemetry.js";
import { LatencyHistogram } from "../src/runtime/performance-metrics.js";
import { comparePerformanceEvidence, comparableSeconds, histogramInterval } from "../src/runtime/performance-interval.js";
import { WorkerTelemetry } from "../src/runtime/worker-telemetry.js";

test("interval percentiles come from bucket deltas rather than subtracting cumulative percentiles", () => {
  const h = new LatencyHistogram();
  for (let i = 0; i < 100; i++) h.observe(1);
  const old = h.snapshot();
  h.observe(60); h.observe(100000);
  const now = h.snapshot();
  const interval = histogramInterval(now, old, 2);
  assert.equal(interval?.count, 2);
  assert.equal(interval?.samplesPerSecond, 1);
  assert.equal(interval?.p50UpperBoundMs, 100);
  assert.equal(interval?.p95UpperBoundMs, null);
  assert.equal(interval?.overflowCount, 1);
  assert.equal(histogramInterval(now, now, 1)?.meanMs, null);
  assert.equal(histogramInterval(old, now, 1), null);
  assert.equal(histogramInterval({ ...now, bucketCounts: [102] }, old, 1), null);
  assert.equal(histogramInterval({ ...now, totalMs: -1 }, old, 1), null);
});

test("worker interval uses matching process epochs and legacy snapshots remain unknown where histogram absent", async () => {
  let clock = 0;
  const telemetry = new WorkerTelemetry("MEASUREMENT", () => clock);
  const before = telemetry.snapshot();
  await telemetry.measure("projection", async () => { clock += 50; return 3; });
  const current = telemetry.snapshot();
  assert.equal(comparableSeconds(current, before), 0.05);
  const interval = histogramInterval(current.stages.projection?.latency, before.stages.projection?.latency, 0.05);
  assert.equal(interval?.p95UpperBoundMs, 50);
  assert.equal(interval?.count, 1);
  assert.equal(histogramInterval(current.stages.projection?.latency, undefined, 0.05), null);
  assert.equal(comparableSeconds(new WorkerTelemetry("MEASUREMENT", () => 100).snapshot(), current), null);
  assert.equal(comparableSeconds(current, { ...before, component: "DISCOVERY_WORKER" }), null);
  assert.equal(comparableSeconds(current, { ...before, startedAt: "different" }), null);
});

test("comparison strips untrusted labels and handles legacy missing counts", () => {
  let clock = 0;
  const api = new ApiPerformanceTelemetry(() => clock);
  const pool = new DatabasePoolTelemetry(() => clock);
  const gauges = { configuredMax: 2, total: 0, idle: 0, waiting: 0 };
  const old = { data: { api: api.snapshot(), databasePool: pool.snapshot(gauges) } };
  clock += 100;
  const current = { data: { api: api.snapshot(), databasePool: pool.snapshot(gauges) }, rawSecret: "private-marker" };
  const result = comparePerformanceEvidence(current, old);
  assert.equal(result.primary.status, "COMPARABLE");
  assert.equal(result.pool.status, "COMPARABLE");
  assert.ok(!JSON.stringify(result).includes("private-marker"));
  const malicious = { ...current, data: { ...current.data, api: { ...current.data.api, routes: [{ route: "private-marker", finished: 5 }] } } };
  const filtered = JSON.stringify(comparePerformanceEvidence(malicious, old));
  assert.ok(!filtered.includes("private-marker"));
  assert.equal(comparePerformanceEvidence(current, {}).primary.status, "UNKNOWN_OR_INCOMPARABLE");
});

test("worker and API sample cardinality and serialized size remain bounded under 4000 observations", async () => {
  const worker = new WorkerTelemetry("MEASUREMENT");
  const api = new ApiPerformanceTelemetry();
  const originalRoutes = api.snapshot().routes.length;
  for (let i = 0; i < 2000; i++) {
    await worker.measure("projection", async () => 1);
    const response = Object.assign(new EventEmitter(), { statusCode: 200, writableFinished: true });
    api.observe("/v1/techint/entities/private-" + i, response as unknown as ServerResponse);
    response.emit("finish");
    response.emit("close");
  }
  const stage = worker.snapshot().stages.projection;
  assert.equal(stage?.latency.count, 2000);
  assert.equal(stage?.latency.bucketCounts.length, 14);
  assert.equal(api.snapshot().routes.length, originalRoutes);
  assert.ok(Buffer.byteLength(JSON.stringify(worker.snapshot())) < 32 * 1024);
  assert.ok(Buffer.byteLength(JSON.stringify(api.snapshot())) < 64 * 1024);
  assert.ok(!JSON.stringify(api.snapshot()).includes("private-1999"));
});
