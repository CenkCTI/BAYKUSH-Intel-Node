import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "pg";
import type { ApiPerformanceTelemetry } from "../src/api/performance.js";
import type { DatabasePoolTelemetry } from "../src/db/pool-telemetry.js";
import { collectDatabaseBaseline } from "../src/runtime/db-baseline.js";
import { collectQueueSamples, collectWorkerSamples, workerRates } from "../src/runtime/queue-telemetry.js";
import { comparableSeconds, histogramInterval } from "../src/runtime/performance-interval.js";
import { WorkerTelemetry, observeCommittedClaim, observeCommittedQueueTransition } from "../src/runtime/worker-telemetry.js";

const mode = process.argv[2];
const baseUrl = process.env.DATABASE_URL ?? "";
if (process.env.NODE8P_INTEGRATION_TEST_CONFIRMED !== "true" || !baseUrl || (mode !== "worker" && mode !== "api")) {
  throw new Error("Run only in isolated migrated NODE-8P acceptance database (worker or api mode)");
}
const url = new URL(baseUrl);
assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname), "Acceptance database must use local loopback");
const instance = "node8p-ci-" + randomUUID();
const role = mode === "worker" ? "baykush_projection_acceptance" : "baykush_api_acceptance";
// The preceding NODE-8C role acceptance creates these isolated, test-only logins.
url.username = role;
url.password = "node8c-acceptance-login-password";
process.env.DATABASE_URL = url.toString();
process.env.NODE_INSTANCE_ID = instance;
process.env.DATABASE_POOL_MAX = "2";
const { pool, withTransaction, databasePerformanceSnapshot } = await import("../src/db/pool.js");
const { publishRuntimeHeartbeat } = await import("../src/runtime/heartbeat.js");

type WorkerSnapshot = ReturnType<WorkerTelemetry["snapshot"]>;
type PoolSnapshot = ReturnType<DatabasePoolTelemetry["snapshot"]>;
type ApiSnapshot = ReturnType<ApiPerformanceTelemetry["snapshot"]>;
type Metadata = { performance: WorkerSnapshot; databasePerformance: PoolSnapshot };
type Envelope = { data: { api: ApiSnapshot; databasePool: PoolSnapshot } };

async function workerAcceptance() {
  const admin = new Client({ connectionString: baseUrl, connectionTimeoutMillis: 2500 });
  const measurement = new WorkerTelemetry("MEASUREMENT");
  const discovery = new WorkerTelemetry("DISCOVERY_WORKER");
  try {
    await admin.connect();
    await admin.query("SET default_transaction_read_only = on");
    await admin.query("SET statement_timeout = '2s'");
    await admin.query("SET lock_timeout = '250ms'");
    const query = async (sql: string, values: readonly unknown[]) => (await admin.query<Record<string, unknown>>(sql, [...values])).rows;
    const publish = async () => {
      await publishRuntimeHeartbeat("MEASUREMENT", { performance: measurement.snapshot(), acceptanceMarker: "opaque-ci-only" });
      await publishRuntimeHeartbeat("DISCOVERY_WORKER", { performance: discovery.snapshot() });
    };
    const metadata = async () => {
      const row = (await admin.query<{ metadata: Metadata }>(
        "SELECT metadata FROM runtime_heartbeats WHERE instance_id=$1 AND component='MEASUREMENT'", [instance],
      )).rows[0];
      assert.ok(row);
      return row.metadata;
    };
    await publish();
    const before = await metadata();
    const beforeWorkers = await collectWorkerSamples(query);
    assert.ok(beforeWorkers.workers.some((w) => w.processEpoch === before.performance.processEpoch));
    assert.equal(before.databasePerformance.schemaVersion, "NODE8P_DB_POOL_V1");
    assert.equal(before.databasePerformance.pool.configuredMax, 2);

    // Fixture observations deliberately exercise the instrumentation boundary
    // using real committed read-only work. No business queue row is fabricated.
    await measurement.measure("discoverProjectionJobs", async () => {
      await withTransaction(async (client) => { await client.query("SELECT 1"); });
      observeCommittedQueueTransition("committedEnqueued", 2);
      return 2;
    });
    await measurement.measure("projection", async () => {
      for (const attempt of [1, 2]) {
        await withTransaction(async (client) => { await client.query("SELECT 1"); });
        observeCommittedClaim(attempt);
        observeCommittedQueueTransition("committedSucceeded", 1);
      }
      return 2;
    });
    await discovery.measure("activity", async () => {
      await withTransaction(async (client) => { await client.query("SELECT 1"); });
      observeCommittedClaim(1);
      observeCommittedQueueTransition("committedSucceeded", 1);
      return { queued: 0, processed: 1 };
    });
    // Real PostgreSQL timeout and rollback, not a fabricated SQLSTATE.
    await assert.rejects(measurement.measure("projection", async () => {
      await withTransaction(async (client) => {
        await client.query("SET LOCAL statement_timeout = '20ms'");
        await client.query("SELECT pg_sleep(0.15)");
      });
      return 1;
    }), (error: unknown) => typeof error === "object" && error !== null && "code" in error && error.code === "57014");
    await pool.query("SELECT 1"); // pool remains usable after rollback
    await sleep(20);
    await publish();
    const current = await metadata();
    const currentWorkers = await collectWorkerSamples(query);
    const previousQueue = { schemaVersion: "NODE8P_QUEUE_SNAPSHOT_V1", workers: beforeWorkers.workers };
    const rate = workerRates(currentWorkers.workers, previousQueue).find((r) =>
      r.processEpoch === current.performance.processEpoch && r.queue === "measurementProjection");
    assert.ok(rate?.intervalSeconds);
    assert.equal(rate.retryShare, 0.5);
    assert.ok(rate.claimsPerSecond !== null && Math.abs(rate.claimsPerSecond * rate.intervalSeconds - 2) < 1e-6);
    assert.ok(!JSON.stringify(currentWorkers).includes("opaque-ci-only"));
    assert.equal(current.performance.stages.projection?.escapedErrors.statementTimeout, 1);
    assert.equal(current.databasePerformance.transactionErrors.statementTimeout, 1);
    const elapsed = comparableSeconds(current.performance, before.performance);
    const interval = histogramInterval(current.performance.stages.projection?.latency, before.performance.stages.projection?.latency, elapsed);
    assert.equal(interval?.count, 2);
    assert.equal(histogramInterval(current.databasePerformance.explicitTransaction, before.databasePerformance.explicitTransaction,
      comparableSeconds(current.databasePerformance, before.databasePerformance))?.count, 5);
    assert.equal(current.databasePerformance.unmatchedReleases, 0);

    const queue = await collectQueueSamples(query, 3);
    assert.equal(queue.length, 21);
    assert.ok(queue.every((sample) => sample.accuracy !== "UNKNOWN"));
    const database = await collectDatabaseBaseline(query);
    assert.ok(database.database && database.activity);
    assert.ok(database.database.counts.xact_commit !== null);

    // A replacement process epoch must not turn a restart into a valid rate.
    const restarted = new WorkerTelemetry("MEASUREMENT");
    await publishRuntimeHeartbeat("MEASUREMENT", { performance: restarted.snapshot() });
    const restart = await metadata();
    assert.equal(comparableSeconds(restart.performance, current.performance), null);
    const restartedWorkers = await collectWorkerSamples(query);
    const restartRates = workerRates(restartedWorkers.workers, { ...previousQueue, workers: currentWorkers.workers });
    assert.ok(restartRates.some((r) => r.processEpoch === restart.performance.processEpoch && r.intervalSeconds === null));
    assert.ok(Buffer.byteLength(JSON.stringify(current)) < 32 * 1024, "Worker telemetry metadata exceeds budget");
    console.log(JSON.stringify({ component: "worker", accepted: true, projectionRole: true, heartbeatUpsert: true,
      realStatementTimeout: true, rollbackRecovery: true, queueSamples: queue.length, retryShare: rate.retryShare, epochResetProtected: true,
      workerStageSamples: interval?.count, workerMetadataBytes: Buffer.byteLength(JSON.stringify(current)) }));
  } finally {
    // Cleanup only this acceptance run's randomly scoped heartbeat rows.
    await admin.query("SET default_transaction_read_only = off").catch(() => undefined);
    await admin.query("DELETE FROM runtime_heartbeats WHERE instance_id=$1 AND component IN ('MEASUREMENT','DISCOVERY_WORKER')", [instance]).catch(() => undefined);
    await admin.end();
  }
}

async function apiAcceptance() {
  const { createApiServer } = await import("../src/api/server.js");
  const { InMemoryApiRateLimiter } = await import("../src/api/rate-limit.js");
  const ops = "node8p-ci-ops-token-0123456789-abcdefgh";
  const citem = "node8p-ci-citem-token-0123456789-abcdefgh";
  const readOnly = await pool.query<{ transaction_read_only: string }>("SHOW transaction_read_only");
  assert.equal(readOnly.rows[0]?.transaction_read_only, "on");
  const server = createApiServer({
    apiCredentials: [
      { id: "ops-ci", token: ops, scopes: ["ops:read"] },
      { id: "citem-ci", token: citem, scopes: ["sources:read", "techint:read"] },
    ],
    rateLimiter: new InMemoryApiRateLimiter({ windowMs: 3600000, standardLimit: 3, expensiveLimit: 3 }),
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    async function request(path: string, token?: string, method = "GET") {
      const response = await fetch(base + path, { method, headers: token ? { authorization: "Bearer " + token } : {}, signal: AbortSignal.timeout(3000) });
      return { status: response.status, text: await response.text() };
    }
    const before = JSON.parse((await request("/v1/ops/performance", ops)).text) as Envelope;
    assert.equal(before.data.api.schemaVersion, "NODE8P_API_PERFORMANCE_V1");
    assert.equal((await request("/v1/ops/performance")).status, 401);
    assert.equal((await request("/v1/ops/performance", citem)).status, 403);
    assert.equal((await request("/v1/ops/performance", ops, "POST")).status, 405);
    for (let i = 0; i < 3; i++) assert.equal((await request("/v1/sources", citem)).status, 200);
    assert.equal((await request("/v1/sources", citem)).status, 429);
    assert.equal((await request("/unknown/private-ci-marker")).status, 404);
    const acquisitionBefore = databasePerformanceSnapshot().acquired;
    const response = await request("/v1/ops/performance", ops);
    assert.equal(response.status, 200);
    const current = JSON.parse(response.text) as Envelope;
    assert.equal(current.data.databasePool.acquired, acquisitionBefore); // endpoint does not query DB
    assert.ok(!response.text.includes(ops) && !response.text.includes(citem) && !response.text.includes("private-ci-marker"));
    const route = current.data.api.routes.find((r) => r.route === "/v1/sources");
    const prior = before.data.api.routes.find((r) => r.route === "/v1/sources");
    assert.equal(route?.statuses.success2xx, 3);
    assert.equal(route?.statuses.rateLimited429, 1);
    const interval = histogramInterval(route?.successful, prior?.successful, comparableSeconds(current.data.api, before.data.api));
    assert.equal(interval?.count, 3);
    const opsRoute = current.data.api.routes.find((r) => r.route === "/v1/ops/performance");
    assert.equal(opsRoute?.statuses.unauthorized401, 1);
    assert.equal(opsRoute?.statuses.forbidden403, 1);
    assert.equal(opsRoute?.statuses.other4xx, 1);
    assert.ok(current.data.databasePool.lease.count > before.data.databasePool.lease.count);
    assert.equal((await pool.query<{ count: number }>("SELECT count(*)::int AS count FROM runtime_heartbeats WHERE instance_id=$1", [instance])).rows[0]?.count, 0);
    assert.ok(Buffer.byteLength(response.text) < 64 * 1024, "API telemetry exceeds budget");
    console.log(JSON.stringify({ component: "api", accepted: true, effectiveReadOnlyRole: true, noSnapshotDbCheckout: true,
      scopesAndRateLimit: true, successfulIntervalCount: interval?.count, snapshotBytes: Buffer.byteLength(response.text) }));
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
}

try {
  const actual = await pool.query<{ current_user: string }>("SELECT current_user");
  assert.equal(actual.rows[0]?.current_user, role);
  if (mode === "worker") await workerAcceptance();
  else await apiAcceptance();
} finally { await pool.end(); }
