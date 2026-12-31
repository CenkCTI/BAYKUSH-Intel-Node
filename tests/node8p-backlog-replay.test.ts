import assert from "node:assert/strict";
import { test } from "vitest";
import type { PoolClient } from "pg";
import { initialBacklogCursor,replayMeasurementBacklogPage } from "../src/measurement/backlog-replay.js";
const a="11111111-1111-4111-8111-111111111111",b="22222222-2222-4222-8222-222222222222";
const mock=(query:(sql:string,params:unknown[])=>Promise<unknown>)=>({query} as unknown as Pick<PoolClient,"query">);
test("bounded replay seeks by primary key, does not mutate prior cursor, and completes on short page",async()=>{
  let calls=0;
  const client=mock(async(sql,values)=>{
    calls++;
    if(calls===1){assert.match(sql,/FROM canonical_evidence_records ORDER BY id LIMIT \$1/);assert.deepEqual(values,[1]);return {rows:[{id:a}]};}
    if(calls===2){assert.match(sql,/ON CONFLICT DO NOTHING/);assert.deepEqual(values,[[a]]);return {rowCount:2};}
    if(calls===3){assert.match(sql,/WHERE id>\$2::uuid ORDER BY id LIMIT \$1/);assert.deepEqual(values,[2,a]);return {rows:[{id:b}]};}
    assert.deepEqual(values,[[b]]);return {rowCount:0};
  });
  const first=initialBacklogCursor();
  const next=await replayMeasurementBacklogPage(client,"canonical",first,1);
  assert.deepEqual(first,{after:null,complete:false});
  assert.deepEqual(next,{cursor:{after:a,complete:false},inspected:1,enqueued:2});
  const end=await replayMeasurementBacklogPage(client,"canonical",next.cursor,2);
  assert.deepEqual(end,{cursor:{after:b,complete:true},inspected:1,enqueued:0});
  assert.deepEqual(await replayMeasurementBacklogPage(client,"canonical",end.cursor,2),{cursor:end.cursor,inspected:0,enqueued:0});
  assert.equal(calls,4);
});
test("invalid replay inputs and completed cursors never issue SQL",async()=>{
  const client=mock(async()=>{throw new Error("unexpected query");});
  await assert.rejects(replayMeasurementBacklogPage(client,"raw",initialBacklogCursor(),251),/Invalid backlog replay bound/);
  await assert.rejects(replayMeasurementBacklogPage(client,"coverage",{after:"invalid",complete:false},1),/Invalid backlog replay cursor/);
  assert.deepEqual(await replayMeasurementBacklogPage(client,"coverage",{after:a,complete:true},1),{cursor:{after:a,complete:true},inspected:0,enqueued:0});
});
test("failed insert does not advance caller cursor",async()=>{
  const cursor=initialBacklogCursor();
  const client=mock(async sql=>{if(sql.startsWith("SELECT"))return {rows:[{id:a}]};throw new Error("rollback required");});
  await assert.rejects(replayMeasurementBacklogPage(client,"raw",cursor,1),/rollback required/);
  assert.deepEqual(cursor,{after:null,complete:false});
});
