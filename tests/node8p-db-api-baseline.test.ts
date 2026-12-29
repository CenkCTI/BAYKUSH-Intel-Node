import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import { test } from "vitest";
import { LatencyHistogram } from "../src/runtime/performance-metrics.js";
import { DatabasePoolTelemetry } from "../src/db/pool-telemetry.js";
import { ApiPerformanceTelemetry, apiPerformanceRoute } from "../src/api/performance.js";
import { collectDatabaseBaseline, databaseBaselineDelta } from "../src/runtime/db-baseline.js";

test("bounded histogram preserves disjoint counts and reports overflow percentile as unknown", () => {
  const histogram = new LatencyHistogram();
  assert.equal(histogram.snapshot().p95UpperBoundMs, null);
  for (const ms of [0, 1, 5, 6, 100000]) histogram.observe(ms);
  histogram.observe(Infinity);
  const old = histogram.snapshot();
  assert.equal(old.count, 5);
  assert.equal(old.p50UpperBoundMs, 5);
  assert.equal(old.p95UpperBoundMs, null);
  assert.equal(old.overflowCount, 1);
  assert.deepEqual(old.bucketCounts.slice(0, 3), [2, 1, 1]);
  histogram.observe(1);
  assert.equal(old.bucketCounts[0], 2);
});

test("pool records distinct lease, acquisition and explicit transaction observations", async () => {
  let clock = 0;
  const telemetry = new DatabasePoolTelemetry(() => clock);
  const client = {};
  await telemetry.measureAcquire(async () => { clock += 5; telemetry.onAcquire(client); return client; });
  await assert.rejects(telemetry.measureTransaction(async () => {
    clock += 10;
    telemetry.onRelease(undefined, client);
    throw { code: "55P03", message: "canceling statement due to lock timeout" };
  }));
  const snapshot = telemetry.snapshot({ configuredMax: 10, total: 1, idle: 1, waiting: 2 });
  assert.equal(snapshot.lease.totalMs, 10);
  assert.equal(snapshot.explicitTransactionAcquire.totalMs, 5);
  assert.equal(snapshot.explicitTransaction.totalMs, 10);
  assert.equal(snapshot.transactionErrors.lockTimeout, 1);
  assert.equal(snapshot.pool.nonIdle, 0);
});

test("API route labels are bounded and finish/close cannot double-count", () => {
  let clock = 0;
  const telemetry = new ApiPerformanceTelemetry(() => clock);
  const response = Object.assign(new EventEmitter(), { statusCode: 200, writableFinished: false });
  telemetry.observe("/v1/techint/entities/secret-id/lineage", response as unknown as ServerResponse);
  clock += 25;
  response.writableFinished = true;
  response.emit("finish");
  response.emit("close");
  const aborted = Object.assign(new EventEmitter(), { statusCode: 200, writableFinished: false });
  telemetry.observe("/not-a-known-route/private-token", aborted as unknown as ServerResponse);
  aborted.emit("close");
  const snapshot = telemetry.snapshot();
  const route = snapshot.routes.find((entry) => entry.route === "/v1/techint/entities/:key/lineage");
  assert.equal(route?.finished, 1);
  assert.equal(route?.successful.p95UpperBoundMs, 25);
  assert.equal(snapshot.routes.find((entry) => entry.route === "OTHER")?.aborted, 1);
  assert.equal(apiPerformanceRoute("/v1/techint/coverage"), "/v1/techint/coverage");
  assert.ok(!JSON.stringify(snapshot).includes("private-token"));
});

test("database deltas preserve bigint precision and reject resets or missing counters", async () => {
  async function snapshot(time: string, commit: string, reset = "2026-01-01T00:00:00Z") {
    return collectDatabaseBaseline(async (sql) => {
      if (sql.includes("FROM pg_stat_database")) return [{ database_id: "1", postmaster_started_at: "2026-01-01T00:00:00Z", stats_reset: reset, observed_at: time, xact_commit: commit, blks_hit: commit, blks_read: "10", track_io_timing: false }];
      if (sql.includes("pg_stat_activity")) return [{ state: "active", wait_type: "Lock", count: 1 }];
      throw new Error("optional extension unavailable");
    });
  }
  const old = await snapshot("2026-01-01T00:01:00Z", "90071992547409930");
  const current = await snapshot("2026-01-01T00:01:10Z", "90071992547409950");
  const delta = databaseBaselineDelta(current, old);
  assert.equal(delta?.counts.xact_commit, "20");
  assert.equal(delta?.commitsPerSecond, 2);
  assert.equal(delta?.cacheHitRatio, 1);
  assert.equal(delta?.statementMeanExecMs, null);
  assert.equal(current.database?.blockReadMs, null);
  assert.equal(current.activity?.[0]?.waitType, "Lock");
  assert.equal(databaseBaselineDelta(await snapshot("2026-01-01T00:01:20Z", "3", "2026-01-01T00:01:15Z"), current), null);
});
