import { initialBacklogCursor, replayMeasurementBacklogPage } from "../src/measurement/backlog-replay.js";
import { discoverCoverageJobsTransaction } from "../src/measurement/coverage/runtime.js";
import { drainCoverageOutboxTransaction } from "../src/measurement/coverage/incremental.js";
import { testConcurrentNoveltyFacts } from "./node8p-novelty-concurrency.js";
import { drainNoveltyOutboxTransaction, reconcileNoveltyCalculationTransaction, syncNoveltyFactsAcceptanceTransaction } from "../src/measurement/entities/novelty.js";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { enqueueCanonicalIdentities } from "../src/measurement/projection/incremental-canonical.js";
import { enqueueRawIdentities, drainRawOutboxTransaction } from "../src/measurement/projection/incremental-raw.js";
import { LEGACY_CANONICAL_SELECT, LEGACY_RAW_SELECT, RAW_MEASUREMENT_KEYS } from "../src/measurement/projection/candidate-sql.js";
import { pool } from "../src/db/pool.js";
import { applyMeasurementFactCandidate } from "../src/measurement/projection/runtime.js";
import { makeCandidate } from "../src/measurement/projection/utils.js";
import { syncMeasurementRegistry } from "../src/measurement/registry.js";

interface CheckResult {
  check: string;
  accepted: boolean;
  detail?: string;
}

async function run(): Promise<void> {
  if (process.env.NODE3_ACCEPTANCE_CONFIRMED !== "true") {
    throw new Error(
      "Set NODE3_ACCEPTANCE_CONFIRMED=true to run PostgreSQL-backed NODE-3 acceptance",
    );
  }

  await syncMeasurementRegistry();
  // Actual registry restart: existing cursor rows must not change.
  const registryCursors = () => pool.query(`
    SELECT r.* FROM novelty_calculation_reconciliation r
    JOIN measurement_definition_heads h ON h.active_calculation_id=r.measurement_calculation_id
    WHERE h.measurement_key IN ('ioc.threatfox.first_seen_indicators','malware.malwarebazaar.first_seen_hashes')
    ORDER BY r.measurement_calculation_id`);
  const registryBefore=await registryCursors();
  assert.equal(registryBefore.rowCount,2);
  await syncMeasurementRegistry();
  assert.deepEqual((await registryCursors()).rows,registryBefore.rows);
  console.log("NODE8P unchanged registry activation preserves reconciliation state");
  // Switch the head to an isolated alternate calculation, then let the actual registry reactivate its registered version.
  const original = registryBefore.rows.find(row => row.measurement_calculation_id);
  assert.ok(original);
  const activationClient=await pool.connect();
  try {
    await activationClient.query("BEGIN");
    const alternate=await activationClient.query<{id:string}>(`
      INSERT INTO measurement_calculation_versions(measurement_definition_id,calculation_version,projector_key,aggregation_kind,calculation_metadata,calculation_sha256)
      SELECT measurement_definition_id,'node8p-reactivation-fixture',projector_key,aggregation_kind,calculation_metadata,calculation_sha256
      FROM measurement_calculation_versions WHERE id=$1
      ON CONFLICT (measurement_definition_id,calculation_version) DO UPDATE SET calculation_version=EXCLUDED.calculation_version RETURNING id`,[original.measurement_calculation_id]);
    const alternateId=alternate.rows[0]?.id;
    assert.ok(alternateId);
    await activationClient.query("UPDATE measurement_definition_heads SET active_calculation_id=$2 WHERE active_calculation_id=$1",[original.measurement_calculation_id,alternateId]);
    await activationClient.query("UPDATE novelty_calculation_reconciliation SET state='RUNNING',cursor_entity_type='DOMAIN',cursor_entity_key='node8p-reactivation.invalid',completed_at=NULL WHERE measurement_calculation_id=$1",[original.measurement_calculation_id]);
    await activationClient.query("COMMIT");
  } catch(error) {
    await activationClient.query("ROLLBACK");
    throw error;
  } finally { activationClient.release(); }
  // Actual registry activation must wait for an in-flight novelty transaction
  // that has pinned the active calculation heads, then reset the old cursor.
  const pinned=await pool.connect();
  let activation: Promise<PromiseSettledResult<void>[]> | undefined;
  try {
    await pinned.query("BEGIN");
    await pinned.query("SET LOCAL statement_timeout='10s'");
    await drainNoveltyOutboxTransaction(pinned,1,true);
    const pid=(await pinned.query<{pid:number}>("SELECT pg_backend_pid() AS pid")).rows[0]?.pid;
    assert.ok(pid);
    activation=Promise.allSettled([syncMeasurementRegistry()]);
    let blocked=false;
    const deadline=performance.now()+1500;
    do {
      const result=await pool.query(`SELECT 1 FROM pg_stat_activity WHERE $1::int=ANY(pg_blocking_pids(pid))
        AND query ILIKE '%INSERT INTO measurement_definition_heads%'`,[pid]);
      if(result.rowCount){blocked=true;break;}
      await delay(2);
    } while(performance.now()<deadline);
    assert.ok(blocked,"registry activation must wait for the consumer's calculation head lock");
    console.log("NODE8P_NOVELTY_REGISTRY_LOCK "+JSON.stringify({blocked,consumerRollback:true}));
  } finally {
    await pinned.query("ROLLBACK").catch(()=>{});
    pinned.release();
    if(activation){
      const [result]=await activation;
      if(result?.status==="rejected") throw result.reason;
    }
  }
  const reactivated=(await registryCursors()).rows.find(row=>row.measurement_calculation_id===original.measurement_calculation_id);
  assert.ok(reactivated);
  assert.equal(reactivated.state,"PENDING");
  assert.equal(reactivated.cursor_entity_type,null);
  assert.equal(reactivated.cursor_entity_key,null);
  assert.equal(BigInt(reactivated.activation_generation),BigInt(original.activation_generation)+1n);
  console.log("NODE8P registry reactivation resets cursor and increments generation");



  const source = await pool.query<{ id: string }>(
    `SELECT id FROM source_definitions WHERE source_key='TEST_SYNTHETIC'`,
  );
  const sourceDefinitionId = source.rows[0]?.id;
  if (!sourceDefinitionId) {
    throw new Error("TEST_SYNTHETIC source definition is required for NODE-3 acceptance");
  }

  const measurement = await pool.query<{ active_calculation_id: string }>(
    `SELECT active_calculation_id
     FROM measurement_definition_heads
     WHERE measurement_key='internal.synthetic.events'`,
  );
  const calculationId = measurement.rows[0]?.active_calculation_id;
  if (!calculationId) {
    throw new Error("internal.synthetic.events must be synchronized before acceptance");
  }

  // Actual concurrent consumers: hold unrelated pending events out of both claim sets.
  // Committed synthetic obsolete revisions remain as acknowledged fixtures in the disposable CI database.
  const guard = await pool.connect();
  const workerA = await pool.connect();
  const workerB = await pool.connect();
  try {
    await guard.query("BEGIN");
    await guard.query("SET LOCAL statement_timeout='30s'");
    await guard.query("SELECT entity_history_revision_id FROM entity_novelty_outbox WHERE processed_at IS NULL FOR UPDATE");
    await workerA.query("BEGIN");
    const fixtures=await workerA.query<{id:string}>(`
      INSERT INTO entity_history_revisions(entity_key,entity_type,revision_number,first_seen_time,last_seen_time,
        first_source_definition_id,last_source_definition_id,observation_count,source_count,revision_acquisition_basis,input_fingerprint)
      SELECT 'node8p-concurrent-'||gen_random_uuid()::text||'.invalid','DOMAIN',1,now(),now(),$1,$1,1,1,'LIVE_INCREMENTAL',repeat('c',64)
      FROM generate_series(1,2) RETURNING id`,[sourceDefinitionId]);
    const fixtureIds=fixtures.rows.map(row=>row.id);
    assert.equal(fixtureIds.length,2);
    await workerA.query("INSERT INTO entity_novelty_outbox(entity_history_revision_id) SELECT unnest($1::uuid[]) ON CONFLICT (entity_history_revision_id) DO UPDATE SET processed_at=NULL",[fixtureIds]);
    await workerA.query("COMMIT");

    // Exercise SKIP LOCKED and rollback on a committed fixture even on a fresh database.
    const claim = (client: typeof workerA) => client.query(`
      SELECT 1 FROM entity_novelty_outbox
      WHERE entity_history_revision_id=$1 AND processed_at IS NULL FOR UPDATE SKIP LOCKED`, [fixtureIds[0]]);
    await workerA.query("BEGIN");
    await workerB.query("BEGIN");
    assert.equal((await claim(workerA)).rowCount, 1);
    assert.equal((await claim(workerB)).rowCount, 0);
    await workerA.query("ROLLBACK");
    assert.equal((await claim(workerB)).rowCount, 1);
    await workerB.query("ROLLBACK");
    console.log("NODE8P novelty concurrent row claim accepted");

    await workerA.query("BEGIN");
    await workerB.query("BEGIN");
    for(const worker of [workerA,workerB]){
      await worker.query("SET LOCAL statement_timeout='10s'");
      await worker.query("SET LOCAL lock_timeout='2s'");
    }
    const start=performance.now();
    const counts=await Promise.allSettled([drainNoveltyOutboxTransaction(workerA,1),drainNoveltyOutboxTransaction(workerB,1)]);
    assert.deepEqual(counts,[{status:"fulfilled",value:1},{status:"fulfilled",value:1}]);
    // Both transactions must finish their work before either commits.
    await Promise.all([workerA.query("COMMIT"),workerB.query("COMMIT")]);
    const elapsedMs=performance.now()-start;
    assert.equal((await workerA.query("SELECT 1 FROM entity_novelty_outbox WHERE entity_history_revision_id=ANY($1::uuid[]) AND processed_at IS NOT NULL",[fixtureIds])).rowCount,2);
    assert.equal((await workerA.query("SELECT 1 FROM entity_history_measurement_receipts WHERE entity_history_revision_id=ANY($1::uuid[])",[fixtureIds])).rowCount,0);
    await workerA.query("BEGIN");
    assert.equal(await drainNoveltyOutboxTransaction(workerA,1),0);
    await workerA.query("ROLLBACK");
    console.log("NODE8P_NOVELTY_CONCURRENT "+JSON.stringify({workers:2,batch:1,processed:2,elapsedMs,scope:"obsolete-events-commit"}));
  } finally {
    for(const connection of [workerA,workerB,guard]){
      await connection.query("ROLLBACK").catch(()=>{});
      connection.release();
    }
  }

  await testConcurrentNoveltyFacts();

  const client = await pool.connect();
  const checks: CheckResult[] = [
    { check: "novelty-concurrent-skip-locked-rollback", accepted: true },
    { check: "novelty-concurrent-fact-lock-and-bucket-lifecycle", accepted: true },
  ];
  try {
    await client.query("BEGIN");
    // Real migrated-schema historical replay, with rollback/restart and
    // exact legacy residual probes. No fixture rows survive this savepoint.
    await client.query("SAVEPOINT node8p_4d_real_replay");
    await client.query("UPDATE source_definitions SET enabled=true WHERE id=$1",[sourceDefinitionId]);
    const checkpoints=async()=> (await client.query("SELECT md5(COALESCE(string_agg(to_jsonb(c)::text,'' ORDER BY source_definition_id),'')) AS digest FROM source_checkpoints c")).rows[0];
    const checkpointBefore=await checkpoints();
    for(const target of ["canonical","raw","coverage"] as const){
      await client.query("SAVEPOINT node8p_4d_restart");
      const first=await replayMeasurementBacklogPage(client,target,initialBacklogCursor(),1);
      await client.query("ROLLBACK TO SAVEPOINT node8p_4d_restart");
      const restarted=await replayMeasurementBacklogPage(client,target,initialBacklogCursor(),1);
      assert.deepEqual(restarted,first,"Replay rollback must restore identical work");
      await client.query("ROLLBACK TO SAVEPOINT node8p_4d_restart");
      await client.query("RELEASE SAVEPOINT node8p_4d_restart");
      let cursor=initialBacklogCursor(),inspected=0,enqueued=0;
      for(let page=0;page<1000&&!cursor.complete;page++){
        const result=await replayMeasurementBacklogPage(client,target,cursor,100);
        assert.ok(result.inspected<=100);
        cursor=result.cursor;inspected+=result.inspected;enqueued+=result.enqueued;
      }
      assert.equal(cursor.complete,true);
      console.log("NODE8P_BACKLOG_REAL_REPLAY "+JSON.stringify({target,inspected,enqueued,rollbackRestart:true}));
    }
    assert.equal((await client.query(LEGACY_CANONICAL_SELECT,[1])).rowCount,0);
    assert.equal((await client.query(LEGACY_RAW_SELECT,[[...RAW_MEASUREMENT_KEYS],1])).rowCount,0);
    assert.equal(await discoverCoverageJobsTransaction(client,1),0);
    assert.deepEqual(await checkpoints(),checkpointBefore);
    await client.query("ROLLBACK TO SAVEPOINT node8p_4d_real_replay");
    await client.query("RELEASE SAVEPOINT node8p_4d_real_replay");
    checks.push({check:"node8p-4d-real-replay-legacy-residual-checkpoint-rollback",accepted:true});
    // Coverage uses one durable job identity per terminal run, including a
    // reopened run that becomes terminal again before the initial handoff.
    await client.query("SAVEPOINT node8p_coverage_handoff");
    await client.query("UPDATE coverage_run_outbox SET processed_at=GREATEST(clock_timestamp(),created_at) WHERE processed_at IS NULL");
    const insertTerminal=await client.query<{id:string}>(`
      INSERT INTO collection_runs(source_definition_id,trigger,purpose,state,idempotency_key,finished_at)
      VALUES ($1,'TEST','LIVE_INCREMENTAL','SUCCEEDED','node8p-coverage-direct-terminal',now()) RETURNING id`,[sourceDefinitionId]);
    const directId=insertTerminal.rows[0]?.id;
    assert.ok(directId);
    const insertQueued=await client.query<{id:string}>(`
      INSERT INTO collection_runs(source_definition_id,trigger,purpose,state,idempotency_key)
      VALUES ($1,'TEST','LIVE_INCREMENTAL','QUEUED','node8p-coverage-reopened-terminal') RETURNING id`,[sourceDefinitionId]);
    const reopenedId=insertQueued.rows[0]?.id;
    assert.ok(reopenedId);
    assert.equal((await client.query("SELECT 1 FROM coverage_run_outbox WHERE collection_run_id=$1",[reopenedId])).rowCount,0);
    await client.query("UPDATE collection_runs SET state='FAILED',finished_at=now() WHERE id=$1",[reopenedId]);
    await client.query("UPDATE collection_runs SET state='RUNNING',finished_at=NULL WHERE id=$1",[reopenedId]);
    assert.deepEqual(await drainCoverageOutboxTransaction(client,2),{processed:1,enqueued:1});
    assert.equal((await client.query("SELECT 1 FROM coverage_run_outbox WHERE collection_run_id=$1 AND processed_at IS NULL",[reopenedId])).rowCount,1);
    assert.equal((await client.query("SELECT 1 FROM coverage_reconciliation_jobs WHERE collection_run_id=$1",[reopenedId])).rowCount,0);
    await client.query("UPDATE collection_runs SET state='PARTIAL',finished_at=now() WHERE id=$1",[reopenedId]);
    await client.query("SAVEPOINT node8p_coverage_consume");
    assert.deepEqual(await drainCoverageOutboxTransaction(client,2),{processed:1,enqueued:1});
    await client.query("ROLLBACK TO SAVEPOINT node8p_coverage_consume");
    assert.equal((await client.query("SELECT 1 FROM coverage_reconciliation_jobs WHERE collection_run_id=$1",[reopenedId])).rowCount,0);
    assert.deepEqual(await drainCoverageOutboxTransaction(client,2),{processed:1,enqueued:1});
    assert.deepEqual(await drainCoverageOutboxTransaction(client,2),{processed:0,enqueued:0});
    assert.equal((await client.query("SELECT 1 FROM coverage_reconciliation_jobs WHERE collection_run_id=ANY($1::uuid[]) AND source_definition_id=$2",[[directId,reopenedId],sourceDefinitionId])).rowCount,2);
    assert.equal((await client.query("SELECT 1 FROM coverage_run_outbox WHERE collection_run_id=ANY($1::uuid[]) AND processed_at IS NOT NULL",[[directId,reopenedId]])).rowCount,2);
    // Match the existing legacy identity: do not create a duplicate job on a
    // later state change. Re-evaluation of completed jobs is a separate policy.
    await client.query("UPDATE collection_runs SET state='RUNNING',finished_at=NULL WHERE id=$1",[reopenedId]);
    await client.query("UPDATE collection_runs SET state='SUCCEEDED',finished_at=now() WHERE id=$1",[reopenedId]);
    assert.deepEqual(await drainCoverageOutboxTransaction(client,2),{processed:0,enqueued:0});
    await client.query("ROLLBACK TO SAVEPOINT node8p_coverage_handoff");
    await client.query("RELEASE SAVEPOINT node8p_coverage_handoff");
    checks.push({check:"coverage-terminal-insert-reopen-before-claim-rollback-identity",accepted:true});
    const inputs = await client.query<{id: string}>(
      "SELECT id FROM canonical_evidence_records WHERE source_definition_id=$1 ORDER BY id LIMIT 250",
      [sourceDefinitionId]);
    const ids = inputs.rows.map(row => row.id);
    assert.ok(ids.length > 0, "canonical parity requires NODE2A fixtures");
    await client.query("UPDATE source_definitions SET enabled=true WHERE id=$1", [sourceDefinitionId]);
    const scopedLegacy = LEGACY_CANONICAL_SELECT.replace("WHERE source.enabled = true", "WHERE canonical.id=ANY($2::uuid[]) AND source.enabled = true");
    const expected = await client.query(`SELECT * FROM (${scopedLegacy}) AS candidates(calculation_id,target_kind,canonical_id,source_id,projector_key,state)`, [5000,ids]);
    assert.ok(expected.rowCount, "parity fixture must contain eligible missing jobs");
    const count = await enqueueCanonicalIdentities((sql, values) => client.query(sql, values), ids);
    assert.equal(count, expected.rowCount);
    const actual = await client.query(
      `SELECT measurement_calculation_id AS calculation_id,target_kind,canonical_record_id AS canonical_id,
       source_definition_id AS source_id,projector_key,state FROM measurement_projection_jobs
       WHERE canonical_record_id=ANY($1::uuid[])`, [ids]);
    const key = (row: Record<string, unknown>) => JSON.stringify([row.calculation_id,row.target_kind,row.canonical_id,row.source_id,row.projector_key,row.state]);
    const actualKeys = new Set(actual.rows.map(key));
    assert.ok(expected.rows.every(row => actualKeys.has(key(row))), "legacy job identity parity");
    assert.equal(await enqueueCanonicalIdentities((sql, values) => client.query(sql, values), ids), 0);
    checks.push({check:"incremental-canonical-legacy-parity-and-replay",accepted:true});
    await client.query("SAVEPOINT node8p_calculation_version");
    const next = await client.query<{id:string}>(
      `INSERT INTO measurement_calculation_versions(measurement_definition_id,calculation_version,projector_key,aggregation_kind,calculation_metadata,calculation_sha256)
       SELECT measurement_definition_id,'node8p-acceptance-v2',projector_key,aggregation_kind,calculation_metadata,repeat('a',64)
       FROM measurement_calculation_versions WHERE id=$1 RETURNING id`, [calculationId]);
    const nextId = next.rows[0]?.id;
    assert.ok(nextId);
    await client.query("UPDATE measurement_definition_heads SET active_calculation_id=$1 WHERE measurement_key='internal.synthetic.events'", [nextId]);
    const versionCandidates = await client.query(`SELECT * FROM (${scopedLegacy}) AS candidates(calculation_id,target_kind,canonical_id,source_id,projector_key,state)`, [5000,ids]);
    assert.ok(versionCandidates.rows.some(row => row.calculation_id === nextId), "new calculation must rediscover historical identities");
    assert.equal(await enqueueCanonicalIdentities((sql, values) => client.query(sql, values), ids), versionCandidates.rowCount);
    assert.equal(await enqueueCanonicalIdentities((sql, values) => client.query(sql, values), ids), 0);
    await client.query("ROLLBACK TO SAVEPOINT node8p_calculation_version");
    await client.query("RELEASE SAVEPOINT node8p_calculation_version");
    checks.push({check:"incremental-canonical-calculation-version-replay",accepted:true});
    const rawInputs = await client.query<{id:string;source_key:string}>(
      `SELECT raw.id,source.source_key FROM source_definitions source
       CROSS JOIN LATERAL (SELECT id FROM raw_source_records WHERE source_definition_id=source.id ORDER BY id LIMIT 100) raw
       WHERE EXISTS (SELECT 1 FROM measurement_definition_heads h JOIN measurement_definitions d ON d.id=h.active_definition_id
         WHERE d.measurement_key=ANY($1::text[]) AND d.source_scope ? source.source_key)`, [[...RAW_MEASUREMENT_KEYS]]);
    assert.equal(new Set(rawInputs.rows.map(row => row.source_key)).size, 2, "RAW parity requires KEV and EPSS fixtures");
    const rawIds = rawInputs.rows.map(row => row.id);
    await client.query("SAVEPOINT node8p_raw_parity");
    const rawVersions = await client.query<{id:string;measurement_definition_id:string}>(
      `INSERT INTO measurement_calculation_versions(measurement_definition_id,calculation_version,projector_key,aggregation_kind,calculation_metadata,calculation_sha256)
       SELECT c.measurement_definition_id,'node8p-raw-acceptance-v2',c.projector_key,c.aggregation_kind,c.calculation_metadata,repeat('b',64)
       FROM measurement_definition_heads h JOIN measurement_calculation_versions c ON c.id=h.active_calculation_id
       WHERE h.measurement_key=ANY($1::text[]) RETURNING id,measurement_definition_id`, [[...RAW_MEASUREMENT_KEYS]]);
    assert.equal(rawVersions.rowCount,RAW_MEASUREMENT_KEYS.length);
    for (const version of rawVersions.rows) {
      await client.query("UPDATE measurement_definition_heads SET active_calculation_id=$1 WHERE active_definition_id=$2",[version.id,version.measurement_definition_id]);
    }
    await client.query("UPDATE source_definitions SET enabled=true WHERE id IN (SELECT source_definition_id FROM raw_source_records WHERE id=ANY($1::uuid[]))",[rawIds]);

    const scopedRaw = LEGACY_RAW_SELECT.replace("WHERE source.enabled = true", "WHERE raw.id=ANY($3::uuid[]) AND source.enabled = true");
    const rawExpected = await client.query(`SELECT * FROM (${scopedRaw}) AS candidates(calculation_id,target_kind,raw_id,source_id,projector_key,state)`, [[...RAW_MEASUREMENT_KEYS],5000,rawIds]);
    assert.ok(rawExpected.rowCount, "RAW parity requires missing jobs");
    assert.equal(new Set(rawExpected.rows.map(row => row.source_id)).size,2,"both providers must produce candidates");
    await client.query("INSERT INTO raw_measurement_outbox(raw_record_id) SELECT unnest($1::uuid[]) ON CONFLICT DO NOTHING",[rawIds]);
    const pendingBefore = await client.query<{raw_record_id:string}>("SELECT raw_record_id FROM raw_measurement_outbox WHERE raw_record_id=ANY($1::uuid[]) AND processed_at IS NULL",[rawIds]);
    assert.ok(pendingBefore.rows.length > 0);
    const pendingIds = pendingBefore.rows.map(row=>row.raw_record_id);
    await client.query("SAVEPOINT node8p_raw_atomicity");
    // Isolate pending candidates inside the rolled-back acceptance transaction.
    await client.query("UPDATE raw_measurement_outbox SET processed_at=GREATEST(clock_timestamp(),created_at) WHERE processed_at IS NULL AND NOT(raw_record_id=ANY($1::uuid[]))",[pendingIds]);
    await client.query("UPDATE raw_measurement_outbox SET processed_at=NULL WHERE raw_record_id=ANY($1::uuid[])",[rawIds]);
    const drained = await drainRawOutboxTransaction(client,250);
    assert.equal(drained.processed,rawIds.length);
    assert.equal(drained.enqueued,rawExpected.rowCount);
    const acknowledged = await client.query("SELECT raw_record_id FROM raw_measurement_outbox WHERE raw_record_id=ANY($1::uuid[]) AND processed_at IS NOT NULL",[rawIds]);
    assert.equal(acknowledged.rowCount,rawIds.length);
    await assert.rejects(client.query("SELECT 1/0"));
    await client.query("ROLLBACK TO SAVEPOINT node8p_raw_atomicity");
    await client.query("RELEASE SAVEPOINT node8p_raw_atomicity");
    const afterFailure = await client.query(`SELECT * FROM (${scopedRaw}) AS candidates(calculation_id,target_kind,raw_id,source_id,projector_key,state)`, [[...RAW_MEASUREMENT_KEYS],5000,rawIds]);
    assert.equal(afterFailure.rowCount,rawExpected.rowCount,"failed acknowledgement must roll back projection jobs");
    const pendingAfter = await client.query("SELECT raw_record_id FROM raw_measurement_outbox WHERE raw_record_id=ANY($1::uuid[]) AND processed_at IS NULL",[pendingIds]);
    assert.equal(pendingAfter.rowCount,pendingIds.length,"failed transaction must restore every pending acknowledgement");
    checks.push({check:"incremental-raw-job-ack-rollback",accepted:true});
    assert.equal(await enqueueRawIdentities((sql, values) => client.query(sql, values), rawIds), rawExpected.rowCount);
    const rawActual = await client.query(`SELECT measurement_calculation_id AS calculation_id,target_kind,raw_record_id AS raw_id,source_definition_id AS source_id,projector_key,state FROM measurement_projection_jobs WHERE raw_record_id=ANY($1::uuid[])`, [rawIds]);
    const rawKey = (row:Record<string,unknown>) => JSON.stringify([row.calculation_id,row.target_kind,row.raw_id,row.source_id,row.projector_key,row.state]);
    const rawKeys = new Set(rawActual.rows.map(rawKey));
    assert.ok(rawExpected.rows.every(row => rawKeys.has(rawKey(row))));
    assert.equal(await enqueueRawIdentities((sql, values) => client.query(sql, values), rawIds),0);
    await client.query("ROLLBACK TO SAVEPOINT node8p_raw_parity");
    await client.query("RELEASE SAVEPOINT node8p_raw_parity");
    checks.push({check:"incremental-raw-legacy-parity-and-replay",accepted:true});




    // Deterministic obsolete revision: immutable fixture with no current head.
    await client.query("SAVEPOINT node8p_novelty");
    const obsolete = await client.query<{id:string}>(`
      INSERT INTO entity_history_revisions(
        entity_key,entity_type,revision_number,first_seen_time,last_seen_time,
        first_source_definition_id,last_source_definition_id,observation_count,
        source_count,revision_acquisition_basis,input_fingerprint)
      VALUES ('node8p-novelty-obsolete.invalid','DOMAIN',1,now(),now(),
        $1,$1,1,1,'LIVE_INCREMENTAL',repeat('c',64)) RETURNING id`, [sourceDefinitionId]);
    const id = obsolete.rows[0]?.id;
    assert.ok(id, "deterministic obsolete fixture required");
      await client.query("UPDATE entity_novelty_outbox SET processed_at=GREATEST(clock_timestamp(),created_at) WHERE processed_at IS NULL");
      await client.query(`INSERT INTO entity_novelty_outbox(entity_history_revision_id) VALUES ($1)
        ON CONFLICT (entity_history_revision_id) DO UPDATE SET processed_at=NULL`, [id]);
      await client.query("SAVEPOINT node8p_novelty_drain");
      assert.equal(await drainNoveltyOutboxTransaction(client, 1), 1);
      assert.equal(await drainNoveltyOutboxTransaction(client, 1), 0);
      await assert.rejects(client.query("SELECT 1/0"));
      await client.query("ROLLBACK TO SAVEPOINT node8p_novelty_drain");
      const pending = await client.query("SELECT 1 FROM entity_novelty_outbox WHERE entity_history_revision_id=$1 AND processed_at IS NULL", [id]);
      assert.equal(pending.rowCount, 1);
      assert.equal(await drainNoveltyOutboxTransaction(client, 1), 1);
      checks.push({check:"novelty-obsolete-replay-ack-rollback",accepted:true});
    await client.query("ROLLBACK TO SAVEPOINT node8p_novelty");
    await client.query("RELEASE SAVEPOINT node8p_novelty");
    await assert.rejects(drainNoveltyOutboxTransaction(client, 0), /Invalid novelty/);
    await assert.rejects(drainNoveltyOutboxTransaction(client, 101), /Invalid novelty/);
    checks.push({check:"novelty-batch-boundaries",accepted:true});

    await client.query("SAVEPOINT node8p_novelty_fact");
    const noveltySource = await client.query<{id:string}>("SELECT id FROM source_definitions WHERE source_key='THREATFOX'");
    const ns = noveltySource.rows[0]?.id;
    assert.ok(ns, "ThreatFox fixture source required");
    const calc = await client.query<{active_calculation_id:string}>("SELECT active_calculation_id FROM measurement_definition_heads WHERE measurement_key='ioc.threatfox.first_seen_indicators'");
    const nc = calc.rows[0]?.active_calculation_id;
    assert.ok(nc, "ThreatFox novelty calculation required");
    const revision = await client.query<{id:string}>(`
      INSERT INTO entity_history_revisions(entity_key,entity_type,revision_number,first_seen_time,last_seen_time,
        first_source_definition_id,last_source_definition_id,observation_count,source_count,revision_acquisition_basis,input_fingerprint)
      VALUES ('node8p-novelty-atomicity.invalid','DOMAIN',1,now(),now(),$1,$1,1,1,'LIVE_INCREMENTAL',repeat('d',64)) RETURNING id`,[ns]);
    const nid = revision.rows[0]?.id;
    assert.ok(nid);
    await client.query(`INSERT INTO entity_history_heads(entity_key,entity_type,current_revision_id,first_seen_time,first_seen_date,last_seen_time,last_seen_date,first_source_definition_id,last_source_definition_id,observation_count,source_count,revision_acquisition_basis)
      SELECT entity_key,entity_type,id,first_seen_time,first_seen_date,last_seen_time,last_seen_date,first_source_definition_id,last_source_definition_id,observation_count,source_count,revision_acquisition_basis FROM entity_history_revisions WHERE id=$1`,[nid]);
    await client.query("UPDATE entity_novelty_outbox SET processed_at=GREATEST(clock_timestamp(),created_at) WHERE processed_at IS NULL");
    await client.query("INSERT INTO entity_novelty_outbox(entity_history_revision_id) VALUES ($1) ON CONFLICT (entity_history_revision_id) DO UPDATE SET processed_at=NULL",[nid]);
    // A missing active calculation must not starve later claimable events.
    await client.query("SAVEPOINT node8p_novelty_missing_calculation");
    const unavailable=await client.query("DELETE FROM measurement_definition_heads WHERE measurement_key='ioc.threatfox.first_seen_indicators'");
    assert.equal(unavailable.rowCount,1);
    const fairnessObsolete=await client.query<{id:string}>(`
      INSERT INTO entity_history_revisions(entity_key,entity_type,revision_number,first_seen_time,last_seen_time,
        first_source_definition_id,last_source_definition_id,observation_count,source_count,revision_acquisition_basis,input_fingerprint)
      VALUES ('node8p-fairness-obsolete.invalid','DOMAIN',1,now(),now(),$1,$1,1,1,'LIVE_INCREMENTAL',repeat('c',64)) RETURNING id`,[ns]);
    const fairnessObsoleteId=fairnessObsolete.rows[0]?.id;
    assert.ok(fairnessObsoleteId);
    await client.query("INSERT INTO entity_novelty_outbox(entity_history_revision_id,created_at) VALUES ($1,now()+interval '1 second') ON CONFLICT (entity_history_revision_id) DO UPDATE SET processed_at=NULL",[fairnessObsoleteId]);
    assert.equal(await drainNoveltyOutboxTransaction(client,1),1);
    assert.equal((await client.query("SELECT 1 FROM entity_novelty_outbox WHERE entity_history_revision_id=$1 AND processed_at IS NOT NULL",[fairnessObsoleteId])).rowCount,1);
    assert.equal((await client.query("SELECT 1 FROM entity_novelty_outbox WHERE entity_history_revision_id=$1 AND processed_at IS NULL",[nid])).rowCount,1);
    assert.equal((await client.query("SELECT 1 FROM entity_history_measurement_receipts WHERE entity_history_revision_id=$1",[nid])).rowCount,0);
    assert.equal(await drainNoveltyOutboxTransaction(client,1),0);
    await client.query("ROLLBACK TO SAVEPOINT node8p_novelty_missing_calculation");
    await client.query("RELEASE SAVEPOINT node8p_novelty_missing_calculation");
    checks.push({check:"novelty-missing-calculation-no-starvation",accepted:true});
    await client.query("SAVEPOINT node8p_novelty_fact_drain");
    assert.equal(await drainNoveltyOutboxTransaction(client,1),1);
    const receiptCount = () => client.query("SELECT 1 FROM entity_history_measurement_receipts WHERE entity_history_revision_id=$1 AND measurement_calculation_id=$2",[nid,nc]);
    const inputCount = () => client.query("SELECT 1 FROM measurement_fact_inputs WHERE entity_history_revision_id=$1",[nid]);
    assert.equal((await receiptCount()).rowCount,1);
    assert.equal((await inputCount()).rowCount,1);
    await assert.rejects(client.query("SELECT 1/0"));
    await client.query("ROLLBACK TO SAVEPOINT node8p_novelty_fact_drain");
    assert.equal((await receiptCount()).rowCount,0);
    assert.equal((await inputCount()).rowCount,0);
    assert.equal((await client.query("SELECT 1 FROM entity_novelty_outbox WHERE entity_history_revision_id=$1 AND processed_at IS NULL",[nid])).rowCount,1);
    assert.equal(await drainNoveltyOutboxTransaction(client,1),1);
    assert.equal(await drainNoveltyOutboxTransaction(client,1),0);
    assert.equal((await receiptCount()).rowCount,1);
    // Measure the actual consumer against migrated tables, restoring identical inputs each round.
    const noveltyRuntimeSamples: {pendingMs:number; emptyMs:number}[] = [];
    for (let round=0; round<5; round++) {
      await client.query("ROLLBACK TO SAVEPOINT node8p_novelty_fact_drain");
      const start=performance.now();
      assert.equal(await drainNoveltyOutboxTransaction(client,1),1);
      const pendingMs=performance.now()-start;
      assert.equal((await receiptCount()).rowCount,1);
      assert.equal((await inputCount()).rowCount,1);
      assert.equal((await client.query("SELECT 1 FROM entity_novelty_outbox WHERE entity_history_revision_id=$1 AND processed_at IS NOT NULL",[nid])).rowCount,1);
      const emptyStart=performance.now();
      assert.equal(await drainNoveltyOutboxTransaction(client,1),0);
      noveltyRuntimeSamples.push({pendingMs,emptyMs:performance.now()-emptyStart});
    }
    console.log("NODE8P_NOVELTY_RUNTIME "+JSON.stringify({batch:1,scope:"migrated-schema-savepoint",samples:noveltyRuntimeSamples}));
    checks.push({check:"novelty-runtime-timing-receipt-input-ack",accepted:true});
    // Batch scaling uses real migrated tables and the actual consumer, not a mock selector.
    await client.query("ROLLBACK TO SAVEPOINT node8p_novelty_fact_drain");
    await client.query("SAVEPOINT node8p_novelty_scaling");
    await client.query("UPDATE entity_novelty_outbox SET processed_at=GREATEST(clock_timestamp(),created_at) WHERE processed_at IS NULL");
    const scaling = await client.query<{id:string}>(`
      INSERT INTO entity_history_revisions(entity_key,entity_type,revision_number,first_seen_time,last_seen_time,
        first_source_definition_id,last_source_definition_id,observation_count,source_count,revision_acquisition_basis,input_fingerprint)
      SELECT 'node8p-scaling-'||n||'.invalid','DOMAIN',1,now(),now(),$1,$1,1,1,'LIVE_INCREMENTAL',repeat('f',64)
      FROM generate_series(1,100) n RETURNING id`,[ns]);
    const scalingIds=scaling.rows.map(row=>row.id);
    assert.equal(scalingIds.length,100);
    await client.query(`INSERT INTO entity_history_heads(entity_key,entity_type,current_revision_id,first_seen_time,first_seen_date,last_seen_time,last_seen_date,first_source_definition_id,last_source_definition_id,observation_count,source_count,revision_acquisition_basis)
      SELECT entity_key,entity_type,id,first_seen_time,first_seen_date,last_seen_time,last_seen_date,first_source_definition_id,last_source_definition_id,observation_count,source_count,revision_acquisition_basis FROM entity_history_revisions WHERE id=ANY($1::uuid[])`,[scalingIds]);
    await client.query("UPDATE entity_novelty_outbox SET processed_at=GREATEST(clock_timestamp(),created_at) WHERE entity_history_revision_id=ANY($1::uuid[])",[scalingIds]);
    for (const batch of [1,10,25,50,100]) {
      const ids=scalingIds.slice(0,batch);
      const samples:number[]=[];
      await client.query("SAVEPOINT node8p_scaling_batch");
      for(let round=0;round<5;round++){
        await client.query("ROLLBACK TO SAVEPOINT node8p_scaling_batch");
        await client.query("INSERT INTO entity_novelty_outbox(entity_history_revision_id) SELECT unnest($1::uuid[]) ON CONFLICT (entity_history_revision_id) DO UPDATE SET processed_at=NULL",[ids]);
        const start=performance.now();
        assert.equal(await drainNoveltyOutboxTransaction(client,batch),batch);
        samples.push(performance.now()-start);
        assert.equal((await client.query("SELECT 1 FROM entity_history_measurement_receipts WHERE entity_history_revision_id=ANY($1::uuid[]) AND measurement_calculation_id=$2",[ids,nc])).rowCount,batch);
        assert.equal((await client.query("SELECT 1 FROM measurement_fact_inputs WHERE entity_history_revision_id=ANY($1::uuid[])",[ids])).rowCount,batch);
        assert.equal((await client.query("SELECT 1 FROM entity_novelty_outbox WHERE entity_history_revision_id=ANY($1::uuid[]) AND processed_at IS NOT NULL",[ids])).rowCount,batch);
        assert.equal(await drainNoveltyOutboxTransaction(client,batch),0);
      }
      console.log("NODE8P_NOVELTY_SCALING "+JSON.stringify({batch,scope:"migrated-schema-savepoint",samples}));
      await client.query("ROLLBACK TO SAVEPOINT node8p_scaling_batch");
      await client.query("RELEASE SAVEPOINT node8p_scaling_batch");
    }
    await client.query("ROLLBACK TO SAVEPOINT node8p_novelty_scaling");
    await client.query("RELEASE SAVEPOINT node8p_novelty_scaling");
    checks.push({check:"novelty-runtime-batch-scaling",accepted:true});
    // Reuse the deterministic history fixture; isolate cursor selection in this rolled-back transaction.
    await client.query("ROLLBACK TO SAVEPOINT node8p_novelty_fact_drain");
    const crossType=await client.query<{id:string}>(`
      INSERT INTO entity_history_revisions(entity_key,entity_type,revision_number,first_seen_time,last_seen_time,
        first_source_definition_id,last_source_definition_id,observation_count,source_count,revision_acquisition_basis,input_fingerprint)
      SELECT v.entity_key,v.entity_type,1,now(),now(),$1,$1,1,1,'LIVE_INCREMENTAL',repeat('c',64)
      FROM (VALUES ('sha256:'||repeat('c',64),'HASH'),('192.0.2.250','IP'),('https://node8p-keyset.invalid/','URL')) v(entity_key,entity_type)
      RETURNING id`,[ns]);
    const crossTypeIds=crossType.rows.map(row=>row.id);
    assert.equal(crossTypeIds.length,3);
    await client.query(`INSERT INTO entity_history_heads(entity_key,entity_type,current_revision_id,first_seen_time,first_seen_date,last_seen_time,last_seen_date,first_source_definition_id,last_source_definition_id,observation_count,source_count,revision_acquisition_basis)
      SELECT entity_key,entity_type,id,first_seen_time,first_seen_date,last_seen_time,last_seen_date,first_source_definition_id,last_source_definition_id,observation_count,source_count,revision_acquisition_basis FROM entity_history_revisions WHERE id=ANY($1::uuid[])`,[crossTypeIds]);
    await client.query("UPDATE entity_novelty_outbox SET processed_at=GREATEST(clock_timestamp(),created_at) WHERE entity_history_revision_id=ANY($1::uuid[])",[crossTypeIds]);
    // Same durable history, three discovery variants: compare exact fact
    // identity/value/revision provenance, receipts and dirty-bucket state.
    const parityIds=[nid,...crossTypeIds];
    const paritySnapshot=async()=>({
      facts:(await client.query(`SELECT i.entity_history_revision_id,i.input_role,f.measurement_calculation_id,f.fact_key,
        f.revision_number,f.fact_state,f.source_definition_id,f.fact_kind,f.event_time,f.event_date,f.time_precision,f.numeric_value,
        f.entity_key,f.entity_type,f.dimensions,f.acquisition_basis,f.source_model_version,f.input_fingerprint,
        (h.current_fact_id=f.id) AS current
        FROM measurement_fact_inputs i JOIN measurement_facts f ON f.id=i.measurement_fact_id
        JOIN measurement_fact_heads h ON h.measurement_calculation_id=f.measurement_calculation_id AND h.fact_key=f.fact_key
        WHERE i.entity_history_revision_id=ANY($1::uuid[]) ORDER BY i.entity_history_revision_id,f.measurement_calculation_id,f.fact_key,f.revision_number`,[parityIds])).rows,
      receipts:(await client.query("SELECT entity_history_revision_id,measurement_calculation_id FROM entity_history_measurement_receipts WHERE entity_history_revision_id=ANY($1::uuid[]) ORDER BY entity_history_revision_id,measurement_calculation_id",[parityIds])).rows,
      buckets:(await client.query(`SELECT measurement_calculation_id,granularity,bucket_start,bucket_end,scope_key,dirty_revision,dirty_reasons
        FROM measurement_dirty_buckets WHERE measurement_calculation_id=$1 ORDER BY granularity,bucket_start,scope_key`,[nc])).rows
    });
    let noveltyExpected:Awaited<ReturnType<typeof paritySnapshot>>|undefined;
    for(const mode of ["legacy","dual","incremental-replay"] as const){
      await client.query("SAVEPOINT node8p_novelty_4d_parity");
      try{
        const started=performance.now();
        if(mode!=="legacy"){
          assert.equal(await drainNoveltyOutboxTransaction(client,100,true),1);
          await client.query("UPDATE novelty_calculation_reconciliation SET state='COMPLETE',completed_at=now()");
          await client.query("UPDATE novelty_calculation_reconciliation SET state='PENDING',completed_at=NULL,cursor_entity_type=NULL,cursor_entity_key=NULL WHERE measurement_calculation_id=$1",[nc]);
          for(let batch=0;batch<100;batch++){
            if(await reconcileNoveltyCalculationTransaction(client,100)===0)break;
            assert.ok(batch<99,"Novelty reconciliation must converge");
          }
        }
        if(mode!=="incremental-replay"){
          for(let batch=0;batch<100;batch++){
            if(await syncNoveltyFactsAcceptanceTransaction(client,100)===0)break;
            assert.ok(batch<99,"Legacy novelty discovery must converge");
          }
        }
        const elapsedMs=performance.now()-started;
        const snapshot=await paritySnapshot();
        assert.equal(snapshot.receipts.length,parityIds.length);
        assert.equal(snapshot.facts.length,parityIds.length);
        if(noveltyExpected)assert.deepEqual(snapshot,noveltyExpected);
        else noveltyExpected=snapshot;
        console.log("NODE8P_BACKLOG_NOVELTY_PARITY "+JSON.stringify({mode,elapsedMs,facts:snapshot.facts.length,receipts:snapshot.receipts.length,buckets:snapshot.buckets.length,scope:"actual-migrated-savepoint"}));
      }finally{
        await client.query("ROLLBACK TO SAVEPOINT node8p_novelty_4d_parity");
        await client.query("RELEASE SAVEPOINT node8p_novelty_4d_parity");
      }
    }
    checks.push({check:"node8p-4d-novelty-exact-fact-receipt-dirty-parity",accepted:true});
    await client.query("UPDATE novelty_calculation_reconciliation SET state='COMPLETE',completed_at=now()");
    await client.query(`UPDATE novelty_calculation_reconciliation SET state='PENDING',completed_at=NULL,
      cursor_entity_type=NULL,cursor_entity_key=NULL WHERE measurement_calculation_id=$1`,[nc]);
    const cursor = async () => (await client.query(`SELECT state,cursor_entity_type,cursor_entity_key,activation_generation
      FROM novelty_calculation_reconciliation WHERE measurement_calculation_id=$1`,[nc])).rows[0];
    const before = await cursor();
    assert.equal(before.state,"PENDING");
    await assert.rejects(reconcileNoveltyCalculationTransaction(client,0),/Invalid novelty/);
    await assert.rejects(reconcileNoveltyCalculationTransaction(client,101),/Invalid novelty/);
    await client.query("SAVEPOINT node8p_cursor_batch");
    assert.equal(await reconcileNoveltyCalculationTransaction(client,1),1);
    const advanced=await cursor();
    assert.equal(advanced.state,"RUNNING");
    assert.ok(advanced.cursor_entity_key);
    await assert.rejects(client.query("SELECT 1/0"));
    await client.query("ROLLBACK TO SAVEPOINT node8p_cursor_batch");
    assert.deepEqual(await cursor(),before);
    assert.equal(await reconcileNoveltyCalculationTransaction(client,1),1);
    assert.deepEqual(await cursor(),advanced);
    // Drain a bounded fixture workload, failing rather than silently skipping acceptance.
    for(let i=0;i<100 && (await cursor()).state!=="COMPLETE";i++){
      assert.ok(await reconcileNoveltyCalculationTransaction(client,100)<=100);
    }
    assert.equal((await cursor()).state,"COMPLETE");
    assert.equal((await client.query("SELECT 1 FROM entity_history_measurement_receipts WHERE entity_history_revision_id=ANY($1::uuid[]) AND measurement_calculation_id=$2",[crossTypeIds,nc])).rowCount,3);
    checks.push({check:"novelty-reconciliation-cross-type-keyset",accepted:true});
    assert.equal((await receiptCount()).rowCount,1);
    assert.equal((await inputCount()).rowCount,1);
    assert.equal(await reconcileNoveltyCalculationTransaction(client,100),0);
    checks.push({check:"novelty-reconciliation-cursor-rollback-replay-completion",accepted:true});
    // A new eligible revision appears behind a completed historical cursor.
    const late = await client.query<{id:string}>(`
      INSERT INTO entity_history_revisions(entity_key,entity_type,revision_number,first_seen_time,last_seen_time,
        first_source_definition_id,last_source_definition_id,observation_count,source_count,revision_acquisition_basis,input_fingerprint)
      VALUES ('!node8p-late-novelty.invalid','DOMAIN',1,now(),now(),$1,$1,1,1,'LIVE_INCREMENTAL',repeat('e',64)) RETURNING id`,[ns]);
    const lateId=late.rows[0]?.id;
    assert.ok(lateId);
    await client.query(`INSERT INTO entity_history_heads(entity_key,entity_type,current_revision_id,first_seen_time,first_seen_date,last_seen_time,last_seen_date,first_source_definition_id,last_source_definition_id,observation_count,source_count,revision_acquisition_basis)
      SELECT entity_key,entity_type,id,first_seen_time,first_seen_date,last_seen_time,last_seen_date,first_source_definition_id,last_source_definition_id,observation_count,source_count,revision_acquisition_basis FROM entity_history_revisions WHERE id=$1`,[lateId]);
    const behind=await client.query(`SELECT 1 FROM entity_history_heads h JOIN novelty_calculation_reconciliation c ON c.measurement_calculation_id=$2
      WHERE h.current_revision_id=$1 AND (h.entity_type::text,h.entity_key)<(c.cursor_entity_type,c.cursor_entity_key)`,[lateId,nc]);
    assert.equal(behind.rowCount,1);
    await client.query("UPDATE entity_novelty_outbox SET processed_at=GREATEST(clock_timestamp(),created_at) WHERE processed_at IS NULL");
    await client.query("INSERT INTO entity_novelty_outbox(entity_history_revision_id) VALUES ($1) ON CONFLICT (entity_history_revision_id) DO UPDATE SET processed_at=NULL",[lateId]);
    const completed=await cursor();
    assert.equal(await reconcileNoveltyCalculationTransaction(client,100),0);
    assert.equal(await drainNoveltyOutboxTransaction(client,1),1);
    assert.equal((await client.query("SELECT 1 FROM entity_history_measurement_receipts WHERE entity_history_revision_id=$1 AND measurement_calculation_id=$2",[lateId,nc])).rowCount,1);
    assert.deepEqual(await cursor(),completed);
    checks.push({check:"novelty-late-revision-behind-completed-cursor",accepted:true});

    await client.query("ROLLBACK TO SAVEPOINT node8p_novelty_fact");
    await client.query("RELEASE SAVEPOINT node8p_novelty_fact");
    checks.push({check:"novelty-fact-input-receipt-ack-rollback",accepted:true});

    const first = makeCandidate({
      measurementKey: "internal.synthetic.events",
      identity: { acceptanceIdentity: "NODE3-REVISION-TEST" },
      factKind: "EVENT",
      eventTime: "2026-08-13T10:12:00.000Z",
      eventDate: null,
      timePrecision: "INSTANT",
      numericValue: 1,
      entityKey: "synthetic:node3-acceptance",
      entityType: "SYNTHETIC",
      dimensions: {},
      acquisitionBasis: "LIVE_INCREMENTAL",
      sourceModelVersion: null,
      inputRole: "ACCEPTANCE",
      fingerprintMaterial: { version: 1, time: "2026-08-13T10:12:00.000Z" },
    });
    const revised = makeCandidate({
      measurementKey: "internal.synthetic.events",
      identity: { acceptanceIdentity: "NODE3-REVISION-TEST" },
      factKind: "EVENT",
      eventTime: "2026-08-13T09:58:00.000Z",
      eventDate: null,
      timePrecision: "INSTANT",
      numericValue: 1,
      entityKey: "synthetic:node3-acceptance",
      entityType: "SYNTHETIC",
      dimensions: {},
      acquisitionBasis: "HISTORICAL_BACKFILL",
      sourceModelVersion: null,
      inputRole: "ACCEPTANCE",
      fingerprintMaterial: { version: 2, time: "2026-08-13T09:58:00.000Z" },
    });

    const firstWritten = await applyMeasurementFactCandidate({
      client,
      calculationId,
      sourceDefinitionId,
      candidate: first,
      reason: "NEW_FACT",
    });
    const secondWritten = await applyMeasurementFactCandidate({
      client,
      calculationId,
      sourceDefinitionId,
      candidate: revised,
      reason: "LATE_FACT",
    });
    const duplicateWritten = await applyMeasurementFactCandidate({
      client,
      calculationId,
      sourceDefinitionId,
      candidate: revised,
      reason: "LATE_FACT",
    });

    checks.push({
      check: "first-and-revised-write",
      accepted: firstWritten && secondWritten && !duplicateWritten,
    });

    const revisions = await client.query<{
      revision_number: number;
      event_time: Date;
      supersedes_fact_id: string | null;
    }>(
      `SELECT revision_number,event_time,supersedes_fact_id
       FROM measurement_facts
       WHERE measurement_calculation_id=$1 AND fact_key=$2
       ORDER BY revision_number`,
      [calculationId, first.factKey],
    );
    checks.push({
      check: "immutable-fact-revision-chain",
      accepted:
        revisions.rowCount === 2
        && revisions.rows[0]?.revision_number === 1
        && revisions.rows[1]?.revision_number === 2
        && revisions.rows[1]?.supersedes_fact_id !== null,
      detail: `revisions=${revisions.rowCount ?? 0}`,
    });

    const head = await client.query<{
      fact_state: string;
      event_time: Date;
      current_revision: number;
    }>(
      `SELECT head.fact_state,head.event_time,
              fact.revision_number AS current_revision
       FROM measurement_fact_heads head
       JOIN measurement_facts fact ON fact.id=head.current_fact_id
       WHERE head.measurement_calculation_id=$1 AND head.fact_key=$2`,
      [calculationId, first.factKey],
    );
    checks.push({
      check: "fact-head-points-to-latest-correction",
      accepted:
        head.rows[0]?.fact_state === "ACTIVE"
        && head.rows[0]?.current_revision === 2
        && head.rows[0]?.event_time.toISOString() === "2026-08-13T09:58:00.000Z",
    });

    const dirty = await client.query<{ granularity: string; bucket_start: Date }>(
      `SELECT granularity,bucket_start
       FROM measurement_dirty_buckets
       WHERE measurement_calculation_id=$1
       ORDER BY granularity,bucket_start`,
      [calculationId],
    );
    const dirtyIdentities = new Set(
      dirty.rows.map((row) => `${row.granularity}:${row.bucket_start.toISOString()}`),
    );
    checks.push({
      check: "correction-dirties-old-and-new-time-buckets",
      accepted:
        dirtyIdentities.has("FIVE_MINUTES:2026-08-13T10:10:00.000Z")
        && dirtyIdentities.has("FIVE_MINUTES:2026-08-13T09:55:00.000Z")
        && dirtyIdentities.has("HOUR:2026-08-13T10:00:00.000Z")
        && dirtyIdentities.has("HOUR:2026-08-13T09:00:00.000Z")
        && dirtyIdentities.has("DAY:2026-08-13T00:00:00.000Z"),
    });

    const tableCheck = await client.query<{ count: number }>(
      `SELECT count(*)::int AS count
       FROM information_schema.tables
       WHERE table_schema=current_schema()
         AND table_name IN (
           'measurement_definitions','measurement_calculation_versions','measurement_facts',
           'measurement_fact_heads','source_schedule_revisions','source_acquisition_windows',
           'source_coverage_bucket_revisions','measurement_bucket_revisions',
           'entity_observation_revisions','entity_history_revisions','historical_backfill_requests'
         )`,
    );
    checks.push({
      check: "node3-schema-present",
      accepted: tableCheck.rows[0]?.count === 11,
      detail: `tables=${tableCheck.rows[0]?.count ?? 0}/11`,
    });

    await client.query("ROLLBACK");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }

  const accepted = checks.every((check) => check.accepted);
  console.log(JSON.stringify({
    schemaVersion: "NODE3_MEASUREMENT_ACCEPTANCE_V1",
    accepted,
    checks,
  }, null, 2));
  if (!accepted) process.exitCode = 1;
}

run()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end().catch(() => {});
  });
