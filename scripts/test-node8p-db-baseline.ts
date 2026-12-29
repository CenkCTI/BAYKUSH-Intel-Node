import assert from "node:assert/strict";
import { Client } from "pg";
import { collectDatabaseBaseline } from "../src/runtime/db-baseline.js";

if (process.env.NODE8P_QUEUE_TEST_CONFIRMED !== "true" || !process.env.DATABASE_URL) throw new Error("Run only against the isolated migrated acceptance database");
const client = new Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 2500 });
try {
  await client.connect();
  await client.query("SET default_transaction_read_only=on");
  await client.query("SET statement_timeout='2s'");
  await client.query("SET lock_timeout='250ms'");
  const snapshot = await collectDatabaseBaseline(async (sql, values) => (await client.query<Record<string, unknown>>(sql, [...values])).rows);
  assert.ok(snapshot.database);
  assert.ok(snapshot.database.counts.xact_commit !== null);
  assert.ok(snapshot.activity !== null);
  assert.ok(snapshot.statements === null || snapshot.statements.calls !== null);
  console.log("NODE8P read-only DB baseline acceptance passed");
} finally { await client.end(); }
