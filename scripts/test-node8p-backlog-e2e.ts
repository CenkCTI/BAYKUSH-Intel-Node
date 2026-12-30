import assert from "node:assert/strict";
import { randomBytes, createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Client } from "pg";

const modes = ["legacy","dual","replay"] as const;
type Mode=typeof modes[number];
const baseUrl="postgres://baykush:baykush@127.0.0.1:5432/baykush";
const cloneName=/^node8p_4d_[a-f0-9]{12}_(seed|legacy|dual|replay)$/u;
const marker="NODE8P_BACKLOG_WORKER ";
function checkedName(name:string):string {
  assert.match(name,cloneName);return '"'+name+'"';
}
function cloneUrl(name:string):string {
  checkedName(name);return baseUrl.replace(/baykush$/u,name);
}
interface Snapshot {count:number;digest:string}
interface WorkerResult {mode:Mode;elapsedMs:number;discoveryMs:number;projected:number;coverage:number;novelty:number;coverageBuckets:number;measurementBuckets:number;relations:Record<string,Snapshot>}

async function worker(mode:Mode):Promise<void>{
  const {pool,withTransaction}=await import("../src/db/pool.js");
  try{
    const {discoverProjectionJobs,projectionTick}=await import("../src/measurement/projection/runtime.js");
    const {discoverCoverageJobs,reconcileCoverageJobTick,coverageAggregationTick}=await import("../src/measurement/coverage/runtime.js");
    const {aggregationTick}=await import("../src/measurement/aggregation/engine.js");
    const {syncNoveltyFacts,drainNoveltyOutboxTransaction,reconcileNoveltyCalculationTransaction}=await import("../src/measurement/entities/novelty.js");
    const {drainCanonicalOutboxTransaction}=await import("../src/measurement/projection/incremental-canonical.js");
    const {drainRawOutboxTransaction}=await import("../src/measurement/projection/incremental-raw.js");
    const {drainCoverageOutboxTransaction}=await import("../src/measurement/coverage/incremental.js");
    const {initialBacklogCursor,replayMeasurementBacklogPage}=await import("../src/measurement/backlog-replay.js");
    const snapshot=async(sql:string):Promise<Snapshot>=>{
      const {rows}=await pool.query<{row:unknown}>(`SELECT to_jsonb(t) AS row FROM (${sql}) t ORDER BY to_jsonb(t)::text`);
      return {count:rows.length,digest:createHash("sha256").update(JSON.stringify(rows)).digest("hex")};
    };
    const drained=async(label:string,tick:()=>Promise<number>):Promise<number>=>{
      let total=0;
      for(let pass=0;pass<20_000;pass++){
        const count=await tick();total+=count;if(!count)return total;
      }
      throw new Error(label+" did not converge");
    };
    const checkpoints=()=>snapshot("SELECT * FROM source_checkpoints");
    const originalCheckpoints=await checkpoints();
    const started=performance.now();
    if(mode!=="legacy"){
      await drained("canonical outbox",async()=> (await withTransaction(c=>drainCanonicalOutboxTransaction(c,250))).processed);
      await drained("raw outbox",async()=> (await withTransaction(c=>drainRawOutboxTransaction(c,250))).processed);
      await drained("coverage outbox",async()=> (await withTransaction(c=>drainCoverageOutboxTransaction(c,250))).processed);
    }
    if(mode==="replay"){
      for(const target of ["canonical","raw","coverage"] as const){
        let cursor=initialBacklogCursor();
        for(let i=0;i<1000&&!cursor.complete;i++){
          const next=await withTransaction(c=>replayMeasurementBacklogPage(c,target,cursor,25));
          cursor=next.cursor;
        }
        assert.equal(cursor.complete,true);
      }
    }else{
      await drained("legacy projection discovery",()=>discoverProjectionJobs(250));
      await drained("legacy coverage discovery",()=>discoverCoverageJobs(250));
    }
    const discoveryMs=performance.now()-started;
    assert.equal(await discoverProjectionJobs(1),0,"Residual projection input");
    assert.equal(await discoverCoverageJobs(1),0,"Residual coverage input");
    const projected=await drained("projection",async()=>Number(await projectionTick("node8p-4d",mode==="replay"?"replay-chronological":"legacy")));
    const coverage=await drained("coverage",async()=>Number(await reconcileCoverageJobTick("node8p-4d")));
    let novelty=0;
    if(mode!=="legacy"){
      novelty+=await drained("novelty outbox",()=>withTransaction(c=>drainNoveltyOutboxTransaction(c,100,true)));
      // In each clone the active calculations have a pending historical reconciliation.
      // A zero-size page can complete a cursor or advance over ineligible rows.
      for(let i=0;i<1000;i++){
        novelty+=await withTransaction(c=>reconcileNoveltyCalculationTransaction(c,100));
        const pending=await pool.query("SELECT 1 FROM novelty_calculation_reconciliation r JOIN measurement_definition_heads h ON h.active_calculation_id=r.measurement_calculation_id WHERE r.state<>'COMPLETE' LIMIT 1");
        if(!pending.rowCount)break;
        assert.ok(i<999,"Novelty reconciliation must converge");
      }
    }
    if(mode!=="replay")novelty+=await drained("legacy novelty",()=>syncNoveltyFacts(100));
    const coverageBuckets=await drained("coverage aggregation",async()=>Number(await coverageAggregationTick("node8p-4d")));
    const measurementBuckets=await drained("measurement aggregation",async()=>Number(await aggregationTick("node8p-4d")));
    const elapsedMs=performance.now()-started;
    const pending=await pool.query(`SELECT 'projection' AS queue,state,failure_code,failure_message FROM measurement_projection_jobs WHERE state IN ('QUEUED','RUNNING','FAILED')
      UNION ALL SELECT 'coverage',state,failure_code,failure_message FROM coverage_reconciliation_jobs WHERE state IN ('QUEUED','RUNNING','FAILED')`);
    assert.deepEqual(pending.rows,[],"Projection and coverage must drain without errors");
    assert.equal((await pool.query("SELECT 1 FROM measurement_dirty_buckets UNION ALL SELECT 1 FROM source_coverage_dirty_buckets LIMIT 1")).rowCount,0);
    assert.deepEqual(await checkpoints(),originalCheckpoints);
    assert.ok(projected>0&&coverage>0&&coverageBuckets>0&&measurementBuckets>0,"Fixture must exercise committed workers");
    // Stable logical identities only: generated UUIDs, lease and processing
    // timestamps are not equivalent between independent database executions.
    // Preserve end-state facts, source provenance and all aggregate values.
    const queries:Record<string,string>={
      projectionJobs:`SELECT measurement_calculation_id,target_kind,raw_record_id,canonical_record_id,source_definition_id,projector_key,state,attempt_count FROM measurement_projection_jobs`,
      coverageJobs:`SELECT collection_run_id,source_definition_id,state,attempt_count FROM coverage_reconciliation_jobs`,
      factHeads:`SELECT f.measurement_calculation_id,f.fact_key,f.fact_state,f.source_definition_id,f.fact_kind,f.event_time,f.event_date,f.time_precision,f.numeric_value,f.entity_key,f.entity_type,f.dimensions,f.acquisition_basis,f.source_model_version FROM measurement_fact_heads h JOIN measurement_facts f ON f.id=h.current_fact_id`,
      factProvenance:`SELECT f.measurement_calculation_id,f.fact_key,i.input_role,i.raw_record_id,i.canonical_record_id,i.collection_run_id,e.entity_type,e.entity_key,e.first_seen_time,e.first_seen_date FROM measurement_fact_heads h JOIN measurement_facts f ON f.id=h.current_fact_id JOIN measurement_fact_inputs i ON i.measurement_fact_id=f.id LEFT JOIN entity_history_revisions e ON e.id=i.entity_history_revision_id`,
      historyHeads:`SELECT to_jsonb(h)-'current_revision_id'-'updated_at' AS value FROM entity_history_heads h`,
      observationHeads:`SELECT to_jsonb(r)-'id'-'created_at'-'supersedes_id'-'revision_number' AS value FROM entity_observation_heads h JOIN entity_observation_revisions r ON r.id=h.current_revision_id`,
      receipts:`SELECT DISTINCT r.measurement_calculation_id,e.entity_key,e.entity_type,e.first_seen_time,e.first_seen_date,e.first_source_definition_id FROM entity_history_measurement_receipts r JOIN entity_history_revisions e ON e.id=r.entity_history_revision_id`,
      windows:`SELECT to_jsonb(w)-'id'-'created_at' AS value FROM source_acquisition_windows w`,
      coverageBuckets:`SELECT to_jsonb(r)-'id'-'calculated_at'-'supersedes_revision_id'-'input_fingerprint'-'revision_number'-'evaluation_state' AS value FROM source_coverage_bucket_heads h JOIN source_coverage_bucket_revisions r ON r.id=h.current_revision_id`,
      measurementBuckets:`SELECT to_jsonb(r)-'id'-'calculated_at'-'supersedes_revision_id'-'input_fingerprint'-'coverage_input_fingerprint'-'revision_number'-'revision_reason'-'bucket_state' AS value FROM measurement_bucket_heads h JOIN measurement_bucket_revisions r ON r.id=h.current_revision_id`,
      distributions:`SELECT h.measurement_calculation_id,h.granularity,h.bucket_start,h.scope_key,to_jsonb(d)-'bucket_revision_id' AS value FROM measurement_bucket_heads h JOIN measurement_distribution_values d ON d.bucket_revision_id=h.current_revision_id`
    };
    const relations:Record<string,Snapshot>={};
    for(const [name,sql] of Object.entries(queries))relations[name]=await snapshot(sql);
    const result:WorkerResult={mode,elapsedMs,discoveryMs,projected,coverage,novelty,coverageBuckets,measurementBuckets,relations};
    console.log(marker+JSON.stringify(result));
  }finally{await pool.end();}
}
async function parent():Promise<void>{
  assert.equal(process.env.DATABASE_URL,baseUrl,"Only the disposable CI service database is accepted");
  const prefix="node8p_4d_"+randomBytes(6).toString("hex");
  const seed=prefix+"_seed";
  const created:string[]=[];
  const admin=new Client({connectionString:baseUrl.replace(/baykush$/u,"postgres")});
  await admin.connect();
  try{
    await admin.query("CREATE DATABASE "+checkedName(seed)+" TEMPLATE baykush");created.push(seed);
    const fixture=new Client({connectionString:cloneUrl(seed)});
    await fixture.connect();
    try{
      // All input records are pre-existing, deterministic CI fixtures. Simulate
      // disabled-source acknowledgement and historical backlog only in the clone.
      await fixture.query("UPDATE source_definitions SET enabled=true WHERE source_key IN ('TEST_SYNTHETIC','CISA_KEV','NVD_CVE','FIRST_EPSS','THREATFOX','MALWAREBAZAAR')");
      for(const table of ["canonical_measurement_outbox","raw_measurement_outbox","coverage_run_outbox"]){
        await fixture.query(`UPDATE ${table} SET processed_at=GREATEST(clock_timestamp(),created_at) WHERE processed_at IS NULL AND ctid<>(SELECT ctid FROM ${table} WHERE processed_at IS NULL ORDER BY created_at,ctid LIMIT 1)`);
      }
      await fixture.query("UPDATE novelty_calculation_reconciliation r SET state='PENDING',completed_at=NULL,cursor_entity_type=NULL,cursor_entity_key=NULL FROM measurement_definition_heads h WHERE h.active_calculation_id=r.measurement_calculation_id");
    }finally{await fixture.end();}
    let expected:WorkerResult|undefined;
    for(const mode of modes){
      const db=prefix+"_"+mode;
      await admin.query("CREATE DATABASE "+checkedName(db)+" TEMPLATE "+checkedName(seed));created.push(db);
      const child=spawnSync(process.execPath,["--import","tsx",fileURLToPath(import.meta.url),mode],{env:{...process.env,DATABASE_URL:cloneUrl(db)},encoding:"utf8",timeout:180_000});
      // This output is exclusively from the CI fixture database.
      if(child.stderr)console.error(child.stderr);
      assert.equal(child.status,0,child.error?.message??"Worker acceptance failed");
      const line=child.stdout.split("\n").find(value=>value.startsWith(marker));
      assert.ok(line,"Missing worker acceptance result");
      console.log(line);
      const actual=JSON.parse(line.slice(marker.length)) as WorkerResult;
      assert.equal(actual.mode,mode);
      if(expected){
        for(const [name,relation] of Object.entries(expected.relations)){
          assert.deepEqual(actual.relations[name],relation,"Committed worker parity: "+mode+" / "+name);
        }
      }else expected=actual;
      console.log("NODE8P_BACKLOG_WORKER_ACCEPTED "+mode);
    }
  }finally{
    try{for(const name of created.reverse())await admin.query("DROP DATABASE "+checkedName(name)+" WITH (FORCE)");}
    finally{await admin.end();}
  }
}
async function run():Promise<void>{
  assert.equal(process.env.NODE8P_BACKLOG_E2E_CONFIRMED,"true");
  assert.equal(process.env.GITHUB_ACTIONS,"true");
  assert.equal(process.env.CI,"true");
  const mode=process.argv[2] as Mode|undefined;
  if(mode===undefined){await parent();return;}
  assert.ok(modes.includes(mode));
  const db=new URL(process.env.DATABASE_URL??"").pathname.slice(1);
  assert.equal(process.env.DATABASE_URL,cloneUrl(db));
  assert.ok(db.endsWith("_"+mode));
  await worker(mode);
}
await run();
