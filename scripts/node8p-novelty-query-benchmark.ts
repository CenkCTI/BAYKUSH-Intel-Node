import assert from "node:assert/strict";
import { Client } from "pg";
import { NOVELTY_RECONCILIATION_HEADS_FIRST_SQL, NOVELTY_RECONCILIATION_HEADS_AFTER_SQL } from "../src/measurement/entities/novelty-sql.js";
const url=new URL(process.env.DATABASE_URL??"");
assert.equal(process.env.NODE8P_SQL_FIXTURE_CONFIRMED,"true");
assert.ok(["localhost","127.0.0.1","[::1]"].includes(url.hostname));
const db=new Client({connectionString:url.toString(),connectionTimeoutMillis:2500});
const legacy=`SELECT h.revision_id FROM pg_temp.novelty_bench_heads h
 WHERE NOT EXISTS (SELECT 1 FROM pg_temp.novelty_bench_receipts r WHERE r.revision_id=h.revision_id)
 ORDER BY h.created_at,h.revision_id LIMIT 100`;
const incremental=`SELECT revision_id FROM pg_temp.novelty_bench_outbox
 WHERE processed_at IS NULL ORDER BY created_at,revision_id LIMIT 100 FOR UPDATE SKIP LOCKED`;
await db.connect();
try {
 await db.query("BEGIN");
 await db.query("SET LOCAL statement_timeout='30s'");
 await db.query("SET LOCAL lock_timeout='1s'");
 await db.query(`CREATE TEMP TABLE novelty_bench_heads(revision_id bigint PRIMARY KEY,created_at timestamptz NOT NULL);
 CREATE TEMP TABLE novelty_bench_receipts(revision_id bigint PRIMARY KEY);
 CREATE TEMP TABLE novelty_bench_outbox(revision_id bigint PRIMARY KEY,created_at timestamptz NOT NULL,processed_at timestamptz);
 CREATE INDEX ON novelty_bench_outbox(created_at,revision_id) WHERE processed_at IS NULL;
 INSERT INTO novelty_bench_heads SELECT g,timestamp '2026-01-01'+g*interval '1 second' FROM generate_series(1,100000) g;
 INSERT INTO novelty_bench_outbox SELECT revision_id,created_at,created_at FROM novelty_bench_heads;`);
 for(const pending of [0,17,10000]){
   await db.query("TRUNCATE pg_temp.novelty_bench_receipts");
   await db.query("INSERT INTO pg_temp.novelty_bench_receipts SELECT revision_id FROM pg_temp.novelty_bench_heads WHERE revision_id<=100000-$1",[pending]);
   await db.query("UPDATE pg_temp.novelty_bench_outbox SET processed_at=CASE WHEN revision_id<=100000-$1 THEN created_at ELSE NULL END",[pending]);
   await db.query("ANALYZE pg_temp.novelty_bench_heads; ANALYZE pg_temp.novelty_bench_receipts; ANALYZE pg_temp.novelty_bench_outbox");
   const old=await db.query(legacy),next=await db.query(incremental);
   assert.deepEqual(next.rows,old.rows);
   assert.equal(old.rowCount,Math.min(pending,100));
   const samples: Record<string,unknown[]>={legacy:[],incremental:[]};
   for(let round=0;round<5;round++){
     const variants=round%2===0?["legacy","incremental"]:["incremental","legacy"];
     for(const variant of variants){
       const result=await db.query("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON, TIMING OFF) "+(variant==="legacy"?legacy:incremental));
       const plan=result.rows[0]["QUERY PLAN"][0];
       assert.equal(plan.Plan["Actual Rows"],Math.min(pending,100));
       const variantSamples = samples[variant];
       assert.ok(variantSamples, "Unknown benchmark variant");
       variantSamples.push({executionMs:plan["Execution Time"],localHit:plan.Plan["Local Hit Blocks"],localRead:plan.Plan["Local Read Blocks"],tempWritten:plan.Plan["Temp Written Blocks"]});
     }
   }
   console.log("NODE8P_NOVELTY_SELECTION "+JSON.stringify({history:100000,pending,samples}));
 }
 // The same keyset statement used by the real reconciliation worker, using
 // an isolated synthetic table with the same primary-key column ordering.
 await db.query(`CREATE TEMP TABLE novelty_keyset_sources(id int PRIMARY KEY,source_key text NOT NULL);
 INSERT INTO novelty_keyset_sources VALUES (1,'THREATFOX'),(2,'TEST_SYNTHETIC'),(3,'MALWAREBAZAAR');
 CREATE TEMP TABLE novelty_keyset_heads(entity_type text NOT NULL,entity_key text NOT NULL,first_source_definition_id int NOT NULL,
    PRIMARY KEY(entity_type,entity_key));
 INSERT INTO novelty_keyset_heads
 SELECT 'DOMAIN','node8p-key-'||lpad(g::text,6,'0')||'.invalid',CASE WHEN g%2=0 THEN 1 ELSE 2 END
 FROM generate_series(1,100000) g;
 INSERT INTO novelty_keyset_heads
 SELECT 'HASH','sha256:'||lpad(g::text,64,'0'),3 FROM generate_series(1,1000) g;
 ANALYZE pg_temp.novelty_keyset_heads; ANALYZE pg_temp.novelty_keyset_sources`);
 const isolate=(sql:string)=>sql.replaceAll("entity_history_heads","pg_temp.novelty_keyset_heads")
   .replaceAll("source_definitions","pg_temp.novelty_keyset_sources");
 const firstSql=isolate(NOVELTY_RECONCILIATION_HEADS_FIRST_SQL),afterSql=isolate(NOVELTY_RECONCILIATION_HEADS_AFTER_SQL);
 type Plan = { "Node Type":string; "Index Name"?:string; "Index Cond"?:string; "Filter"?:string; "Rows Removed by Filter"?:number; "Actual Rows":number; "Actual Loops":number; Plans?:Plan[] };
 const flatten=(plan:Plan):Plan[]=>[plan,...(plan.Plans??[]).flatMap(flatten)];
 for(const cursor of [0,90000,99800,100000]){
   const key=cursor===0?null:"node8p-key-"+String(cursor).padStart(6,"0")+".invalid";
   const keyset=key===null?firstSql:afterSql;
   const params=key===null?["DOMAIN","THREATFOX",100]:["DOMAIN","THREATFOX",100,key];
   const result=await db.query<{entity_type:string;entity_key:string}>(keyset,params);
   const expected=Array.from({length:Math.min(100,(100000-cursor)/2)},(_,i)=>({
     entity_type:"DOMAIN",entity_key:"node8p-key-"+String(cursor+2+2*i).padStart(6,"0")+".invalid"
   }));
   assert.deepEqual(result.rows,expected);
   const samples=[];
   for(let round=0;round<5;round++){
     const plan=(await db.query("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON, TIMING OFF) "+keyset,params)).rows[0]["QUERY PLAN"][0];
     assert.equal(plan.Plan["Actual Rows"],expected.length);
     const nodes=flatten(plan.Plan);
     assert.ok(nodes.some(node=>node["Index Name"]==="novelty_keyset_heads_pkey" && (!key || node["Index Cond"]?.includes("entity_key"))),"keyset must seek by entity key, not filter the scanned prefix");
     samples.push({executionMs:plan["Execution Time"],localHit:plan.Plan["Local Hit Blocks"]??0,localRead:plan.Plan["Local Read Blocks"]??0,
       tempWritten:plan.Plan["Temp Written Blocks"]??0,nodes:flatten(plan.Plan).map(node=>({type:node["Node Type"],index:node["Index Name"],indexCond:node["Index Cond"],filter:node["Filter"],removed:node["Rows Removed by Filter"],rows:node["Actual Rows"],loops:node["Actual Loops"]}))});
   }
   console.log("NODE8P_NOVELTY_KEYSET "+JSON.stringify({history:101000,cursor,expected:expected.length,samples}));
 }
 const mb=await db.query(afterSql,["HASH","MALWAREBAZAAR",100,"sha256:"+String(900).padStart(64,"0")]);
 assert.equal(mb.rowCount,100);
 assert.equal(mb.rows[0]?.entity_key,"sha256:"+String(901).padStart(64,"0"));
} finally {try{await db.query("ROLLBACK");}finally{await db.end();}}
