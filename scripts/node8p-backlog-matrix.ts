import assert from "node:assert/strict";
import type { Client } from "pg";
import { initialBacklogCursor,replayMeasurementBacklogPage,type BacklogTarget } from "../src/measurement/backlog-replay.js";
import { drainCanonicalOutboxTransaction } from "../src/measurement/projection/incremental-canonical.js";
import { drainRawOutboxTransaction } from "../src/measurement/projection/incremental-raw.js";
import { drainCoverageOutboxTransaction } from "../src/measurement/coverage/incremental.js";
import { discoverCoverageJobsTransaction } from "../src/measurement/coverage/runtime.js";
import { enqueueProjectionCandidates,RAW_MEASUREMENT_KEYS } from "../src/measurement/projection/candidate-sql.js";

type Mode="legacy"|"dual"|"outbox"|"replay";
const targets:BacklogTarget[]=["canonical","raw","coverage"];
const batch=250;
const maxPasses=5000;
const fixtureTables=["source_definitions","raw_source_records","canonical_evidence_records","measurement_definitions",
  "measurement_calculation_versions","measurement_definition_heads","measurement_projection_jobs"];

/** Caller has a migrated-schema temporary fixture inside a disposable transaction. */
export async function testMeasurementBacklogMatrix(client:Client,history:number):Promise<void>{
  assert.equal(process.env.NODE8P_SQL_FIXTURE_CONFIRMED,"true");
  for(const name of fixtureTables){
    const row=(await client.query<{temporary:boolean}>(
      "SELECT relpersistence='t' AND relnamespace=pg_my_temp_schema() AS temporary FROM pg_class WHERE oid=to_regclass($1)",[name])).rows[0];
    assert.equal(row?.temporary,true,"Refuse writes outside the temporary fixture: "+name);
  }
  await client.query("SAVEPOINT node8p_backlog_matrix");
  try{
    for(const table of ["canonical_measurement_outbox","raw_measurement_outbox","coverage_run_outbox","collection_runs","coverage_reconciliation_jobs"]){
      // Deliberately omit IF NOT EXISTS; an unexpected relation is a test failure.
      await client.query(`CREATE TEMP TABLE ${table} (LIKE public.${table} INCLUDING ALL) ON COMMIT DROP`);
    }
    await client.query(`INSERT INTO collection_runs(id,source_definition_id,trigger,purpose,state,idempotency_key,created_at,finished_at)
      SELECT md5('backlog-run-'||g)::uuid,md5('source-'||(1+g%4))::uuid,'TEST','LIVE_INCREMENTAL',
      CASE WHEN g%10=1 THEN 'RUNNING' ELSE (ARRAY['SUCCEEDED','FAILED','PARTIAL','CANCELLED'])[1+g%4] END,
      'backlog-run-'||g,timestamp '2026-01-01'+g*interval '1 millisecond',
      CASE WHEN g%10=1 THEN NULL ELSE timestamp '2026-01-02' END FROM generate_series(1,$1::integer) g`,[history]);
    await client.query(`INSERT INTO coverage_reconciliation_jobs(collection_run_id,source_definition_id,state)
      SELECT id,source_definition_id,(ARRAY['QUEUED','RUNNING','SUCCEEDED','FAILED','CANCELLED'])[1+get_byte(uuid_send(id),0)%5]
      FROM collection_runs WHERE state IN ('SUCCEEDED','FAILED','PARTIAL','CANCELLED')`);
    // Preserve all existing states and retry metadata, not merely success rows.
    for(const table of ["measurement_projection_jobs","coverage_reconciliation_jobs"]){
      await client.query(`UPDATE ${table} SET attempt_count=2,lease_owner=CASE WHEN state='RUNNING' THEN 'fixture-owner' ELSE NULL END,
        failure_code=CASE WHEN state='FAILED' THEN 'fixture-error' ELSE NULL END`);
    }
    for(const table of ["collection_runs","coverage_reconciliation_jobs","measurement_projection_jobs"])await client.query("ANALYZE "+table);
    async function baselineIds(){
      return new Set((await client.query<{id:string}>(`SELECT id FROM measurement_projection_jobs UNION ALL SELECT id FROM coverage_reconciliation_jobs`)).rows.map(r=>r.id));
    }
    async function snapshot(existing:Set<string>){
      const projection=await client.query(`SELECT id,measurement_calculation_id,target_kind,raw_record_id,canonical_record_id,source_definition_id,
        projector_key,state,attempt_count,lease_owner,failure_code,output_fact_count FROM measurement_projection_jobs
        ORDER BY measurement_calculation_id,target_kind,raw_record_id,canonical_record_id`);
      const coverage=await client.query(`SELECT id,collection_run_id,source_definition_id,state,attempt_count,lease_owner,failure_code
        FROM coverage_reconciliation_jobs ORDER BY collection_run_id`);
      const normalize=(rows:Record<string,unknown>[])=>rows.map(({id,...rest})=>({existingId:existing.has(String(id))?id:null,...rest}));
      return {projection:normalize(projection.rows),coverage:normalize(coverage.rows)};
    }
    async function enqueueDelta(count:number,eventCount:number){
      await client.query(`DELETE FROM measurement_projection_jobs j USING canonical_evidence_records c WHERE j.canonical_record_id=c.id AND c.source_record_id::int<=$1`,[count]);
      await client.query(`DELETE FROM measurement_projection_jobs j USING raw_source_records r WHERE j.raw_record_id=r.id AND r.source_record_id::int<=$1`,[count]);
      await client.query(`DELETE FROM coverage_reconciliation_jobs j USING collection_runs r WHERE j.collection_run_id=r.id AND split_part(r.idempotency_key,'-',3)::int<=$1`,[count]);
      await client.query(`INSERT INTO canonical_measurement_outbox(canonical_record_id,created_at) SELECT id,created_at FROM canonical_evidence_records WHERE source_record_id::int<=$1`,[eventCount]);
      await client.query(`INSERT INTO raw_measurement_outbox(raw_record_id,created_at) SELECT id,created_at FROM raw_source_records WHERE source_record_id::int<=$1`,[eventCount]);
      // Include running events to model a terminal run reopening before claim.
      await client.query(`INSERT INTO coverage_run_outbox(collection_run_id,created_at) SELECT id,created_at FROM collection_runs WHERE split_part(idempotency_key,'-',3)::int<=$1`,[eventCount]);
      for(const table of ["canonical_measurement_outbox","raw_measurement_outbox","coverage_run_outbox","measurement_projection_jobs","coverage_reconciliation_jobs"])await client.query("ANALYZE "+table);
    }
    async function run(mode:Mode,existing:Set<string>){
      const cursors={canonical:initialBacklogCursor(),raw:initialBacklogCursor(),coverage:initialBacklogCursor()};
      let enqueued=0,acknowledged=0,inspected=0,passes=0;
      const elapsedPerPass:number[]=[];
      const started=performance.now();
      while(passes<maxPasses){
        const passStart=performance.now();
        let delta=0,acks=0,scan=0;
        if(mode!=="legacy"){
          for(const consume of [drainCanonicalOutboxTransaction,drainRawOutboxTransaction,drainCoverageOutboxTransaction]){
            const result=await consume(client,batch);
            assert.ok(result.processed<=batch);
            delta+=result.enqueued;acks+=result.processed;
          }
        }
        if(mode==="legacy"||mode==="dual"){
          delta+=await enqueueProjectionCandidates((sql,values)=>client.query(sql,values),batch);
          delta+=await discoverCoverageJobsTransaction(client,batch);
        }
        if(mode==="replay"){
          for(const target of targets){
            const page=await replayMeasurementBacklogPage(client,target,cursors[target],batch);
            assert.ok(page.inspected<=batch);
            cursors[target]=page.cursor;
            delta+=page.enqueued;scan+=page.inspected;
          }
        }
        enqueued+=delta;acknowledged+=acks;inspected+=scan;passes++;
        elapsedPerPass.push(performance.now()-passStart);
        if(delta===0&&acks===0&&(mode!=="replay"||targets.every(t=>cursors[t].complete)))break;
      }
      const elapsedMs=performance.now()-started;
      assert.ok(passes<maxPasses,"Bounded backlog did not converge");
      if(mode!=="legacy"){
        for(const table of ["canonical_measurement_outbox","raw_measurement_outbox"]){
          assert.equal((await client.query(`SELECT 1 FROM ${table} WHERE processed_at IS NULL LIMIT 1`)).rowCount,0);
        }
        assert.equal((await client.query(`SELECT 1 FROM coverage_run_outbox o JOIN collection_runs r ON r.id=o.collection_run_id
          WHERE o.processed_at IS NULL AND r.state IN ('SUCCEEDED','FAILED','PARTIAL','CANCELLED') LIMIT 1`)).rowCount,0);
        assert.equal((await client.query(`SELECT 1 FROM coverage_run_outbox o JOIN collection_runs r ON r.id=o.collection_run_id
          WHERE o.processed_at IS NOT NULL AND r.state='RUNNING' LIMIT 1`)).rowCount,0);
      }
      const state=await snapshot(existing);
      const oldCount=existing.size;
      assert.equal(state.projection.length+state.coverage.length-oldCount,enqueued,"Exact new job count");
      const sorted=elapsedPerPass.sort((a,b)=>a-b);
      return {state,metrics:{mode,enqueued,acknowledged,inspected,passes,elapsedMs,p95PassMs:sorted[Math.ceil(sorted.length*.95)-1]??0}};
    }
    for(const scenario of ["empty","small-delta","historical-backlog","activation-reactivation"] as const){
      await client.query("SAVEPOINT node8p_backlog_scenario");
      try{
        if(scenario==="small-delta")await enqueueDelta(24,24);
        if(scenario==="historical-backlog")await enqueueDelta(Math.floor(history/2),64);
        if(scenario==="activation-reactivation"){
          await client.query(`UPDATE measurement_definition_heads h SET active_calculation_id=c.id
            FROM measurement_calculation_versions c WHERE c.measurement_definition_id=h.active_definition_id AND c.calculation_version='v2'
            AND h.measurement_key=$1`,[RAW_MEASUREMENT_KEYS[0]]);
          await client.query("UPDATE source_definitions SET enabled=true WHERE source_key='fixture-4'");
        }
        const existing=await baselineIds();
        const modes:Mode[]=scenario==="empty"||scenario==="small-delta"?["legacy","dual","outbox"]:["legacy","dual","outbox","replay"];
        let expected:Awaited<ReturnType<typeof snapshot>>|undefined;
        const results=[];
        for(let round=0;round<3;round++){
          for(const mode of round%2===0?modes:[...modes].reverse()){
            await client.query("SAVEPOINT node8p_backlog_variant");
            try{
              const result=await run(mode,existing);
              if(mode==="legacy"){
                if(expected)assert.deepEqual(result.state,expected);
                else expected=result.state;
              } else{
                assert.ok(expected,"Initial legacy oracle must precede candidates");
                if(mode==="outbox"&&(scenario==="historical-backlog"||scenario==="activation-reactivation")){
                  const seen=new Set([...expected.projection,...expected.coverage].map(row=>JSON.stringify(row)));
                  assert.ok([...result.state.projection,...result.state.coverage].every(row=>seen.has(JSON.stringify(row))),"Outbox must not add ineligible identities");
                  assert.ok(result.state.projection.length+result.state.coverage.length<expected.projection.length+expected.coverage.length,"Historical gap must block outbox-only cutover");
                }else assert.deepEqual(result.state,expected,"Exact job identity/state parity");
              }
              results.push({round,...result.metrics,projectionJobs:result.state.projection.length,coverageJobs:result.state.coverage.length});
            }finally{
              await client.query("ROLLBACK TO SAVEPOINT node8p_backlog_variant");
              await client.query("RELEASE SAVEPOINT node8p_backlog_variant");
            }
          }
        }
        console.log("NODE8P_BACKLOG_MATRIX "+JSON.stringify({scenario,historyPerInput:history,batch,samples:results,scope:"temporary-migrated-schema-savepoint",parity:true}));
      }finally{
        await client.query("ROLLBACK TO SAVEPOINT node8p_backlog_scenario");
        await client.query("RELEASE SAVEPOINT node8p_backlog_scenario");
      }
    }
  }finally{
    await client.query("ROLLBACK TO SAVEPOINT node8p_backlog_matrix");
    await client.query("RELEASE SAVEPOINT node8p_backlog_matrix");
  }
}
