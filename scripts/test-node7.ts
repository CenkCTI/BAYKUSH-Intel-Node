import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { createApiServer } from "../src/api/server.js";
import { pool } from "../src/db/pool.js";
import { processNode7ActivityBatch, drainActivityOutboxTransaction, queuePendingActivityProjectionJobsTransaction, processActivityJobTransaction, reconcileActivityTransaction } from "../src/discovery/activity.js";
import { processNode7ConvergenceBatch, drainConvergenceOutboxTransaction, reconcileConvergenceTransaction, processConvergenceJobTransaction } from "../src/discovery/convergence.js";
import { processNode7DiscoveryBatch, drainNoveltyOutboxTransaction, reconcileNoveltyTransaction, drainCompositionOutboxTransaction, reconcileCompositionTransaction, processDiscoveryJobTransaction } from "../src/discovery/discovery.js";
import { WorkerTelemetry } from "../src/runtime/worker-telemetry.js";

function sha(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

interface SourceRow {
  id: string;
  source_key: string;
  upstream_origin_key: string;
  source_class: string;
  observation_basis: string;
  adapter_version: string;
  semantic_contract_version: string;
  represents: string;
  does_not_represent: string;
}

interface RetractionRow {
  current_revision_id: string;
  entity_key: string;
  entity_type: string;
  entity_role: string;
  source_definition_id: string;
  revision_number: number;
  source_record_id: string;
  canonical_record_id: string;
  raw_record_id: string;
  observed_time: Date | null;
  observed_date: string | null;
  time_precision: "INSTANT" | "DATE";
  observation_basis: string;
  input_fingerprint: string;
}

interface ApiEnvelopeRecord {
  apiVersion: string;
  data: Record<string, unknown>;
}

interface ApiEnvelopeList {
  apiVersion: string;
  data: unknown[];
}

interface RelatedEnvelope {
  data: {
    relationshipBasis: string;
    records: unknown[];
  };
}

interface LineageEnvelope {
  data: {
    nodes: Array<{ data: Record<string, unknown> }>;
    edges: unknown[];
  };
}

async function ensureTestSource(input: {
  sourceKey: string;
  upstreamOriginKey: string;
  sourceClass: string;
}): Promise<SourceRow> {
  await pool.query(
    `INSERT INTO source_definitions(
       source_key,display_name,provider_name,upstream_origin_key,source_class,observation_basis,
       authority_type,collection_mode,default_poll_interval_seconds,minimum_poll_interval_seconds,
       supports_historical_retrieval,recovery_strategy,requires_auth,adapter_version,semantic_contract_version,
       license_class,commercial_use_status,redistribution_status,represents,does_not_represent,
       enabled_by_default,enabled
     ) VALUES ($1,$1,'BAYKUSH TEST',$2,$3,'OBSERVED','internal-test','POLL',3600,60,false,'LIVE_ONLY',false,
               'node7-test-adapter-v1','node7-test-semantics-v1','INTERNAL_TEST','NOT_APPLICABLE','NOT_APPLICABLE',
               'Deterministic NODE-7 PostgreSQL acceptance observation.',
               'Real-world attack, attribution, maliciousness, victim activity or production source independence.',false,false)
     ON CONFLICT (source_key) DO NOTHING`,
    [input.sourceKey, input.upstreamOriginKey, input.sourceClass],
  );
  const result = await pool.query<SourceRow>(
    `SELECT id,source_key,upstream_origin_key,source_class,observation_basis,adapter_version,
            semantic_contract_version,represents,does_not_represent
     FROM source_definitions WHERE source_key=$1`,
    [input.sourceKey],
  );
  const row = result.rows[0];
  if (!row) throw new Error(`Missing test source ${input.sourceKey}`);
  return row;
}

async function insertObservation(input: {
  source: SourceRow;
  entityKey: string;
  sourceRecordId: string;
  observedTime?: string;
  observedDate?: string;
  acquisitionBasis?: string;
}) {
  const runId = randomUUID();
  const workId = randomUUID();
  await pool.query(
    `INSERT INTO collection_runs(
       id,source_definition_id,trigger,purpose,state,idempotency_key,created_at,started_at,finished_at,available_at
     ) VALUES ($1,$2,'TEST','LIVE_INCREMENTAL','SUCCEEDED',$3,now(),now(),now(),now())`,
    [runId, input.source.id, sha({ runId, sourceKey: input.source.source_key, sourceRecordId: input.sourceRecordId })],
  );
  await pool.query(
    `INSERT INTO collection_work_units(
       id,run_id,ordinal,work_key,descriptor,state,created_at,started_at,finished_at,available_at
     ) VALUES ($1,$2,0,'node7-test','{}'::jsonb,'SUCCEEDED',now(),now(),now(),now())`,
    [workId, runId],
  );
  const payload = { node7Acceptance: true, entityKey: input.entityKey, sourceRecordId: input.sourceRecordId };
  const raw = await pool.query<{ id: string }>(
    `INSERT INTO raw_source_records(
       source_definition_id,collection_run_id,collection_work_unit_id,source_record_id,payload_sha256,payload,
       received_at,adapter_version,source_schema_version
     ) VALUES ($1,$2,$3,$4,$5,$6::jsonb,now(),$7,'node7-test-v1') RETURNING id`,
    [input.source.id, runId, workId, input.sourceRecordId, sha(payload), JSON.stringify(payload), input.source.adapter_version],
  );
  const rawId = raw.rows[0]?.id;
  if (!rawId) throw new Error("raw insert failed");

  const entities = [{ kind: "CVE", key: input.entityKey, label: input.entityKey }];
  const canonical = await pool.query<{ id: string }>(
    `INSERT INTO canonical_evidence_records(
       raw_record_id,source_definition_id,source_record_id,upstream_origin_key,canonical_key,record_kind,
       received_at,entities,facts,reference_urls,semantic_boundary,adapter_version,normalization_version,
       semantic_contract_version,normalized_sha256
     ) VALUES ($1,$2,$3,$4,$5,'VULNERABILITY_RECORD',now(),$6::jsonb,'[]'::jsonb,'[]'::jsonb,$7::jsonb,
               $8,'node7-test-normalization-v1',$9,$10) RETURNING id`,
    [
      rawId,
      input.source.id,
      input.sourceRecordId,
      input.source.upstream_origin_key,
      `cve:${input.entityKey}`,
      JSON.stringify(entities),
      JSON.stringify({ represents: input.source.represents, doesNotRepresent: input.source.does_not_represent }),
      input.source.adapter_version,
      input.source.semantic_contract_version,
      sha({ entities, source: input.source.source_key, record: input.sourceRecordId }),
    ],
  );
  const canonicalId = canonical.rows[0]?.id;
  if (!canonicalId) throw new Error("canonical insert failed");

  const observationKey = sha({
    sourceKey: input.source.source_key,
    sourceRecordId: input.sourceRecordId,
    entityType: "CVE",
    entityKey: input.entityKey,
    role: "PRIMARY",
  });
  const observedTime = input.observedTime ?? null;
  const observedDate = input.observedDate ?? null;
  assert.equal(Number(observedTime !== null) + Number(observedDate !== null), 1);
  const revision = await pool.query<{ id: string }>(
    `INSERT INTO entity_observation_revisions(
       observation_key,revision_number,state,entity_key,entity_type,entity_role,source_definition_id,
       source_record_id,canonical_record_id,raw_record_id,observed_time,observed_date,time_precision,
       observation_basis,acquisition_basis,input_fingerprint
     ) VALUES ($1,1,'ACTIVE',$2,'CVE','PRIMARY',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
    [
      observationKey,
      input.entityKey,
      input.source.id,
      input.sourceRecordId,
      canonicalId,
      rawId,
      observedTime,
      observedDate,
      observedTime ? "INSTANT" : "DATE",
      input.source.observation_basis,
      input.acquisitionBasis ?? "LIVE_INCREMENTAL",
      sha({ observationKey, observedTime, observedDate }),
    ],
  );
  const revisionId = revision.rows[0]?.id;
  if (!revisionId) throw new Error("observation insert failed");
  await pool.query(
    `INSERT INTO entity_observation_heads(
       observation_key,current_revision_id,state,entity_key,entity_type,entity_role,source_definition_id,
       observed_time,observed_date,acquisition_basis,updated_at
     ) VALUES ($1,$2,'ACTIVE',$3,'CVE','PRIMARY',$4,$5,$6,$7,now())`,
    [observationKey, revisionId, input.entityKey, input.source.id, observedTime, observedDate, input.acquisitionBasis ?? "LIVE_INCREMENTAL"],
  );
  return { observationKey, revisionId, canonicalId, rawId };
}

async function insertHistory(input: {
  entityKey: string;
  source: SourceRow;
  firstSeenTime?: string;
  firstSeenDate?: string;
  basis: string;
}) {
  const firstTime = input.firstSeenTime ?? null;
  const firstDate = input.firstSeenDate ?? null;
  assert.equal(Number(firstTime !== null) + Number(firstDate !== null), 1);
  const fingerprint = sha({ entityKey: input.entityKey, firstTime, firstDate, basis: input.basis });
  const revision = await pool.query<{ id: string }>(
    `INSERT INTO entity_history_revisions(
       entity_key,entity_type,revision_number,first_seen_time,first_seen_date,last_seen_time,last_seen_date,
       first_source_definition_id,last_source_definition_id,observation_count,source_count,
       revision_acquisition_basis,input_fingerprint
     ) VALUES ($1,'CVE',1,$2,$3,$2,$3,$4,$4,1,1,$5,$6) RETURNING id`,
    [input.entityKey, firstTime, firstDate, input.source.id, input.basis, fingerprint],
  );
  const id = revision.rows[0]?.id;
  if (!id) throw new Error("history insert failed");
  await pool.query(
    `INSERT INTO entity_history_heads(
       entity_key,entity_type,current_revision_id,first_seen_time,first_seen_date,last_seen_time,last_seen_date,
       first_source_definition_id,last_source_definition_id,observation_count,source_count,
       revision_acquisition_basis,updated_at
     ) VALUES ($1,'CVE',$2,$3,$4,$3,$4,$5,$5,1,1,$6,now())`,
    [input.entityKey, id, firstTime, firstDate, input.source.id, input.basis],
  );
  return id;
}

async function retractObservation(observationKey: string): Promise<void> {
  const result = await pool.query<RetractionRow>(
    `SELECT head.current_revision_id,head.entity_key,head.entity_type,head.entity_role,head.source_definition_id,
            revision.revision_number,revision.source_record_id,revision.canonical_record_id,revision.raw_record_id,
            revision.observed_time,revision.observed_date::text,revision.time_precision,revision.observation_basis,
            revision.input_fingerprint
     FROM entity_observation_heads head
     JOIN entity_observation_revisions revision ON revision.id=head.current_revision_id
     WHERE head.observation_key=$1`,
    [observationKey],
  );
  const row = result.rows[0];
  if (!row) throw new Error("observation head missing");
  const inserted = await pool.query<{ id: string }>(
    `INSERT INTO entity_observation_revisions(
       observation_key,revision_number,state,entity_key,entity_type,entity_role,source_definition_id,
       source_record_id,canonical_record_id,raw_record_id,observed_time,observed_date,time_precision,
       observation_basis,acquisition_basis,input_fingerprint,supersedes_id
     ) VALUES ($1,$2,'RETRACTED',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'REPAIR',$14,$15) RETURNING id`,
    [
      observationKey,
      row.revision_number + 1,
      row.entity_key,
      row.entity_type,
      row.entity_role,
      row.source_definition_id,
      row.source_record_id,
      row.canonical_record_id,
      row.raw_record_id,
      row.observed_time,
      row.observed_date,
      row.time_precision,
      row.observation_basis,
      sha({ previous: row.input_fingerprint, retracted: true }),
      row.current_revision_id,
    ],
  );
  const id = inserted.rows[0]?.id;
  if (!id) throw new Error("retraction insert failed");
  await pool.query(
    `UPDATE entity_observation_heads
     SET current_revision_id=$2,state='RETRACTED',acquisition_basis='REPAIR',updated_at=now()
     WHERE observation_key=$1`,
    [observationKey, id],
  );
}


async function compositionIncrementalAcceptance(source:SourceRow):Promise<void>{
  const distinct=await ensureTestSource({sourceKey:"NODE8P_COMPOSITION_B",upstreamOriginKey:"NODE8P_COMPOSITION_ORIGIN_B",sourceClass:"CERT_CSIRT_REPORTING"});
  const entityKey="CVE-2099-7095";
  const older=await insertObservation({source,entityKey,sourceRecordId:"node8p-composition-older",observedTime:"2026-08-13T10:15:00Z"});
  const current=await insertObservation({source:distinct,entityKey,sourceRecordId:"node8p-composition-current",observedTime:"2026-08-13T11:15:00Z"});
  const c=await pool.connect();
  try{
    await c.query("BEGIN");
    const count=async(sql:string,params:unknown[]=[])=> (await c.query<{n:number}>(sql,params)).rows[0]!.n;
    await c.query("UPDATE entity_activity_outbox SET processed_at=GREATEST(clock_timestamp(),created_at) WHERE processed_at IS NULL AND NOT(entity_observation_revision_id=ANY($1::uuid[]))",[ [older.revisionId,current.revisionId] ]);
    const activity=await drainActivityOutboxTransaction(c,250);
    assert.equal(activity.processed,2);
    assert.ok(activity.queued>=2);
    for(let i=0;i<1000;i++){const result=await processActivityJobTransaction(c,"node8p-composition-fixture",true);if(!result.succeeded){assert.equal(result.attemptCount,null);break;}}
    const revisionIds=(await c.query<{id:string}>(`SELECT outbox.entity_activity_revision_id AS id
      FROM entity_composition_outbox outbox
      JOIN entity_activity_bucket_revisions revision ON revision.id=outbox.entity_activity_revision_id
      WHERE outbox.processed_at IS NULL AND revision.entity_key=$1`,[entityKey])).rows.map(row=>row.id);
    assert.ok(revisionIds.length>=2);
    const privileges=(await c.query(`SELECT has_table_privilege('baykush_projection','entity_composition_outbox','SELECT') AS read,
      has_column_privilege('baykush_projection','entity_composition_outbox','processed_at','UPDATE') AS ack,
      has_table_privilege('baykush_projection','entity_composition_outbox','INSERT,DELETE') AS direct_write,
      has_table_privilege('baykush_api','entity_composition_outbox','SELECT') AS api_read`)).rows[0];
    assert.deepEqual(privileges,{read:true,ack:true,direct_write:false,api_read:false});
    await c.query("UPDATE entity_composition_outbox SET processed_at=GREATEST(clock_timestamp(),created_at) WHERE processed_at IS NULL AND NOT(entity_activity_revision_id=ANY($1::uuid[]))",[revisionIds]);
    await c.query("SAVEPOINT composition_consumer_rollback");
    const first=await drainCompositionOutboxTransaction(c,1);
    assert.equal(first.processed,1);
    await c.query("ROLLBACK TO SAVEPOINT composition_consumer_rollback");
    assert.equal(await count("SELECT count(*)::int AS n FROM entity_composition_outbox WHERE entity_activity_revision_id=ANY($1::uuid[]) AND processed_at IS NULL",[revisionIds]),revisionIds.length);
    const drained=await drainCompositionOutboxTransaction(c,250);
    assert.equal(drained.processed,revisionIds.length);
    const process=async()=>{for(let i=0;i<1000;i++){const result=await processDiscoveryJobTransaction(c,"node8p-composition-fixture",true);if(!result.succeeded){assert.equal(result.attemptCount,null);return;}}throw new Error("Composition jobs did not converge");};
    await c.query("UPDATE node7_projection_jobs SET state='RUNNING',lease_owner='stale-discovery',lease_expires_at=now()-interval '1 second' WHERE projection_kind='DISCOVERY' AND subject_key=$1",[entityKey]);
    await process();
    const predecessor=(await c.query<{previous_activity_bucket_revision_id:string|null}>(`SELECT input.previous_activity_bucket_revision_id
      FROM discovery_finding_heads head
      JOIN discovery_finding_revisions revision ON revision.id=head.current_revision_id
      JOIN discovery_finding_inputs input ON input.finding_revision_id=revision.id
      WHERE head.entity_key=$1 AND head.finding_type='COMPOSITION_EXPANSION' AND input.current_activity_bucket_revision_id IS NOT NULL
      ORDER BY revision.window_start DESC LIMIT 10`,[entityKey])).rows;
    assert.ok(predecessor.some(row=>row.previous_activity_bucket_revision_id!==null),"composition predecessor was not resolved");
    let reconciliation=await reconcileCompositionTransaction(c,1);
    for(let i=0;i<1000&&!reconciliation.complete;i++)reconciliation=await reconcileCompositionTransaction(c,250);
    assert.equal(reconciliation.complete,true);
    assert.equal((await reconcileCompositionTransaction(c,250)).queued,0);
    console.log("NODE8P_COMPOSITION_ACCEPTANCE "+JSON.stringify({outboxRepair:true,rollback:true,partialReceipt:true,predecessorResolved:true,reconciliationComplete:true,generation:reconciliation.generation}));
    await c.query("ROLLBACK");
  }finally{await c.query("ROLLBACK").catch(()=>{});c.release();}
}

async function noveltyIncrementalAcceptance(source:SourceRow):Promise<void>{
  const historyId=await insertHistory({entityKey:"CVE-2099-7099",source,firstSeenTime:"2026-08-13T10:15:00Z",basis:"LIVE_INCREMENTAL"});
  const c=await pool.connect();
  try{
    await c.query("BEGIN");
    const count=async(sql:string,params:unknown[]=[])=> (await c.query<{n:number}>(sql,params)).rows[0]!.n;
    await c.query("UPDATE entity_novelty_outbox SET processed_at=GREATEST(clock_timestamp(),created_at) WHERE processed_at IS NULL AND entity_history_revision_id<>$1",[historyId]);
    assert.equal(await count("SELECT count(*)::int AS n FROM entity_novelty_outbox WHERE entity_history_revision_id=$1 AND processed_at IS NULL",[historyId]),1);
    const privileges=(await c.query(`SELECT has_table_privilege('baykush_projection','entity_novelty_outbox','SELECT') AS read,
       has_column_privilege('baykush_projection','entity_novelty_outbox','processed_at','UPDATE') AS ack,
       has_table_privilege('baykush_projection','entity_novelty_outbox','INSERT,DELETE') AS direct_write,
       has_table_privilege('baykush_api','entity_novelty_outbox','SELECT') AS api_read`)).rows[0];
    assert.deepEqual(privileges,{read:true,ack:true,direct_write:false,api_read:false});
    await c.query("SAVEPOINT novelty_incremental");
    assert.deepEqual(await drainNoveltyOutboxTransaction(c,250),{processed:1,queued:1});
    const result=await processDiscoveryJobTransaction(c,"node8p-novelty-fixture",true);
    assert.equal(result.succeeded,true);
    assert.equal(await count("SELECT count(*)::int AS n FROM discovery_history_projection_receipts WHERE entity_history_revision_id=$1",[historyId]),1);
    await c.query("ROLLBACK TO SAVEPOINT novelty_incremental");await c.query("RELEASE SAVEPOINT novelty_incremental");
    assert.equal(await count("SELECT count(*)::int AS n FROM entity_novelty_outbox WHERE entity_history_revision_id=$1 AND processed_at IS NULL",[historyId]),1);
    assert.deepEqual(await drainNoveltyOutboxTransaction(c,250),{processed:1,queued:1});
    assert.equal((await processDiscoveryJobTransaction(c,"node8p-novelty-fixture",true)).succeeded,true);
    let reconciliation=await reconcileNoveltyTransaction(c,1);
    for(let i=0;i<1000&&!reconciliation.complete;i++)reconciliation=await reconcileNoveltyTransaction(c,250);
    assert.equal(reconciliation.complete,true);
    assert.equal((await reconcileNoveltyTransaction(c,250)).queued,0);
    console.log("NODE8P_NOVELTY_ACCEPTANCE "+JSON.stringify({outboxRepair:true,rollback:true,parity:true,reconciliationComplete:true,generation:reconciliation.generation}));
    await c.query("ROLLBACK");
  }finally{await c.query("ROLLBACK").catch(()=>{});c.release();}
}

async function drain(workerId: string): Promise<void> {
  const telemetry = new WorkerTelemetry("DISCOVERY_WORKER");
  for (let round = 0; round < 20; round += 1) {
    const before = telemetry.snapshot();
    const activity = await telemetry.measure("activity", () => processNode7ActivityBatch({ workerId, queueLimit: 1_000, processLimit: 1_000 }));
    const convergence = await telemetry.measure("convergence", () => processNode7ConvergenceBatch({ workerId, queueLimit: 1_000, processLimit: 1_000, activityCandidateVariant: "bounded-receipts" }));
    const discovery = await telemetry.measure("discovery", () => processNode7DiscoveryBatch({ workerId, queueLimit: 1_000, processLimit: 1_000, activityCandidateVariant: "bounded-receipts" }));
    const after = telemetry.snapshot();
    for (const [stage, result] of [["activity", activity], ["convergence", convergence], ["discovery", discovery]] as const) {
      const current = after.stages[stage], prior = before.stages[stage];
      assert.ok(current && prior);
      assert.equal(current.committedEnqueued - prior.committedEnqueued, result.queued);
      assert.equal(current.committedSucceeded - prior.committedSucceeded, result.processed);
      assert.ok(current.committedClaims - prior.committedClaims >= result.processed);
      assert.ok(current.committedRetryClaims <= current.committedClaims);
      assert.equal(current.latency.count - prior.latency.count, 1);
    }
    if (activity.queued + activity.processed + convergence.queued + convergence.processed + discovery.queued + discovery.processed === 0) return;
  }
  throw new Error("NODE-7 acceptance did not drain within bounded rounds");
}

async function apiAcceptance(entityKey: string): Promise<void> {
  const token = "node7-acceptance-token-0123456789-abcdef";
  const server = createApiServer({ apiToken: token });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  try {
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;
    const unauth = await fetch(`${base}/v1/techint/discovery?range=30D`);
    assert.equal(unauth.status, 401);
    const headers = { authorization: `Bearer ${token}` };

    const discovery = await fetch(`${base}/v1/techint/discovery?range=30D`, { headers });
    assert.equal(discovery.status, 200);
    const discoveryJson = await discovery.json() as ApiEnvelopeRecord;
    assert.equal(discoveryJson.apiVersion, "v1");
    assert.equal("threatScore" in discoveryJson.data, false);

    const convergence = await fetch(`${base}/v1/techint/convergence?range=30D&limit=100`, { headers });
    assert.equal(convergence.status, 200);
    const convergenceJson = await convergence.json() as ApiEnvelopeList;
    assert.ok(Array.isArray(convergenceJson.data));

    const related = await fetch(
      `${base}/v1/techint/entities/${encodeURIComponent(entityKey)}/related-records?entityType=CVE&limit=50`,
      { headers },
    );
    assert.equal(related.status, 200);
    const relatedJson = await related.json() as RelatedEnvelope;
    assert.equal(relatedJson.data.relationshipBasis, "EXACT_CANONICAL_ENTITY_OVERLAP");
    assert.ok(relatedJson.data.records.length >= 2);

    const lineage = await fetch(
      `${base}/v1/techint/entities/${encodeURIComponent(entityKey)}/lineage?entityType=CVE&depth=3&limit=100`,
      { headers },
    );
    assert.equal(lineage.status, 200);
    const lineageJson = await lineage.json() as LineageEnvelope;
    assert.ok(lineageJson.data.nodes.length > 0);
    assert.ok(lineageJson.data.nodes.every((node) => !Object.prototype.hasOwnProperty.call(node.data, "payload")));

    const unbounded = await fetch(
      `${base}/v1/techint/entities/${encodeURIComponent(entityKey)}/lineage?entityType=CVE&depth=99&limit=100`,
      { headers },
    );
    assert.equal(unbounded.status, 400);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}


async function activityIncrementalAcceptance(source:SourceRow):Promise<void>{
  const inst=await insertObservation({source,entityKey:"CVE-2099-7091",sourceRecordId:"node8p-activity-instant",observedTime:"2026-08-13T10:15:00Z"});
  const date=await insertObservation({source,entityKey:"CVE-2099-7092",sourceRecordId:"node8p-activity-date",observedDate:"2026-08-13"});
  const ids=[inst.revisionId,date.revisionId];
  const a=await pool.connect(),b=await pool.connect();
  try{
    await a.query("BEGIN");await b.query("BEGIN");
    await a.query("SET LOCAL statement_timeout='15s'");await b.query("SET LOCAL statement_timeout='15s'");
    const [x,y]=await Promise.all([drainActivityOutboxTransaction(a,1),drainActivityOutboxTransaction(b,1)]);
    assert.equal(x.processed,1);assert.equal(y.processed,1);
  }finally{await a.query("ROLLBACK");await b.query("ROLLBACK");a.release();b.release();}
  const c=await pool.connect();
  try{
    await c.query("BEGIN");
    const count=async(sql:string,params:unknown[]=[])=> (await c.query<{n:number}>(sql,params)).rows[0]!.n;
    const pending=()=>count("SELECT count(*)::int AS n FROM entity_activity_outbox WHERE entity_observation_revision_id=ANY($1::uuid[]) AND processed_at IS NULL",[ids]);
    assert.equal(await pending(),2);
    const privileges=(await c.query(`SELECT has_table_privilege('baykush_projection','entity_activity_outbox','SELECT') AS read,
       has_column_privilege('baykush_projection','entity_activity_outbox','processed_at','UPDATE') AS ack,
       has_table_privilege('baykush_projection','entity_activity_outbox','INSERT,DELETE') AS direct_write,
       has_table_privilege('baykush_api','entity_activity_outbox','SELECT') AS api_read`)).rows[0];
    assert.deepEqual(privileges,{read:true,ack:true,direct_write:false,api_read:false});
    // Isolate only the two new outbox events; changes remain rollback-only.
    await c.query("UPDATE entity_activity_outbox SET processed_at=GREATEST(clock_timestamp(),created_at) WHERE processed_at IS NULL AND NOT(entity_observation_revision_id=ANY($1::uuid[]))",[ids]);
    const snapshot=async()=>({
      jobs:(await c.query(`SELECT idempotency_key,policy_revision_id,subject_key,resolution,window_start,window_end,state FROM node7_projection_jobs WHERE trigger_observation_revision_id=ANY($1::uuid[]) ORDER BY idempotency_key`,[ids])).rows,
      receipts:(await c.query(`SELECT entity_observation_revision_id,policy_revision_id,projection_scope FROM node7_projection_receipts WHERE entity_observation_revision_id=ANY($1::uuid[]) AND projection_kind='ENTITY_ACTIVITY' ORDER BY 1,2,3`,[ids])).rows,
      heads:(await c.query(`SELECT to_jsonb(r)-'id'-'calculated_at'-'supersedes_id' AS value FROM entity_activity_bucket_heads h JOIN entity_activity_bucket_revisions r ON r.id=h.current_revision_id WHERE h.entity_key IN ('CVE-2099-7091','CVE-2099-7092') ORDER BY h.entity_key,h.resolution,h.bucket_start`)).rows,
      inputs:(await c.query(`SELECT h.entity_key,h.resolution,h.bucket_start,i.entity_observation_revision_id FROM entity_activity_bucket_heads h JOIN entity_activity_bucket_inputs i ON i.bucket_revision_id=h.current_revision_id WHERE h.entity_key IN ('CVE-2099-7091','CVE-2099-7092') ORDER BY 1,2,3,4`)).rows,
      members:(await c.query(`SELECT h.entity_key,h.resolution,h.bucket_start,to_jsonb(m)-'bucket_revision_id' AS value FROM entity_activity_bucket_heads h JOIN entity_activity_bucket_members m ON m.bucket_revision_id=h.current_revision_id WHERE h.entity_key IN ('CVE-2099-7091','CVE-2099-7092') ORDER BY 1,2,3,m.source_definition_id`)).rows
    });
    const process=async(activeOnly:boolean)=>{
      for(let i=0;i<1000;i++){
        const result=await processActivityJobTransaction(c,"node8p-activity-fixture",activeOnly);
        if(!result.succeeded){assert.equal(result.attemptCount,null);return;}
      }
      throw new Error("Activity jobs did not converge");
    };
    await c.query("SAVEPOINT activity_legacy");
    const legacyStart=performance.now();
    await queuePendingActivityProjectionJobsTransaction(c,500);
    await process(false);
    const expected=await snapshot();
    assert.equal(expected.jobs.length,3);assert.equal(expected.receipts.length,3);assert.equal(expected.heads.length,3);
    const legacyMs=performance.now()-legacyStart;
    await c.query("ROLLBACK TO SAVEPOINT activity_legacy");await c.query("RELEASE SAVEPOINT activity_legacy");
    // Persist a single legacy scope, then prove the outbox repairs the missing scope.
    await c.query("SAVEPOINT activity_partial");
    const hour=expected.jobs.find(row=>row.subject_key==="CVE-2099-7091"&&row.resolution==="HOUR");
    assert.ok(hour);
    await c.query(`INSERT INTO node7_projection_jobs(projection_kind,subject_type,subject_key,resolution,window_start,window_end,policy_revision_id,trigger_observation_revision_id,idempotency_key)
      VALUES('ENTITY_ACTIVITY','CVE',$1,$2,$3,$4,$5,$6,$7)`,[hour.subject_key,hour.resolution,hour.window_start,hour.window_end,hour.policy_revision_id,inst.revisionId,hour.idempotency_key]);
    await c.query("UPDATE node7_projection_jobs SET state='RUNNING',lease_owner='stale-activity',lease_expires_at=now()-interval '1 second' WHERE idempotency_key=$1",[hour.idempotency_key]);
    await process(true);
    assert.equal(await count("SELECT count(*)::int AS n FROM node7_projection_receipts WHERE entity_observation_revision_id=$1 AND projection_kind='ENTITY_ACTIVITY'",[inst.revisionId]),1);
    assert.deepEqual(await drainActivityOutboxTransaction(c,250),{processed:2,queued:2});
    await process(true);
    assert.deepEqual(await snapshot(),expected);
    await c.query("ROLLBACK TO SAVEPOINT activity_partial");await c.query("RELEASE SAVEPOINT activity_partial");
    await c.query("SAVEPOINT activity_consumer_rollback");
    assert.deepEqual(await drainActivityOutboxTransaction(c,250),{processed:2,queued:3});
    assert.equal(await pending(),0);
    await c.query("ROLLBACK TO SAVEPOINT activity_consumer_rollback");await c.query("RELEASE SAVEPOINT activity_consumer_rollback");
    assert.equal(await pending(),2);
    const incrementalStart=performance.now();
    assert.deepEqual(await drainActivityOutboxTransaction(c,250),{processed:2,queued:3});
    await process(true);
    assert.deepEqual(await snapshot(),expected);
    console.log("NODE8P_ACTIVITY_WORKER_PARITY "+JSON.stringify({jobs:3,legacyMs,incrementalMs:performance.now()-incrementalStart,scope:"migrated-schema-savepoint"}));
    const convergenceIds=(await c.query<{id:string}>(`SELECT h.current_revision_id AS id FROM entity_activity_bucket_heads h
      WHERE h.entity_key IN ('CVE-2099-7091','CVE-2099-7092')`)).rows.map(row=>row.id);
    await c.query("UPDATE entity_convergence_outbox SET processed_at=GREATEST(clock_timestamp(),created_at) WHERE processed_at IS NULL AND NOT(entity_activity_revision_id=ANY($1::uuid[]))",[convergenceIds]);
    assert.equal(await count("SELECT count(*)::int AS n FROM entity_convergence_outbox WHERE entity_activity_revision_id=ANY($1::uuid[]) AND processed_at IS NULL",[convergenceIds]),3);
    const convergencePrivileges=(await c.query(`SELECT has_table_privilege('baykush_projection','entity_convergence_outbox','SELECT') AS read,
       has_column_privilege('baykush_projection','entity_convergence_outbox','processed_at','UPDATE') AS ack,
       has_table_privilege('baykush_projection','entity_convergence_outbox','INSERT,DELETE') AS direct_write,
       has_table_privilege('baykush_api','entity_convergence_outbox','SELECT') AS api_read`)).rows[0];
    assert.deepEqual(convergencePrivileges,{read:true,ack:true,direct_write:false,api_read:false});
    const convergenceProcess=async()=>{
      for(let i=0;i<1000;i++){
        const result=await processConvergenceJobTransaction(c,"node8p-convergence-fixture",true);
        if(!result.succeeded){assert.equal(result.attemptCount,null);return;}
      }
      throw new Error("Convergence jobs did not converge");
    };
    await c.query("SAVEPOINT convergence_incremental");
    const convergenceQueued=await drainConvergenceOutboxTransaction(c,250);
    assert.deepEqual(convergenceQueued,{processed:3,queued:3});
    await c.query("UPDATE node7_projection_jobs SET state='RUNNING',lease_owner='stale-convergence',lease_expires_at=now()-interval '1 second' WHERE projection_kind='CONVERGENCE' AND trigger_activity_bucket_revision_id=ANY($1::uuid[])",[convergenceIds]);
    await convergenceProcess();
    assert.equal(await count("SELECT count(*)::int AS n FROM convergence_projection_receipts WHERE activity_bucket_revision_id=ANY($1::uuid[])",[convergenceIds]),3);
    await c.query("ROLLBACK TO SAVEPOINT convergence_incremental");await c.query("RELEASE SAVEPOINT convergence_incremental");
    assert.equal(await count("SELECT count(*)::int AS n FROM entity_convergence_outbox WHERE entity_activity_revision_id=ANY($1::uuid[]) AND processed_at IS NULL",[convergenceIds]),3);
    const replayFirst=await reconcileConvergenceTransaction(c,1);
    let replay=replayFirst;
    for(let i=0;i<1000&&!replay.complete;i++) replay=await reconcileConvergenceTransaction(c,250);
    assert.equal(replay.complete,true);
    assert.equal((await reconcileConvergenceTransaction(c,250)).queued,0);
    console.log("NODE8P_CONVERGENCE_ACCEPTANCE "+JSON.stringify({outboxRepair:true,rollback:true,parity:true,reconciliationComplete:true,generation:replay.generation}));
    assert.deepEqual(await drainActivityOutboxTransaction(c,250),{processed:0,queued:0});
    // Discovery-only scaling on identical synthetic revision sets, in rolled-back trials.
    await c.query("SAVEPOINT activity_benchmark");
    const fixtureIds=(await c.query<{id:string}>(`INSERT INTO entity_observation_revisions(
      observation_key,revision_number,state,entity_key,entity_type,entity_role,source_definition_id,source_record_id,canonical_record_id,raw_record_id,
      observed_time,observed_date,time_precision,observation_basis,acquisition_basis,input_fingerprint)
      SELECT encode(digest('node8p-fixture-'||g::text,'sha256'),'hex'),1,'ACTIVE','CVE-2099-'||(8000+g),r.entity_type,r.entity_role,r.source_definition_id,r.source_record_id,r.canonical_record_id,r.raw_record_id,
      r.observed_time,r.observed_date,r.time_precision,r.observation_basis,r.acquisition_basis,encode(digest('node8p-input-'||g::text,'sha256'),'hex')
      FROM entity_observation_revisions r CROSS JOIN generate_series(1,250) g WHERE r.id=$1 RETURNING id`,[inst.revisionId])).rows.map(row=>row.id);
    assert.equal(fixtureIds.length,250);
    const samples:Array<{mode:string;elapsedMs:number;queued:number}>=[];
    let keys:string[]|null=null;
    for(const mode of ["legacy","incremental","incremental","legacy","legacy","incremental"]){
      await c.query("SAVEPOINT activity_trial");
      const start=performance.now();
      const queued=mode==="legacy"?await queuePendingActivityProjectionJobsTransaction(c,250):(await drainActivityOutboxTransaction(c,250)).queued;
      samples.push({mode,elapsedMs:performance.now()-start,queued});
      assert.equal(queued,500);
      const actual=(await c.query<{idempotency_key:string}>(`SELECT idempotency_key FROM node7_projection_jobs WHERE trigger_observation_revision_id=ANY($1::uuid[]) ORDER BY idempotency_key`,[fixtureIds])).rows.map(row=>row.idempotency_key);
      assert.equal(actual.length,500);
      if(keys===null)keys=actual;else assert.deepEqual(actual,keys);
      await c.query("ROLLBACK TO SAVEPOINT activity_trial");await c.query("RELEASE SAVEPOINT activity_trial");
    }
    console.log("NODE8P_ACTIVITY_SCALING "+JSON.stringify({revisions:250,jobs:500,samples}));
    await c.query("ROLLBACK TO SAVEPOINT activity_benchmark");await c.query("RELEASE SAVEPOINT activity_benchmark");
    // A changed timestamp must invalidate the previous hour/day, even when
    // earlier receipts and successful jobs already exist.
    await c.query("SAVEPOINT activity_shift");
    const revision=(await c.query<{id:string}>(`INSERT INTO entity_observation_revisions(
      observation_key,revision_number,state,entity_key,entity_type,entity_role,source_definition_id,source_record_id,canonical_record_id,raw_record_id,
      observed_time,observed_date,time_precision,observation_basis,acquisition_basis,input_fingerprint,supersedes_id)
      SELECT observation_key,revision_number+1,'ACTIVE',entity_key,entity_type,entity_role,source_definition_id,source_record_id,canonical_record_id,raw_record_id,
      '2026-08-14T11:15:00Z',NULL,'INSTANT',observation_basis,'REPAIR',repeat('a',64),id FROM entity_observation_revisions WHERE id=$1 RETURNING id`,[inst.revisionId])).rows[0]!.id;
    await c.query("UPDATE entity_observation_heads SET current_revision_id=$1,observed_time='2026-08-14T11:15:00Z',acquisition_basis='REPAIR' WHERE observation_key=$2",[revision,inst.observationKey]);
    assert.deepEqual(await drainActivityOutboxTransaction(c,250),{processed:1,queued:4});
    await process(true);
    assert.equal(await count("SELECT count(*)::int AS n FROM entity_activity_bucket_heads WHERE entity_key='CVE-2099-7091' AND state='EMPTY'"),2);
    assert.equal(await count("SELECT count(*)::int AS n FROM entity_activity_bucket_heads WHERE entity_key='CVE-2099-7091' AND state='ACTIVE'"),2);
    assert.equal(await count("SELECT count(*)::int AS n FROM node7_projection_receipts WHERE entity_observation_revision_id=$1 AND projection_kind='ENTITY_ACTIVITY'",[revision]),4);
    await c.query("ROLLBACK TO SAVEPOINT activity_shift");await c.query("RELEASE SAVEPOINT activity_shift");
    assert.equal(await count("SELECT count(*)::int AS n FROM entity_activity_outbox WHERE entity_observation_revision_id=$1",[revision]),0);
    // Durable replay rollback/restart and capability changes.
    await c.query("SAVEPOINT activity_cursor");
    const first=await reconcileActivityTransaction(c,1);
    await c.query("ROLLBACK TO SAVEPOINT activity_cursor");await c.query("RELEASE SAVEPOINT activity_cursor");
    assert.deepEqual(await reconcileActivityTransaction(c,1),first);
    let result=first;
    for(let i=0;i<1000&&!result.complete;i++)result=await reconcileActivityTransaction(c,250);
    assert.equal(result.complete,true);
    assert.equal((await reconcileActivityTransaction(c,250)).queued,0);
    await c.query("UPDATE node7_entity_capabilities SET convergence_enabled=false WHERE entity_type='CVE'");
    const disabled=await reconcileActivityTransaction(c,1);
    assert.equal(BigInt(disabled.generation),BigInt(result.generation)+1n);
    await c.query("UPDATE node7_entity_capabilities SET convergence_enabled=true WHERE entity_type='CVE'");
    const enabled=await reconcileActivityTransaction(c,1);
    assert.equal(BigInt(enabled.generation),BigInt(disabled.generation)+1n);
    // Explicit policy revision activation in a rolled-back scope.
    const stale=(await c.query<{id:string}>(`UPDATE node7_projection_jobs SET state='QUEUED' WHERE trigger_observation_revision_id=$1 AND projection_kind='ENTITY_ACTIVITY' AND resolution='HOUR' RETURNING id`,[inst.revisionId])).rows[0]!.id;
    const policy=(await c.query<{id:string}>(`INSERT INTO node7_derivation_policy_revisions(policy_key,revision_number,policy_version,policy_kind,config,represents,does_not_represent,policy_sha256,supersedes_revision_id)
      SELECT r.policy_key,r.revision_number+1,'node8p-activity-acceptance',r.policy_kind,r.config,r.represents,r.does_not_represent,repeat('0',64),r.id
      FROM node7_derivation_policy_heads h JOIN node7_derivation_policy_revisions r ON r.id=h.current_revision_id WHERE h.policy_key='CONVERGENCE' RETURNING id`)).rows[0]!.id;
    let activated=await reconcileActivityTransaction(c,250);
    assert.equal(BigInt(activated.generation),BigInt(enabled.generation)+1n);
    for(let i=0;i<1000&&!activated.complete;i++)activated=await reconcileActivityTransaction(c,250);
    assert.equal(activated.complete,true);
    await process(true);
    assert.equal(await count(`SELECT count(*)::int AS n FROM entity_activity_bucket_heads h JOIN entity_activity_bucket_revisions r ON r.id=h.current_revision_id WHERE h.entity_key IN ('CVE-2099-7091','CVE-2099-7092') AND r.policy_revision_id=$1`,[policy]),3);
    assert.equal(await count("SELECT count(*)::int AS n FROM node7_projection_jobs WHERE id=$1 AND state='QUEUED'",[stale]),1);
    console.log("NODE8P_ACTIVITY_ACCEPTANCE "+JSON.stringify({concurrentClaims:true,rollback:true,windowCorrection:true,policyActivation:true,capabilityReactivation:true,rolePrivileges:true}));
    await c.query("ROLLBACK");
  }finally{await c.query("ROLLBACK").catch(()=>{});c.release();}
}

async function main(): Promise<void> {
  const workerId = `node7-acceptance-${process.pid}`;
  const sharedA = await ensureTestSource({
    sourceKey: "NODE7_TEST_SHARED_A",
    upstreamOriginKey: "NODE7_SHARED_ORIGIN",
    sourceClass: "OFFICIAL_ADVISORY",
  });
  const sharedB = await ensureTestSource({
    sourceKey: "NODE7_TEST_SHARED_B",
    upstreamOriginKey: "NODE7_SHARED_ORIGIN",
    sourceClass: "CERT_CSIRT_REPORTING",
  });
  const distinct = await ensureTestSource({
    sourceKey: "NODE7_TEST_DISTINCT",
    upstreamOriginKey: "NODE7_DISTINCT_ORIGIN",
    sourceClass: "VULNERABILITY_DATABASE",
  });

  const now = new Date();
  now.setUTCMinutes(10, 0, 0);
  const later = new Date(now.getTime() + 20 * 60 * 1_000);

  await insertObservation({ source: sharedA, entityKey: "CVE-2099-7001", sourceRecordId: "same-a", observedTime: now.toISOString() });
  await insertObservation({ source: sharedB, entityKey: "CVE-2099-7001", sourceRecordId: "same-b", observedTime: later.toISOString() });
  await insertObservation({ source: sharedA, entityKey: "CVE-2099-7002", sourceRecordId: "multi-a", observedTime: now.toISOString() });
  const multiB = await insertObservation({ source: distinct, entityKey: "CVE-2099-7002", sourceRecordId: "multi-b", observedTime: later.toISOString() });

  const date = now.toISOString().slice(0, 10);
  await insertObservation({ source: sharedA, entityKey: "CVE-2099-7003", sourceRecordId: "date-a", observedDate: date });
  await insertObservation({ source: distinct, entityKey: "CVE-2099-7003", sourceRecordId: "date-b", observedDate: date });

  const previousHour = new Date(now.getTime() - 60 * 60 * 1_000);
  const currentHour = new Date(now.getTime() + 5 * 60 * 1_000);
  await insertObservation({ source: sharedA, entityKey: "CVE-2099-7004", sourceRecordId: "composition-old", observedTime: previousHour.toISOString() });
  await insertObservation({ source: sharedA, entityKey: "CVE-2099-7004", sourceRecordId: "composition-current-a", observedTime: currentHour.toISOString() });
  await insertObservation({ source: distinct, entityKey: "CVE-2099-7004", sourceRecordId: "composition-current-b", observedTime: new Date(currentHour.getTime() + 5 * 60 * 1_000).toISOString() });

  await insertHistory({ entityKey: "CVE-2099-7010", source: sharedA, firstSeenTime: now.toISOString(), basis: "LIVE_INCREMENTAL" });
  await insertHistory({ entityKey: "CVE-2099-7011", source: sharedA, firstSeenDate: "2020-01-01", basis: "HISTORICAL_BACKFILL" });

  await drain(workerId);

  const same = await pool.query<{ finding_type: string }>(
    `SELECT finding_type FROM convergence_finding_heads WHERE entity_key='CVE-2099-7001' AND state='ACTIVE'`,
  );
  const sameTypes = new Set(same.rows.map((row) => row.finding_type));
  assert.ok(sameTypes.has("SOURCE_SYSTEM_OVERLAP"));
  assert.ok(sameTypes.has("CROSS_CLASS_CONVERGENCE"));
  assert.equal(sameTypes.has("MULTI_ORIGIN_CONVERGENCE"), false);
  assert.equal(sameTypes.has("CONCURRENT_MOVEMENT"), false);

  const multi = await pool.query<{ finding_type: string }>(
    `SELECT finding_type FROM convergence_finding_heads WHERE entity_key='CVE-2099-7002' AND state='ACTIVE'`,
  );
  const multiTypes = new Set(multi.rows.map((row) => row.finding_type));
  assert.ok(multiTypes.has("SOURCE_SYSTEM_OVERLAP"));
  assert.ok(multiTypes.has("MULTI_ORIGIN_CONVERGENCE"));
  assert.ok(multiTypes.has("CROSS_CLASS_CONVERGENCE"));
  assert.ok(multiTypes.has("CONCURRENT_MOVEMENT"));

  const dateResult = await pool.query<{ finding_type: string }>(
    `SELECT finding_type FROM convergence_finding_heads WHERE entity_key='CVE-2099-7003' AND state='ACTIVE'`,
  );
  const dateTypes = new Set(dateResult.rows.map((row) => row.finding_type));
  assert.ok(dateTypes.has("MULTI_ORIGIN_CONVERGENCE"));
  assert.equal(dateTypes.has("CONCURRENT_MOVEMENT"), false);

  const novelty = await pool.query<{ entity_key: string; finding_type: string }>(
    `SELECT entity_key,finding_type FROM discovery_finding_heads
     WHERE entity_key IN ('CVE-2099-7010','CVE-2099-7011') AND state='ACTIVE'`,
  );
  assert.equal(novelty.rows.find((row) => row.entity_key === "CVE-2099-7010")?.finding_type, "NEW_ENTITY");
  assert.equal(novelty.rows.find((row) => row.entity_key === "CVE-2099-7011")?.finding_type, "HISTORICAL_DISCOVERY");

  const composition = await pool.query<{
    new_upstream_origin_count: number;
    new_source_definition_count: number;
  }>(
    `SELECT revision.new_upstream_origin_count,revision.new_source_definition_count
     FROM discovery_finding_heads head
     JOIN discovery_finding_revisions revision ON revision.id=head.current_revision_id
     WHERE head.entity_key='CVE-2099-7004' AND head.finding_type='COMPOSITION_EXPANSION' AND head.state='ACTIVE'
     ORDER BY head.window_start DESC LIMIT 1`,
  );
  assert.ok(composition.rows[0]);
  assert.ok((composition.rows[0]?.new_upstream_origin_count ?? 0) >= 1);
  assert.ok((composition.rows[0]?.new_source_definition_count ?? 0) >= 1);

  const beforeReplay = await pool.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM convergence_finding_revisions WHERE entity_key='CVE-2099-7002'`,
  );
  await drain(workerId);
  const afterReplay = await pool.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM convergence_finding_revisions WHERE entity_key='CVE-2099-7002'`,
  );
  assert.equal(afterReplay.rows[0]?.count, beforeReplay.rows[0]?.count);

  await retractObservation(multiB.observationKey);
  await drain(workerId);
  const afterRetraction = await pool.query<{ state: string }>(
    `SELECT state FROM convergence_finding_heads WHERE entity_key='CVE-2099-7002'`,
  );
  assert.ok(afterRetraction.rows.every((row) => row.state === "RETRACTED"));

  await apiAcceptance("CVE-2099-7001");
  if(process.env.NODE8P_ACTIVITY_ACCEPTANCE_CONFIRMED==="true") { await activityIncrementalAcceptance(sharedA); await noveltyIncrementalAcceptance(sharedA); await compositionIncrementalAcceptance(sharedA); }
  console.log(JSON.stringify({
    schemaVersion: "NODE7_POSTGRES_ACCEPTANCE_V1",
    accepted: true,
    sameUpstream: { sourceSystemOverlap: true, multiOrigin: false },
    multiOrigin: { sourceSystemOverlap: true, multiOrigin: true, crossClass: true, concurrent: true },
    datePrecision: { multiOrigin: true, concurrent: false },
    novelty: { current: "NEW_ENTITY", historical: "HISTORICAL_DISCOVERY" },
    compositionExpansion: true,
    replayIdempotent: true,
    retractionRecomputed: true,
    api: { authBoundary: true, controlledBounds: true, relatedRecords: true, lineageNoRawPayload: true },
  }, null, 2));
}

try {
  await main();
} finally {
  await pool.end();
}
