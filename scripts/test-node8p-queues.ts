import assert from "node:assert/strict";
import { Client } from "pg";
import { collectQueueSamples } from "../src/runtime/queue-telemetry.js";

if (process.env.NODE8P_QUEUE_TEST_CONFIRMED !== "true" || !process.env.DATABASE_URL) {
  throw new Error("Run only against the isolated migrated acceptance database");
}
const client = new Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 2500 });
try {
  await client.connect();
  const query = async (sql: string, values: readonly unknown[]) => (await client.query<Record<string, unknown>>(sql, [...values])).rows;
  await client.query("SET statement_timeout = '2s'");
  await client.query("SET default_transaction_read_only = on");
  const migrated = await collectQueueSamples(query, 3);
  assert.equal(migrated.length, 21);
  assert.ok(migrated.every((sample) => sample.accuracy !== "UNKNOWN"), "Migrated queue SQL contract must be available");

  // Only temporary fixtures, transaction-scoped and rolled back. No public rows are mutated.
  await client.query("BEGIN READ WRITE");
  try {
    await client.query("CREATE TEMP TABLE measurement_projection_jobs (state text, created_at timestamptz NOT NULL)");
    await client.query("CREATE TEMP TABLE coverage_reconciliation_jobs (state text, created_at timestamptz NOT NULL)");
    await client.query("CREATE TEMP TABLE node7_projection_jobs (projection_kind text, state text, created_at timestamptz NOT NULL)");
    await client.query("CREATE TEMP TABLE measurement_dirty_buckets (dirty_since timestamptz NOT NULL)");
    await client.query("CREATE TEMP TABLE source_coverage_dirty_buckets (dirty_since timestamptz NOT NULL)");
    await client.query("CREATE TEMP TABLE routing_measurement_dirty_minutes (dirty_since timestamptz NOT NULL)");
    await client.query("INSERT INTO pg_temp.measurement_projection_jobs SELECT 'QUEUED', now() - interval '100 seconds' FROM generate_series(1,5)");
    await client.query("INSERT INTO pg_temp.coverage_reconciliation_jobs VALUES ('FAILED', now() - interval '40 seconds')");
    await client.query("INSERT INTO pg_temp.node7_projection_jobs VALUES ('ENTITY_ACTIVITY','FAILED',now() - interval '30 seconds'), ('DISCOVERY','QUEUED',now() - interval '10 seconds')");
    await client.query("INSERT INTO pg_temp.routing_measurement_dirty_minutes VALUES (now() - interval '20 seconds')");
    const samples = await collectQueueSamples(query, 3);
    const projection = samples.find((sample) => sample.queue === "measurementProjection" && sample.state === "QUEUED")!;
    assert.equal(projection.accuracy, "LOWER_BOUND");
    assert.equal(projection.count, 4);
    assert.ok(projection.oldestAgeSeconds !== null && projection.oldestAgeSeconds >= 100);
    const activity = samples.find((sample) => sample.queue === "activity" && sample.state === "FAILED")!;
    assert.equal(activity.count, 1);
    assert.equal(activity.failedRetryable, true);
    assert.equal(samples.find((sample) => sample.queue === "discovery" && sample.state === "FAILED")?.count, 0);
    assert.equal(samples.find((sample) => sample.queue === "coverageReconciliation" && sample.state === "FAILED")?.failedRetryable, false);
    assert.equal(samples.find((sample) => sample.queue === "routingDirty")?.count, 1);
    assert.equal(samples.find((sample) => sample.queue === "coverageDirty")?.oldestAgeSeconds, null);
  } finally { await client.query("ROLLBACK"); }
  console.log("NODE-8P queue PostgreSQL acceptance passed");
} finally { await client.end(); }
