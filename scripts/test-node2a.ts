import assert from "node:assert/strict";
import { drainCoverageOutboxTransaction } from "../src/measurement/coverage/incremental.js";
import { pool } from "../src/db/pool.js";
import { normalizerTick } from "../src/runtime/normalization.js";
import { claimNextRun, claimNextWorkUnit, ensureWorkUnit, persistWorkSuccess, enqueueDueRuns, setSourceEnabled } from "../src/runtime/repository.js";
import { syncSourceDefinitions } from "../src/runtime/source-sync.js";
import { prepareRawRecord } from "../src/runtime/raw-record.js";
import { workerTick } from "../src/runtime/worker.js";
import { adapterRegistry } from "../src/sources/registry.js";

const sourceKey = "TEST_SYNTHETIC";

async function resetSource(): Promise<string> {
  await syncSourceDefinitions([...adapterRegistry.values()]);
  const source = await pool.query<{ id: string }>(
    "SELECT id FROM source_definitions WHERE source_key = $1",
    [sourceKey],
  );
  const sourceDefinitionId = source.rows[0]?.id;
  assert.ok(sourceDefinitionId);
  // Reset only the existing synthetic acceptance fixture, including dependent outbox rows.
  await pool.query("DELETE FROM raw_measurement_outbox WHERE raw_record_id IN (SELECT id FROM raw_source_records WHERE source_definition_id=$1)", [sourceDefinitionId]);
  await pool.query("DELETE FROM canonical_measurement_outbox WHERE canonical_record_id IN (SELECT id FROM canonical_evidence_records WHERE source_definition_id=$1)", [sourceDefinitionId]);
  await pool.query("DELETE FROM canonical_evidence_records WHERE source_definition_id = $1", [sourceDefinitionId]);
  await pool.query("DELETE FROM normalization_jobs WHERE source_definition_id = $1", [sourceDefinitionId]);
  await pool.query("DELETE FROM raw_source_records WHERE source_definition_id = $1", [sourceDefinitionId]);
  await pool.query("DELETE FROM source_checkpoints WHERE source_definition_id = $1", [sourceDefinitionId]);
  await pool.query(
    "DELETE FROM collection_work_units WHERE run_id IN (SELECT id FROM collection_runs WHERE source_definition_id = $1)",
    [sourceDefinitionId],
  );
  await pool.query("DELETE FROM coverage_run_outbox WHERE collection_run_id IN (SELECT id FROM collection_runs WHERE source_definition_id=$1)", [sourceDefinitionId]);
  await pool.query("DELETE FROM collection_runs WHERE source_definition_id = $1", [sourceDefinitionId]);
  await pool.query(
    `UPDATE source_schedule_state
     SET next_due_at = now() - interval '1 second', last_enqueued_at = NULL, updated_at = now()
     WHERE source_definition_id = $1`,
    [sourceDefinitionId],
  );
  await setSourceEnabled(sourceKey, true);
  return sourceDefinitionId;
}

async function latestRun(sourceDefinitionId: string) {
  const result = await pool.query<{ id: string; trigger: string; purpose: string; state: string }>(
    `SELECT id, trigger, purpose, state FROM collection_runs
     WHERE source_definition_id = $1 ORDER BY created_at DESC LIMIT 1`,
    [sourceDefinitionId],
  );
  const row = result.rows[0];
  assert.ok(row);
  return row;
}

async function main(): Promise<void> {
  const sourceDefinitionId = await resetSource();

  assert.equal(await enqueueDueRuns([sourceKey], 1), 1);
  const bootstrap = await latestRun(sourceDefinitionId);
  assert.equal(bootstrap.trigger, "BOOTSTRAP");
  assert.equal(bootstrap.purpose, "INITIAL_BOOTSTRAP");

  // Exercise the real producer transaction before the ordinary bootstrap.
  const workerId = "node8p-checkpoint-rollback";
  const run = await claimNextRun(workerId,60);
  assert.ok(run);
  assert.equal(run.id,bootstrap.id);
  const adapter = adapterRegistry.get(sourceKey);
  assert.ok(adapter);
  const descriptor = adapter.workDescriptorSchema.parse(await adapter.plan({checkpoint:null}));
  await ensureWorkUnit(run.id,descriptor);
  const work = await claimNextWorkUnit(run.id,workerId,60);
  assert.ok(work);
  const fetched = await adapter.fetch({work:descriptor,signal:new AbortController().signal});
  const records = fetched.records.map(record => {
    const times = adapter.extractTimes(record);
    return prepareRawRecord({sourceRecordId:adapter.identifyRawRecord(record),payload:adapter.rawPayload(record),
      publishedAt:times.publishedAt,effectiveAt:times.effectiveAt,upstreamUpdatedAt:times.upstreamUpdatedAt,
      sourceUrl:adapter.sourceReference(record),sourceSchemaVersion:adapter.sourceSchemaVersion(record)}, 1024*1024);
  });
  assert.ok(records.length>0);
  // A checkpoint serialization error occurs after RAW and outbox insertion.
  const invalidCheckpoint = { get invalid(): never { throw new Error("node8p checkpoint fault"); } };
  await assert.rejects(persistWorkSuccess({run,work,workerId,adapter,records,nextCheckpoint:invalidCheckpoint,nextWork:fetched.nextWork,complete:fetched.complete}),/node8p checkpoint fault/);
  for (const sql of [
    "SELECT id FROM raw_source_records WHERE source_definition_id=$1",
    "SELECT o.raw_record_id FROM raw_measurement_outbox o JOIN raw_source_records r ON r.id=o.raw_record_id WHERE r.source_definition_id=$1",
    "SELECT id FROM normalization_jobs WHERE source_definition_id=$1",
    "SELECT source_definition_id FROM source_checkpoints WHERE source_definition_id=$1",
  ]) assert.equal((await pool.query(sql,[sourceDefinitionId])).rowCount,0,"producer rollback must preserve initial state");
  await persistWorkSuccess({run,work,workerId,adapter,records,nextCheckpoint:fetched.nextCheckpoint,nextWork:fetched.nextWork,complete:fetched.complete});
  assert.equal((await pool.query("SELECT revision FROM source_checkpoints WHERE source_definition_id=$1",[sourceDefinitionId])).rowCount,1);
  for (let index = 1; index < 3; index += 1) {
    assert.equal(await workerTick(`node2a-collector-${index}`), true);
  }
  const completedBootstrap = await latestRun(sourceDefinitionId);
  assert.equal(completedBootstrap.state, "SUCCEEDED");
  assert.equal((await pool.query("SELECT collection_run_id FROM coverage_run_outbox WHERE collection_run_id=$1 AND processed_at IS NULL",[completedBootstrap.id])).rowCount,1);

  const queued = await pool.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM normalization_jobs
     WHERE source_definition_id = $1 AND state = 'QUEUED'`,
    [sourceDefinitionId],
  );
  assert.equal(queued.rows[0]?.count, 25, "each inserted raw record must enqueue normalization exactly once");

  const rawEvents = await pool.query<{raw_record_id:string}>(
    "SELECT o.raw_record_id FROM raw_measurement_outbox o JOIN raw_source_records r ON r.id=o.raw_record_id WHERE r.source_definition_id=$1 AND o.processed_at IS NULL", [sourceDefinitionId]);
  assert.equal(rawEvents.rowCount,25,"every new raw identity must publish an event");
  const rawIds = rawEvents.rows.map(row => row.raw_record_id);
  const rawReplay = await pool.query("INSERT INTO raw_measurement_outbox(raw_record_id) SELECT unnest($1::uuid[]) ON CONFLICT DO NOTHING",[rawIds]);
  assert.equal(rawReplay.rowCount,0);
  const rawA = await pool.connect();
  const rawB = await pool.connect();
  try {
    await rawA.query("BEGIN");
    await rawB.query("BEGIN");
    const claimRaw = `SELECT raw_record_id FROM raw_measurement_outbox
      WHERE raw_record_id=ANY($1::uuid[]) AND processed_at IS NULL
      ORDER BY created_at,raw_record_id LIMIT 10 FOR UPDATE SKIP LOCKED`;
    const first = await rawA.query<{raw_record_id:string}>(claimRaw,[rawIds]);
    const second = await rawB.query<{raw_record_id:string}>(claimRaw,[rawIds]);
    assert.equal(first.rowCount,10);
    assert.equal(second.rowCount,10);
    assert.ok(second.rows.every(row=>!first.rows.some(other=>other.raw_record_id===row.raw_record_id)));
    const ack = await rawA.query("UPDATE raw_measurement_outbox SET processed_at=GREATEST(clock_timestamp(),created_at) WHERE raw_record_id=ANY($1::uuid[])",[first.rows.map(row=>row.raw_record_id)]);
    assert.equal(ack.rowCount,10);
    await assert.rejects(rawA.query("SELECT 1/0"));
    await rawA.query("ROLLBACK");
    await rawB.query("ROLLBACK");
    const pending = await rawA.query("SELECT raw_record_id FROM raw_measurement_outbox WHERE raw_record_id=ANY($1::uuid[]) AND processed_at IS NULL",[rawIds]);
    assert.equal(pending.rowCount,25,"failed transaction must preserve pending raw events");
  } finally {
    await rawA.query("ROLLBACK").catch(()=>undefined);
    await rawB.query("ROLLBACK").catch(()=>undefined);
    rawA.release();
    rawB.release();
  }

  for (let index = 0; index < 25; index += 1) {
    assert.equal(await normalizerTick(`node2a-normalizer-${index}`), true);
  }
  assert.equal(await normalizerTick("node2a-normalizer-empty"), false);

  const canonicalCount = await pool.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM canonical_evidence_records
     WHERE source_definition_id = $1`,
    [sourceDefinitionId],
  );
  assert.equal(canonicalCount.rows[0]?.count, 25);
  const outbox = await pool.query<{ canonical_record_id: string }>(
    `SELECT o.canonical_record_id FROM canonical_measurement_outbox o
     JOIN canonical_evidence_records c ON c.id=o.canonical_record_id
     WHERE c.source_definition_id=$1 AND o.processed_at IS NULL
     ORDER BY o.canonical_record_id`, [sourceDefinitionId]);
  assert.equal(outbox.rowCount, 25, "normalizer must publish every new canonical identity");
  const ids = outbox.rows.map(row => row.canonical_record_id);
  const a = await pool.connect();
  const b = await pool.connect();
  try {
    await a.query("BEGIN");
    await b.query("BEGIN");
    const claim = `SELECT canonical_record_id FROM canonical_measurement_outbox
      WHERE canonical_record_id=ANY($1::uuid[]) AND processed_at IS NULL
      ORDER BY canonical_record_id LIMIT 10 FOR UPDATE SKIP LOCKED`;
    const first = await a.query(claim, [ids]);
    const second = await b.query(claim, [ids]);
    assert.equal(first.rowCount, 10);
    assert.equal(second.rowCount, 10);
    assert.ok(second.rows.every(row => !first.rows.some(other => other.canonical_record_id === row.canonical_record_id)));
    await a.query("UPDATE canonical_measurement_outbox SET processed_at=GREATEST(clock_timestamp(),created_at) WHERE canonical_record_id=ANY($1::uuid[])", [first.rows.map(row => row.canonical_record_id)]);
    await a.query("ROLLBACK");
    await b.query("ROLLBACK");
    const pending = await a.query("SELECT canonical_record_id FROM canonical_measurement_outbox WHERE canonical_record_id=ANY($1::uuid[]) AND processed_at IS NULL", [ids]);
    assert.equal(pending.rowCount, 25, "rollback must preserve pending events");
    const replay = await a.query("INSERT INTO canonical_measurement_outbox(canonical_record_id) SELECT unnest($1::uuid[]) ON CONFLICT DO NOTHING", [ids]);
    assert.equal(replay.rowCount, 0, "duplicate events must be idempotent");
  } finally {
    await a.query("ROLLBACK").catch(() => undefined);
    await b.query("ROLLBACK").catch(() => undefined);
    a.release();
    b.release();
  }


  const provenance = await pool.query<{
    canonical_key: string;
    source_record_id: string;
    represents: string;
    normalization_version: string;
  }>(
    `SELECT c.canonical_key, r.source_record_id,
            c.semantic_boundary->>'represents' AS represents,
            c.normalization_version
     FROM canonical_evidence_records c
     JOIN raw_source_records r ON r.id = c.raw_record_id
     WHERE c.source_definition_id = $1
     ORDER BY c.canonical_key
     LIMIT 1`,
    [sourceDefinitionId],
  );
  const sample = provenance.rows[0];
  assert.ok(sample);
  assert.match(sample.canonical_key, /^test:synthetic:/);
  assert.match(sample.source_record_id, /^synthetic:/);
  assert.equal(sample.represents, "Deterministic synthetic records used to test BAYKUSH Node collection mechanics.");
  assert.equal(sample.normalization_version, "node-2a-test-normalization-v1");

  await pool.query(
    `UPDATE source_schedule_state SET next_due_at = now() - interval '1 second', updated_at = now()
     WHERE source_definition_id = $1`,
    [sourceDefinitionId],
  );
  assert.equal(await enqueueDueRuns([sourceKey], 1), 1);
  const liveRun = await latestRun(sourceDefinitionId);
  assert.equal(liveRun.trigger, "SCHEDULED");
  assert.equal(liveRun.purpose, "LIVE_INCREMENTAL");

  // A locked pending event must be skipped by a second consumer.
  const lockOwner = await pool.connect();
  const contender = await pool.connect();
  try {
    await lockOwner.query("BEGIN");
    await contender.query("BEGIN");
    const lock = await lockOwner.query("SELECT collection_run_id FROM coverage_run_outbox WHERE collection_run_id=$1 AND processed_at IS NULL FOR UPDATE",[completedBootstrap.id]);
    assert.equal(lock.rowCount,1);
    const skipped = await contender.query("SELECT collection_run_id FROM coverage_run_outbox WHERE collection_run_id=$1 AND processed_at IS NULL FOR UPDATE SKIP LOCKED",[completedBootstrap.id]);
    assert.equal(skipped.rowCount,0);
    await lockOwner.query("ROLLBACK");
    const available = await contender.query("SELECT collection_run_id FROM coverage_run_outbox WHERE collection_run_id=$1 AND processed_at IS NULL FOR UPDATE SKIP LOCKED",[completedBootstrap.id]);
    assert.equal(available.rowCount,1);
  } finally {
    await lockOwner.query("ROLLBACK").catch(()=>undefined);
    await contender.query("ROLLBACK").catch(()=>undefined);
    lockOwner.release();
    contender.release();
  }
  const coverage = await pool.connect();
  try {
    await coverage.query("BEGIN");
    // Isolate the consumer to this fixture; all changes are rolled back.
    await coverage.query("UPDATE coverage_run_outbox SET processed_at=GREATEST(clock_timestamp(),created_at) WHERE processed_at IS NULL AND collection_run_id<>$1",[liveRun.id]);
    for (const state of ["SUCCEEDED","FAILED","PARTIAL","CANCELLED"]) {
      await coverage.query("SAVEPOINT coverage_state");
      await coverage.query("UPDATE collection_runs SET state=$2,finished_at=now() WHERE id=$1",[liveRun.id,state]);
      assert.equal((await coverage.query("SELECT collection_run_id FROM coverage_run_outbox WHERE collection_run_id=$1",[liveRun.id])).rowCount,1);
      await coverage.query("UPDATE collection_runs SET state=state WHERE id=$1",[liveRun.id]);
      assert.equal((await coverage.query("SELECT collection_run_id FROM coverage_run_outbox WHERE collection_run_id=$1",[liveRun.id])).rowCount,1);
      const expected = await coverage.query<{collection_run_id:string;source_definition_id:string}>(
        `SELECT run.id AS collection_run_id,run.source_definition_id FROM collection_runs run
         WHERE run.id=$1 AND run.state IN ('SUCCEEDED','FAILED','PARTIAL','CANCELLED')
         AND NOT EXISTS (SELECT 1 FROM coverage_reconciliation_jobs job WHERE job.collection_run_id=run.id)`,[liveRun.id]);
      assert.equal(expected.rowCount,1);
      const drained = await drainCoverageOutboxTransaction(coverage,250);
      assert.deepEqual(drained,{processed:1,enqueued:1});
      const actual = await coverage.query("SELECT collection_run_id,source_definition_id FROM coverage_reconciliation_jobs WHERE collection_run_id=$1",[liveRun.id]);
      assert.deepEqual(actual.rows,expected.rows);
      assert.deepEqual(await drainCoverageOutboxTransaction(coverage,250),{processed:0,enqueued:0});
      await assert.rejects(coverage.query("SELECT 1/0"));
      await coverage.query("ROLLBACK TO SAVEPOINT coverage_state");
      await coverage.query("RELEASE SAVEPOINT coverage_state");
      assert.equal((await coverage.query("SELECT collection_run_id FROM coverage_reconciliation_jobs WHERE collection_run_id=$1",[liveRun.id])).rowCount,0);
      assert.equal((await coverage.query("SELECT collection_run_id FROM coverage_run_outbox WHERE collection_run_id=$1",[liveRun.id])).rowCount,0);
    }
    await coverage.query("ROLLBACK");
  } finally {
    await coverage.query("ROLLBACK").catch(()=>undefined);
    coverage.release();
  }
  await setSourceEnabled(sourceKey, false);
  await pool.query("DELETE FROM collection_runs WHERE id = $1", [liveRun.id]);
  console.log("NODE-2A production foundation acceptance passed");
}

try {
  await main();
} finally {
  await pool.end();
}
