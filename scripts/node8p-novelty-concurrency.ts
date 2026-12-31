import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { PoolClient } from "pg";
import { config } from "../src/config.js";
import { pool } from "../src/db/pool.js";
import { aggregationQueueDepth, aggregationTick } from "../src/measurement/aggregation/engine.js";
import { applyMeasurementFactCandidate, DirtyBucketAccumulator } from "../src/measurement/projection/runtime.js";
import { processEntityObservations } from "../src/measurement/entities/runtime.js";
import { makeCandidate, sha256 } from "../src/measurement/projection/utils.js";
import { drainNoveltyOutboxTransaction, reconcileNoveltyCalculationTransaction } from "../src/measurement/entities/novelty.js";

const measurement = "ioc.threatfox.first_seen_indicators";
const granularities = ["FIVE_MINUTES", "HOUR", "DAY"];

async function seedPair(client: PoolClient, times: Date[]) {
  await client.query("BEGIN");
  const fixtures = await client.query<{ id: string }>(`
    INSERT INTO entity_history_revisions(entity_key,entity_type,revision_number,first_seen_time,last_seen_time,
      first_source_definition_id,last_source_definition_id,observation_count,source_count,revision_acquisition_basis,input_fingerprint)
    SELECT 'node8p-concurrent-fact-'||gen_random_uuid()::text||'.invalid','DOMAIN',1,t.instant,t.instant,
      s.id,s.id,1,1,'LIVE_INCREMENTAL',repeat('d',64)
    FROM source_definitions s CROSS JOIN unnest($1::timestamptz[]) AS t(instant)
    WHERE s.source_key='THREATFOX' RETURNING id`, [times]);
  const ids = fixtures.rows.map(row => row.id);
  assert.equal(ids.length, times.length);
  await client.query(`
    INSERT INTO entity_history_heads(entity_key,entity_type,current_revision_id,first_seen_time,first_seen_date,
      last_seen_time,last_seen_date,first_source_definition_id,last_source_definition_id,observation_count,
      source_count,revision_acquisition_basis)
    SELECT entity_key,entity_type,id,first_seen_time,first_seen_date,last_seen_time,last_seen_date,
      first_source_definition_id,last_source_definition_id,observation_count,source_count,revision_acquisition_basis
    FROM entity_history_revisions WHERE id=ANY($1::uuid[])`, [ids]);
  await client.query("INSERT INTO entity_novelty_outbox(entity_history_revision_id) SELECT unnest($1::uuid[]) ON CONFLICT (entity_history_revision_id) DO UPDATE SET processed_at=NULL", [ids]);
  await client.query("COMMIT");
  return ids;
}

async function beginWorker(client: PoolClient) {
  await client.query("BEGIN");
  await client.query("SET LOCAL statement_timeout='10s'");
  await client.query("SET LOCAL lock_timeout='2s'");
}

// Deliberately hold the first transaction open. This diagnostic is rolled back
// and excluded from all normal timings. The sampled wait is only a lower bound.
async function probeLock(observer: PoolClient, owner: PoolClient, waiter: PoolClient) {
  const pid = async (client: PoolClient) => (await client.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
  const pids = await Promise.all([pid(owner), pid(waiter)]);
  await Promise.all([beginWorker(owner), beginWorker(waiter)]);
  assert.equal(await drainNoveltyOutboxTransaction(owner, 1), 1);
  const pending = Promise.allSettled([drainNoveltyOutboxTransaction(waiter, 1)]);
  let sample;
  try {
    const deadline = performance.now() + 1500;
    do {
      const locks = await observer.query<{ locktype: string; observedMs: number }>(`
        SELECT locktype, (extract(epoch FROM clock_timestamp()-waitstart)*1000)::float8 AS "observedMs"
        FROM pg_locks WHERE pid=$2::int AND NOT granted AND waitstart IS NOT NULL
          AND $1::int=ANY(pg_blocking_pids($2::int))`, pids);
      sample = locks.rows[0];
      if (sample) break;
      await delay(2);
    } while (performance.now() < deadline);
    assert.ok(sample, "expected the second worker to wait on the first");
    await observer.query("SELECT pg_stat_clear_snapshot()");
    const active = await observer.query(`
      SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND wait_event_type='Lock'
        AND query ILIKE '%INSERT INTO measurement_dirty_buckets%'`, [pids[1]]);
    assert.equal(active.rowCount, 1, "lock must be on the dirty bucket upsert");
  } finally {
    await owner.query("ROLLBACK");
    const [result] = await pending;
    await waiter.query("ROLLBACK");
    if (result.status === "rejected") throw result.reason;
    assert.equal(result.value, 1);
  }
  console.log("NODE8P_NOVELTY_LOCK_PROBE " + JSON.stringify({ scope: "forced-shared-bucket-rollback", ...sample }));
}

// Model the history writer's head lock with an independent SQL session.
// The actual consumer must recheck the head after the writer commits.
async function probeHistoryWriter(observer: PoolClient, writer: PoolClient, consumer: PoolClient, id: string) {
  await beginWorker(writer);
  await beginWorker(consumer);
  const locked=await writer.query("SELECT current_revision_id FROM entity_history_heads WHERE current_revision_id=$1 FOR UPDATE",[id]);
  assert.equal(locked.rowCount,1);
  // A disappearing head represents a retracted history. Roll back the fixture
  // after observing the wait, so the ordinary acceptance run can consume it.
  await writer.query("DELETE FROM entity_history_heads WHERE current_revision_id=$1",[id]);
  const pids=await Promise.all([writer,consumer].map(async c=>(await c.query("SELECT pg_backend_pid() AS pid")).rows[0].pid));
  const pending=Promise.allSettled([drainNoveltyOutboxTransaction(consumer,1,true)]);
  try {
    let blocked=false;
    const deadline=performance.now()+1500;
    do {
      await observer.query("SELECT pg_stat_clear_snapshot()");
      const result=await observer.query(`SELECT 1 FROM pg_stat_activity WHERE pid=$2::int
        AND $1::int=ANY(pg_blocking_pids($2::int))
        AND query ILIKE '%SELECT current_revision_id FROM entity_history_heads%'`,pids);
      if(result.rowCount){blocked=true;break;}
      await delay(2);
    } while(performance.now()<deadline);
    assert.ok(blocked,"consumer must wait for the history writer head lock");
  } finally {
    await writer.query("ROLLBACK");
    const [result]=await pending;
    await consumer.query("ROLLBACK");
    if(result.status==="rejected") throw result.reason;
    assert.equal(result.value,1);
  }
  assert.equal((await observer.query("SELECT 1 FROM entity_history_heads WHERE current_revision_id=$1",[id])).rowCount,1);
  assert.equal((await observer.query("SELECT 1 FROM entity_novelty_outbox WHERE entity_history_revision_id=$1 AND processed_at IS NULL",[id])).rowCount,1);
  assert.equal((await observer.query("SELECT 1 FROM entity_history_measurement_receipts WHERE entity_history_revision_id=$1",[id])).rowCount,0);
  assert.equal((await observer.query("SELECT 1 FROM measurement_fact_inputs WHERE entity_history_revision_id=$1",[id])).rowCount,0);
  console.log("NODE8P_NOVELTY_HISTORY_LOCK "+JSON.stringify({scope:"synthetic-writer-rollback",blocked:true,consumerRollback:true}));
}

// A committed head replacement must make the old outbox event obsolete.
async function testCommittedHistoryReplacement(calculation: string, day: Date, reconciliation = false) {
  const guard=await pool.connect();
  const writer=await pool.connect();
  const consumer=await pool.connect();
  try {
    await guard.query("BEGIN");
    await guard.query("SELECT entity_history_revision_id FROM entity_novelty_outbox WHERE processed_at IS NULL FOR UPDATE");
    const [old]=await seedPair(writer,[day]);
    assert.ok(old);
    await beginWorker(writer);
    await beginWorker(consumer);
    if (reconciliation) {
      // Restrict the isolated reconciliation cursor to the newly seeded key.
      // All cursor changes and its fact projection roll back after the probe.
      const current=await consumer.query<{entity_key:string}>("SELECT entity_key FROM entity_history_revisions WHERE id=$1",[old]);
      const key=current.rows[0]?.entity_key;
      assert.ok(key);
      await consumer.query("UPDATE novelty_calculation_reconciliation SET state='COMPLETE',completed_at=now()");
      await consumer.query("UPDATE novelty_calculation_reconciliation SET state='PENDING',completed_at=NULL,cursor_entity_type='DOMAIN',cursor_entity_key=$2 WHERE measurement_calculation_id=$1",[calculation,key.slice(0,-1)]);
    }
    assert.equal((await writer.query("SELECT 1 FROM entity_history_heads WHERE current_revision_id=$1 FOR UPDATE",[old])).rowCount,1);
    const replacement=await writer.query<{id:string}>(`
      INSERT INTO entity_history_revisions(entity_key,entity_type,revision_number,first_seen_time,last_seen_time,
        first_source_definition_id,last_source_definition_id,observation_count,source_count,revision_acquisition_basis,input_fingerprint,supersedes_id)
      SELECT entity_key,entity_type,revision_number+1,first_seen_time,last_seen_time,first_source_definition_id,
        last_source_definition_id,observation_count,source_count,revision_acquisition_basis,repeat('e',64),id
      FROM entity_history_revisions WHERE id=$1 RETURNING id`,[old]);
    const next=replacement.rows[0]?.id;
    assert.ok(next);
    await writer.query("UPDATE entity_history_heads SET current_revision_id=$2 WHERE current_revision_id=$1",[old,next]);
    await writer.query("INSERT INTO entity_novelty_outbox(entity_history_revision_id) VALUES ($1) ON CONFLICT (entity_history_revision_id) DO UPDATE SET processed_at=NULL",[next]);
    const pids=await Promise.all([writer,consumer].map(async c=>(await c.query("SELECT pg_backend_pid() AS pid")).rows[0].pid));
    const pending=Promise.allSettled([reconciliation ? reconcileNoveltyCalculationTransaction(consumer,1) : drainNoveltyOutboxTransaction(consumer,1,true)]);
    let blocked=false;
    try {
      const deadline=performance.now()+1500;
      do {
        await guard.query("SELECT pg_stat_clear_snapshot()");
        const result=await guard.query(`SELECT 1 FROM pg_stat_activity WHERE pid=$2::int
          AND $1::int=ANY(pg_blocking_pids($2::int))
          AND query ILIKE $3`,[...pids,reconciliation ? '%SELECT h.entity_type,h.entity_key%' : '%SELECT current_revision_id FROM entity_history_heads%']);
        if(result.rowCount){blocked=true;break;}
        await delay(2);
      } while(performance.now()<deadline);
      assert.ok(blocked);
      await writer.query("COMMIT");
    } finally {
      await writer.query("ROLLBACK");
      const [result]=await pending;
      if(result.status==="rejected") throw result.reason;
      assert.equal(result.value,1);
    }

    if (reconciliation) {
      assert.equal((await consumer.query("SELECT 1 FROM entity_history_measurement_receipts WHERE entity_history_revision_id=$1",[old])).rowCount,0);
      assert.equal((await consumer.query("SELECT 1 FROM entity_history_measurement_receipts WHERE entity_history_revision_id=$1 AND measurement_calculation_id=$2",[next,calculation])).rowCount,1);
      assert.equal((await consumer.query("SELECT 1 FROM measurement_fact_inputs WHERE entity_history_revision_id=$1",[next])).rowCount,1);
      await consumer.query("ROLLBACK");
      console.log("NODE8P_NOVELTY_RECONCILIATION_STALE "+JSON.stringify({blocked,oldReceipt:0,newReceipt:1,rolledBack:true}));
      await beginWorker(consumer);
      await commitOne(consumer,1,true);
    } else await consumer.query("COMMIT");
    assert.equal((await guard.query("SELECT 1 FROM entity_history_measurement_receipts WHERE entity_history_revision_id=$1",[old])).rowCount,0);
    assert.equal((await guard.query("SELECT 1 FROM measurement_fact_inputs WHERE entity_history_revision_id=$1",[old])).rowCount,0);
    assert.equal((await guard.query("SELECT 1 FROM entity_novelty_outbox WHERE entity_history_revision_id=$1 AND processed_at IS NOT NULL",[old])).rowCount,1);
    await beginWorker(consumer);
    await commitOne(consumer,1,true);
    assert.equal((await guard.query("SELECT 1 FROM entity_history_measurement_receipts WHERE entity_history_revision_id=$1 AND measurement_calculation_id=$2",[next,calculation])).rowCount,1);
    assert.equal((await guard.query("SELECT 1 FROM measurement_fact_inputs WHERE entity_history_revision_id=$1",[next])).rowCount,1);
    assert.equal((await guard.query("SELECT 1 FROM entity_novelty_outbox WHERE entity_history_revision_id=$1 AND processed_at IS NOT NULL",[next])).rowCount,1);
    console.log("NODE8P_NOVELTY_STALE_REVISION "+JSON.stringify({blocked,oldReceipt:0,newReceipt:1}));
  } finally {
    for(const c of [consumer,writer,guard]) {await c.query("ROLLBACK").catch(()=>{});c.release();}
  }
  await aggregatePair(calculation,[day],1);
}

// Exercise the real history writer with two reversed input entities. Hold
// the first sorted head, then prove the waiting writer has NOT locked the
// second. The synthetic canonical/raw evidence and new history roll back.
async function testRealWriterOrdering(calculation:string, day:Date) {
  const guard=await pool.connect();
  const writer=await pool.connect();
  const owner=await pool.connect();
  try {
    await guard.query("BEGIN");
    await guard.query("SELECT entity_history_revision_id FROM entity_novelty_outbox WHERE processed_at IS NULL FOR UPDATE");
    const ids=await seedPair(writer,[day,day]);
    const sorted=await owner.query<{id:string;entity_key:string}>(`
      SELECT id,entity_key FROM entity_history_revisions WHERE id=ANY($1::uuid[]) ORDER BY entity_type,entity_key`,[ids]);
    const [first,second]=sorted.rows;
    assert.ok(first&&second);
    await beginWorker(owner);
    await beginWorker(writer);
    assert.equal((await owner.query("SELECT 1 FROM entity_history_heads WHERE current_revision_id=$1 FOR UPDATE",[first.id])).rowCount,1);
    const sourceRecordId="node8p-real-writer-"+randomUUID();
    const entities=[second,first].map(row=>({kind:"DOMAIN",key:row.entity_key,label:row.entity_key}));
    const payload={fixture:sourceRecordId,entities};
    const raw=await writer.query<{id:string;source_definition_id:string}>(`
      INSERT INTO raw_source_records(source_definition_id,collection_run_id,collection_work_unit_id,source_record_id,payload_sha256,payload,received_at,effective_at,adapter_version)
      SELECT r.source_definition_id,r.collection_run_id,r.collection_work_unit_id,$1,$2,$3::jsonb,$4,$4,r.adapter_version
      FROM raw_source_records r JOIN source_definitions s ON s.id=r.source_definition_id WHERE s.source_key='THREATFOX'
      LIMIT 1 RETURNING id,source_definition_id`,[sourceRecordId,sha256(payload),JSON.stringify(payload),day]);
    const input=raw.rows[0];
    assert.ok(input);
    const normalizedSha256=sha256({entities,day:day.toISOString()});
    const canonical=await writer.query<{id:string}>(`
      INSERT INTO canonical_evidence_records(raw_record_id,source_definition_id,source_record_id,upstream_origin_key,canonical_key,record_kind,
        received_at,effective_at,entities,facts,semantic_boundary,adapter_version,normalization_version,semantic_contract_version,normalized_sha256)
      SELECT $1,$2,$3,$3,$3,'IOC_REPORT',$4,$4,$5::jsonb,'[]'::jsonb,c.semantic_boundary,c.adapter_version,c.normalization_version,c.semantic_contract_version,$6
      FROM canonical_evidence_records c WHERE c.source_definition_id=$2 LIMIT 1 RETURNING id`,
      [input.id,input.source_definition_id,sourceRecordId,day,JSON.stringify(entities),normalizedSha256]);
    const canonicalId=canonical.rows[0]?.id;
    assert.ok(canonicalId);
    const pids=await Promise.all([owner,writer].map(async c=>(await c.query("SELECT pg_backend_pid() AS pid")).rows[0].pid));
    const pending=Promise.allSettled([processEntityObservations({client:writer,canonical:{
      id:canonicalId,rawRecordId:input.id,sourceDefinitionId:input.source_definition_id,sourceKey:"THREATFOX",sourceRecordId,
      recordKind:"IOC_REPORT",canonicalKey:sourceRecordId,receivedAt:day.toISOString(),publishedAt:null,effectiveAt:day.toISOString(),
      upstreamUpdatedAt:null,entities,facts:[],normalizedSha256,sourceRevisionNumber:1,trigger:"TEST",purpose:"LIVE_INCREMENTAL",
    }})]);
    try {
      let blocked=false;
      const deadline=performance.now()+1500;
      do {
        await guard.query("SELECT pg_stat_clear_snapshot()");
        const result=await guard.query(`SELECT 1 FROM pg_stat_activity WHERE pid=$2::int AND $1::int=ANY(pg_blocking_pids($2::int))
          AND query ILIKE '%SELECT current_revision_id FROM entity_history_heads%'`,pids);
        if(result.rowCount){blocked=true;break;}
        await delay(2);
      } while(performance.now()<deadline);
      assert.ok(blocked,"real writer must wait for the first ordered head");
      await guard.query("SAVEPOINT node8p_second_head");
      assert.equal((await guard.query("SELECT 1 FROM entity_history_heads WHERE current_revision_id=$1 FOR UPDATE NOWAIT",[second.id])).rowCount,1);
      await guard.query("ROLLBACK TO SAVEPOINT node8p_second_head");
      await guard.query("RELEASE SAVEPOINT node8p_second_head");
    } finally {
      await owner.query("ROLLBACK");
      const [result]=await pending;
      if(result.status==="rejected") throw result.reason;
      assert.equal(result.value.length,2);
    }
    const replacement=await writer.query<{id:string}>(`
      SELECT h.current_revision_id AS id FROM entity_history_heads h
      JOIN entity_history_revisions r ON r.id=h.current_revision_id
      WHERE r.supersedes_id=ANY($1::uuid[])`,[ids]);
    assert.equal(replacement.rowCount,2);
    const replacementIds=replacement.rows.map(row=>row.id);
    assert.equal((await writer.query("SELECT 1 FROM entity_novelty_outbox WHERE entity_history_revision_id=ANY($1::uuid[])",[replacementIds])).rowCount,2);
    await writer.query("ROLLBACK");
    assert.equal((await guard.query("SELECT 1 FROM entity_history_revisions WHERE id=ANY($1::uuid[])",[replacementIds])).rowCount,0);
    assert.equal((await guard.query("SELECT 1 FROM entity_history_heads WHERE current_revision_id=ANY($1::uuid[])",[ids])).rowCount,2);
    await beginWorker(owner);
    await commitOne(owner,2,true);
    assert.equal((await guard.query("SELECT 1 FROM entity_history_measurement_receipts WHERE entity_history_revision_id=ANY($1::uuid[]) AND measurement_calculation_id=$2",[ids,calculation])).rowCount,2);
    console.log("NODE8P_NOVELTY_REAL_WRITER_ORDER "+JSON.stringify({entities:2,blockedFirst:true,secondUnlocked:true,writerRollback:true,receipts:2}));
  } finally {
    for(const c of [writer,owner,guard]) {await c.query("ROLLBACK").catch(()=>{});c.release();}
  }
  await aggregatePair(calculation,[day],2);
}

async function commitOne(client: PoolClient, batch: number, coalesce: boolean) {
  try {
    assert.equal(await drainNoveltyOutboxTransaction(client, batch, coalesce), batch);
    // Each worker must be able to release its locks without waiting for its peer.
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

async function runPair(times: Date[], probe: boolean, workers = 2, batch = 1, coalesce = false) {
  const guard = await pool.connect();
  const connections: PoolClient[] = [];
  try {
    assert.ok(config.databasePoolMax >= workers + 1, "insufficient acceptance pool capacity");
    for (let i=0; i<workers; i++) connections.push(await pool.connect());
    const a = connections[0];
    const b = connections[1];
    assert.ok(a);
    await guard.query("BEGIN");
    await guard.query("SET LOCAL statement_timeout='30s'");
    await guard.query("SELECT entity_history_revision_id FROM entity_novelty_outbox WHERE processed_at IS NULL FOR UPDATE");
    const ids = await seedPair(a, times);
    if (probe) { assert.ok(b); await probeLock(guard, a, b); const first=await a.query<{entity_history_revision_id:string}>(
      "SELECT entity_history_revision_id FROM entity_novelty_outbox WHERE entity_history_revision_id=ANY($1::uuid[]) ORDER BY created_at,entity_history_revision_id LIMIT 1",[ids]);
      const id=first.rows[0]?.entity_history_revision_id; assert.ok(id); await probeHistoryWriter(guard,a,b,id); }
    // Symmetric rollback pre-warm: neither benchmark variant receives an exclusive cache advantage.
    {
      await beginWorker(a);
      assert.equal(await drainNoveltyOutboxTransaction(a,batch,coalesce),batch);
      await a.query("ROLLBACK");
      assert.equal((await a.query("SELECT 1 FROM entity_novelty_outbox WHERE entity_history_revision_id=ANY($1::uuid[]) AND processed_at IS NULL",[ids])).rowCount,times.length);
      assert.equal((await a.query("SELECT 1 FROM entity_history_measurement_receipts WHERE entity_history_revision_id=ANY($1::uuid[])",[ids])).rowCount,0);
      assert.equal((await a.query("SELECT 1 FROM measurement_fact_inputs WHERE entity_history_revision_id=ANY($1::uuid[])",[ids])).rowCount,0);
      assert.equal((await a.query("SELECT 1 FROM measurement_facts f JOIN entity_history_revisions e ON e.entity_key=f.entity_key WHERE e.id=ANY($1::uuid[])",[ids])).rowCount,0);
      assert.equal((await a.query("SELECT 1 FROM measurement_dirty_buckets")).rowCount,0);
    }
    assert.equal(times.length % (workers * batch), 0);
    const start = performance.now();
    const results = await Promise.allSettled(connections.map(async client => {
      for (let i=0; i<times.length/(workers*batch); i++) {
        await beginWorker(client);
        await commitOne(client, batch, coalesce);
      }
    }));
    const elapsedMs = performance.now() - start;
    for (const result of results) if (result.status === "rejected") throw result.reason;

    const facts = await a.query<{ id: string; fact_id: string }>(`
      SELECT e.id, f.id AS fact_id FROM entity_history_revisions e
      JOIN entity_novelty_outbox o ON o.entity_history_revision_id=e.id AND o.processed_at IS NOT NULL
      JOIN entity_history_measurement_receipts r ON r.entity_history_revision_id=e.id
      JOIN measurement_definition_heads d ON d.active_calculation_id=r.measurement_calculation_id
      JOIN measurement_fact_inputs i ON i.entity_history_revision_id=e.id AND i.input_role='ENTITY_HISTORY'
      JOIN measurement_facts f ON f.id=i.measurement_fact_id AND f.measurement_calculation_id=r.measurement_calculation_id
      JOIN measurement_fact_heads h ON h.current_fact_id=f.id AND h.fact_state='ACTIVE'
      WHERE d.measurement_key=$1 AND e.id=ANY($2::uuid[]) AND f.entity_key=e.entity_key
        AND f.numeric_value=1 AND f.event_time=e.first_seen_time`, [measurement, ids]);
    assert.deepEqual(facts.rows.map(row => row.id).sort(), [...ids].sort());
    assert.equal(new Set(facts.rows.map(row => row.fact_id)).size, times.length);
    assert.equal((await a.query("SELECT 1 FROM measurement_fact_inputs WHERE entity_history_revision_id=ANY($1::uuid[])", [ids])).rowCount, times.length);
    await a.query("BEGIN");
    assert.equal(await drainNoveltyOutboxTransaction(a, 1), 0);
    await a.query("ROLLBACK");
    return elapsedMs;
  } finally {
    for (const connection of [...connections, guard]) {
      await connection.query("ROLLBACK").catch(() => {});
      connection.release();
    }
  }
}

// Only run against the disposable acceptance database. The global aggregator
// must see exactly this pair's keys and revisions before it is allowed to work.
async function aggregatePair(calculation: string, days: Date[], records = 2) {
  const count = records / days.length;
  const expected = days.flatMap(day => granularities.map(g => [calculation, g, day.toISOString(), "GLOBAL", count]));
  type Bucket = { calc: string; granularity: string; start: Date; scope: string; n: number };
  const keys = (rows: Bucket[]) => rows.map(row => [row.calc, row.granularity, row.start.toISOString(), row.scope, row.n]);
  const dirty = await pool.query<Bucket>(`
    SELECT measurement_calculation_id AS calc, granularity, bucket_start AS start, scope_key AS scope,
      dirty_revision::int AS n FROM measurement_dirty_buckets`);
  assert.deepEqual(keys(dirty.rows).sort(), expected.sort(), "unexpected dirty bucket identity or revision");
  const reasons = await pool.query<{ dirty_reasons: string[]; lease_owner: string | null; lease_expires_at: Date | null }>("SELECT dirty_reasons,lease_owner,lease_expires_at FROM measurement_dirty_buckets");
  for (const row of reasons.rows) {
    assert.deepEqual(row.dirty_reasons,Array.from({length:count},()=>"ENTITY_HISTORY_CHANGED"));
    assert.equal(row.lease_owner,null);
    assert.equal(row.lease_expires_at,null);
  }
  for (let i = 0; i < expected.length; i++) {
    assert.equal(await aggregationTick("node8p-concurrent-fact"), true);
  }
  const remaining = await aggregationQueueDepth();
  assert.equal(remaining, 0, "dirty buckets remain after aggregation");
  const settled = await pool.query<Bucket>(`
    SELECT h.measurement_calculation_id AS calc, h.granularity, h.bucket_start AS start, h.scope_key AS scope,
      r.input_fact_count AS n
    FROM measurement_bucket_heads h JOIN measurement_bucket_revisions r ON r.id=h.current_revision_id
    WHERE h.measurement_calculation_id=$1 AND h.bucket_start=ANY($2::timestamptz[])
      AND r.value_numeric=r.input_fact_count AND r.bucket_state='SETTLED'`, [calculation, days]);
  assert.deepEqual(keys(settled.rows).sort(), expected, "missing or incorrect aggregate");
  return { buckets: settled.rows.length, remaining };
}

// Compare the actual projection writer on identical inputs under savepoints.
async function testRevisionCoalescing(calculation: string) {
  const client=await pool.connect();
  try {
    await client.query("BEGIN");
    const source=await client.query<{id:string}>("SELECT id FROM source_definitions WHERE source_key='THREATFOX'");
    const sourceDefinitionId=source.rows[0]?.id;
    assert.ok(sourceDefinitionId);
    const entityKey="node8p-revision-"+randomUUID()+".invalid";
    const candidate=(eventTime:string, fingerprintMaterial:string)=>makeCandidate({
      measurementKey:measurement,identity:{entityType:"DOMAIN",entityKey},factKind:"EVENT",
      eventTime,eventDate:null,timePrecision:"INSTANT",numericValue:1,entityKey,entityType:"DOMAIN",
      dimensions:{},acquisitionBasis:"LIVE_INCREMENTAL",sourceModelVersion:null,inputRole:"ENTITY_HISTORY",fingerprintMaterial,
    });
    const first=candidate("2040-01-01T00:00:00.000Z","first");
    const same=candidate("2040-01-01T00:00:00.000Z","revised");
    const moved=candidate("2040-01-02T00:00:00.000Z","moved");
    const apply=(c:ReturnType<typeof candidate>,dirtyBuckets?:DirtyBucketAccumulator)=>applyMeasurementFactCandidate({
      client,calculationId:calculation,sourceDefinitionId,candidate:c,
      ...(dirtyBuckets?{dirtyBuckets}:{}),
    });
    assert.equal(await apply(first),true);
    await client.query("UPDATE measurement_dirty_buckets SET lease_owner='node8p-revision-test',lease_expires_at=now()+interval '1 minute' WHERE measurement_calculation_id=$1",[calculation]);
    await client.query("SAVEPOINT revision_baseline");
    const snapshot=async()=>({
      buckets:(await client.query(`SELECT granularity,bucket_start,bucket_end,scope_key,dirty_revision,dirty_reasons,lease_owner,lease_expires_at
        FROM measurement_dirty_buckets WHERE measurement_calculation_id=$1 ORDER BY granularity,bucket_start`,[calculation])).rows,
      facts:(await client.query(`SELECT revision_number,event_time,input_fingerprint,fact_state FROM measurement_facts
        WHERE measurement_calculation_id=$1 AND fact_key=$2 ORDER BY revision_number`,[calculation,first.factKey])).rows,
      head:(await client.query(`SELECT f.revision_number,f.event_time FROM measurement_fact_heads h JOIN measurement_facts f ON f.id=h.current_fact_id
        WHERE h.measurement_calculation_id=$1 AND h.fact_key=$2`,[calculation,first.factKey])).rows,
    });
    const baseline=await snapshot();
    assert.equal(baseline.buckets.length,3);
    const run=async(coalesce:boolean,sorted=false)=>{
      const accumulator=coalesce||sorted?new DirtyBucketAccumulator(coalesce):undefined;
      assert.equal(await apply(same,accumulator),true);
      assert.equal(await apply(same,accumulator),false);
      assert.equal(await apply(moved,accumulator),true);
      await accumulator?.flush(client);
      return snapshot();
    };
    const legacy=await run(false);
    assert.equal(legacy.facts.length,3);
    assert.equal(legacy.buckets.length,6);
    for(const row of legacy.buckets){
      const old=new Date(row.bucket_start).getUTCDate()===1;
      assert.equal(Number(row.dirty_revision),old?4:1);
      assert.deepEqual(row.dirty_reasons,old?["NEW_FACT","FACT_REVISED","FACT_REVISED","FACT_REVISED"]:["FACT_REVISED"]);
      assert.equal(row.lease_owner,null);
      assert.equal(row.lease_expires_at,null);
    }
    await client.query("ROLLBACK TO SAVEPOINT revision_baseline");
    assert.deepEqual(await snapshot(),baseline);
    assert.deepEqual(await run(false,true),legacy);
    await client.query("ROLLBACK TO SAVEPOINT revision_baseline");
    assert.deepEqual(await snapshot(),baseline);
    assert.deepEqual(await run(true),legacy);
    await client.query("ROLLBACK TO SAVEPOINT revision_baseline");
    assert.deepEqual(await snapshot(),baseline);
    console.log("NODE8P_NOVELTY_REVISION_PARITY "+JSON.stringify({facts:3,buckets:6,rollback:true,leaseInvalidation:true,fingerprintNoop:true}));
  } finally {
    await client.query("ROLLBACK").catch(()=>{});
    client.release();
  }
}

export async function testConcurrentNoveltyFacts() {
  assert.equal(process.env.NODE3_ACCEPTANCE_CONFIRMED, "true");
  assert.equal(await aggregationQueueDepth(), 0, "concurrency acceptance requires an empty dirty queue");
  const definition = await pool.query<{ active_calculation_id: string }>(
    "SELECT active_calculation_id FROM measurement_definition_heads WHERE measurement_key=$1", [measurement]);
  const calculation = definition.rows[0]?.active_calculation_id;
  assert.ok(calculation);
  await testRevisionCoalescing(calculation);
  // UTC midnight aligns all three granularities. Use fresh dates for every pair.
  let day = 1;
  const nextDay = () => new Date(Date.UTC(2025, 0, day++));
  await testCommittedHistoryReplacement(calculation,nextDay());
  await testCommittedHistoryReplacement(calculation,nextDay(),true);
  await testRealWriterOrdering(calculation,nextDay());
  const rounds = 6;
  for (let round = 0; round <= rounds; round++) {
    for (const shared of round % 2 === 0 ? [true, false] : [false, true]) {
      const first = nextDay();
      const days = shared ? [first] : [first, nextDay()];
      const times = shared ? [first, first] : days;
      const elapsedMs = await runPair(times, shared && round === 0);
      const lifecycle = await aggregatePair(calculation, days);
      if (round === 0) continue;
      const scope = shared ? "eligible-shared-bucket-commit" : "eligible-disjoint-bucket-commit";
      console.log("NODE8P_NOVELTY_CONCURRENT_FACT " + JSON.stringify({
        workers: 2, batch: 1, processed: 2, elapsedMs, scope, round, ...lifecycle,
      }));
    }
  }
  // Fixed workload: eight events, one event per committed transaction.
  // Rotate worker order across rounds; fresh dates prevent cross-case bucket reuse.
  const workerCounts = [1, 2, 4, 8];
  for (let round=0; round<=4; round++) {
    for (const workers of [...workerCounts.slice(round%4), ...workerCounts.slice(0,round%4)]) {
      for (const shared of round%2===0 ? [true,false] : [false,true]) {
        const days = Array.from({length:shared?1:8}, nextDay);
        const times = Array.from({length:8}, (_,i)=>days[shared?0:i]!);
        const elapsedMs = await runPair(times,false,workers);
        const lifecycle = await aggregatePair(calculation,days,8);
        if (round>0) console.log("NODE8P_NOVELTY_WORKER_SCALING "+JSON.stringify({
          workers, batch:1, processed:8, elapsedMs, round,
          scope:shared?"shared-bucket-commit":"disjoint-bucket-commit", ...lifecycle,
        }));
      }
    }
  }
  // Compare fewer commits against the same hot-bucket workload. No production
  // concurrency or batch defaults change until restored-workload acceptance.
  for (let round=0; round<=4; round++) {
    for (const workers of round%2===0 ? [1,2,4] : [4,2,1]) {
      for (const batch of round%2===0 ? [1,2] : [2,1]) {
        const day = nextDay();
        const times = Array.from({length:8},()=>day);
        const elapsedMs = await runPair(times,false,workers,batch);
        const lifecycle = await aggregatePair(calculation,[day],8);
        if (round>0) console.log("NODE8P_NOVELTY_CONTENTION_BATCH "+JSON.stringify({
          workers,batch,processed:8,transactions:8/batch,elapsedMs,round,
          scope:"shared-bucket-commit",...lifecycle,
        }));
      }
    }
  }
  // Paired committed runs, alternating variants and fresh bucket keys.
  for (let round=0; round<=4; round++) {
    for (const workers of [1,2,4]) {
      for (const coalesce of round%2===0 ? [false,true] : [true,false]) {
        const date=nextDay();
        const elapsedMs=await runPair(Array.from({length:8},()=>date),false,workers,2,coalesce);
        const lifecycle=await aggregatePair(calculation,[date],8);
        if (round>0) console.log("NODE8P_NOVELTY_COALESCING "+JSON.stringify({
          workers,batch:2,coalesce,processed:8,elapsedMs,round,...lifecycle,
        }));
      }
    }
  }

}
