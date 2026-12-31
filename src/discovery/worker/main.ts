import { randomUUID } from "node:crypto";
import { startHeartbeatLoop } from "../../runtime/heartbeat.js";
import { WorkerTelemetry } from "../../runtime/worker-telemetry.js";
import { pool } from "../../db/pool.js";
import { observeHandledWorkerError } from "../../runtime/worker-telemetry.js";
import { processNode7ActivityBatch } from "../activity.js";
import { processNode7ConvergenceBatch } from "../convergence.js";
import { processNode7DiscoveryBatch } from "../discovery.js";
import { processNode7GeographyBatch } from "../geography/runtime.js";

const activityFlag=process.env.NODE8P_ACTIVITY_INCREMENTAL_ENABLED??"false";
const convergenceFlag=process.env.NODE8P_CONVERGENCE_INCREMENTAL_ENABLED??"false";
const discoveryFlag=process.env.NODE8P_DISCOVERY_INCREMENTAL_ENABLED??"false";
const geographyFlag=process.env.NODE8P_GEOGRAPHY_INCREMENTAL_ENABLED??"false";
const stageConcurrencyRaw=process.env.NODE8P_DISCOVERY_STAGE_CONCURRENCY??"1";
const stageConcurrency=Number(stageConcurrencyRaw);
if(!Number.isInteger(stageConcurrency)||stageConcurrency<1||stageConcurrency>4)throw new Error("Invalid NODE8P_DISCOVERY_STAGE_CONCURRENCY");
if(activityFlag!=="true"&&activityFlag!=="false")throw new Error("Invalid NODE8P_ACTIVITY_INCREMENTAL_ENABLED");
if(convergenceFlag!=="true"&&convergenceFlag!=="false")throw new Error("Invalid NODE8P_CONVERGENCE_INCREMENTAL_ENABLED");
if(discoveryFlag!=="true"&&discoveryFlag!=="false")throw new Error("Invalid NODE8P_DISCOVERY_INCREMENTAL_ENABLED");
if(geographyFlag!=="true"&&geographyFlag!=="false")throw new Error("Invalid NODE8P_GEOGRAPHY_INCREMENTAL_ENABLED");
const workerId = `node7-discovery-${process.pid}-${randomUUID()}`;
const idleDelayMs = 2_000;
const activeDelayMs = 250;
const telemetry = new WorkerTelemetry("DISCOVERY_WORKER");
const stopHeartbeat = startHeartbeatLoop("DISCOVERY_WORKER", () => ({ workerId, performance: telemetry.snapshot() }));
let stopping=false;
let loopPromise:Promise<void>|null=null;

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}
type BatchResult={queued:number;processed:number};
type DiscoveryStage="activity"|"convergence"|"discovery"|"geography";
async function safeStage(name:DiscoveryStage,work:()=>Promise<BatchResult>):Promise<BatchResult>{
  try{return await telemetry.measure(name,work);}
  catch(error){
    observeHandledWorkerError(error);
    console.error(`NODE-7 discovery stage ${name} failed; isolating the stage`,error);
    return{queued:0,processed:0};
  }
}
async function main(): Promise<void> {
  while (!stopping) {
    const stageWork:Array<[DiscoveryStage,()=>Promise<BatchResult>]>=[
      ["activity",()=>processNode7ActivityBatch({workerId,queueLimit:500,processLimit:100,incremental:activityFlag==="true"})],
      ["convergence",()=>processNode7ConvergenceBatch({workerId,queueLimit:500,processLimit:100,incremental:convergenceFlag==="true"})],
      ["discovery",()=>processNode7DiscoveryBatch({workerId,queueLimit:500,processLimit:100,incremental:discoveryFlag==="true"})],
      ["geography",()=>processNode7GeographyBatch({workerId,queueLimit:250,processLimit:25,incremental:geographyFlag==="true"})],
    ];
    const results:BatchResult[]=[];
    for(let offset=0;offset<stageWork.length;offset+=stageConcurrency){
      const batch=stageWork.slice(offset,offset+stageConcurrency);
      results.push(...await Promise.all(batch.map(([name,work])=>safeStage(name,work))));
    }
    const activity=results[0]!,convergence=results[1]!,discovery=results[2]!,geography=results[3]!;
    if(stopping)break;
    const active=activity.queued>0||activity.processed>0||convergence.queued>0||convergence.processed>0
      ||discovery.queued>0||discovery.processed>0||geography.queued>0||geography.processed>0;
    await sleep(active?activeDelayMs:idleDelayMs);
  }
}
async function shutdown(signal:string):Promise<void>{
  if(stopping)return;
  console.log(`NODE-7 discovery received ${signal}; draining current batch`);
  stopping=true;
  stopHeartbeat();
  if(loopPromise)await Promise.race([loopPromise.catch(()=>{}),sleep(30_000)]);
  await pool.end();
  process.exit(0);
}
process.once("SIGINT",()=>{void shutdown("SIGINT");});
process.once("SIGTERM",()=>{void shutdown("SIGTERM");});
loopPromise=main();
loopPromise.catch(async(error)=>{
  observeHandledWorkerError(error);
  stopHeartbeat();
  console.error("NODE-7 discovery worker failed",error);
  await pool.end();
  process.exitCode=1;
});
