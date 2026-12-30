import assert from "node:assert/strict";
import { Client } from "pg";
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
} finally {try{await db.query("ROLLBACK");}finally{await db.end();}}
