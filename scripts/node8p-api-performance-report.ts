import { performance } from "node:perf_hooks";

const baseUrl=process.env.NODE8P_API_BASE_URL?.replace(/\/$/,"");
const token=process.env.NODE8P_API_BEARER_TOKEN;
if(process.env.NODE8P_API_REPORT_CONFIRMED!=="true"||!baseUrl||!token)throw new Error("Require NODE8P_API_REPORT_CONFIRMED=true, NODE8P_API_BASE_URL and NODE8P_API_BEARER_TOKEN");
const endpoints=[
 "/v1/health","/v1/sources","/v1/sources/status?range=24h",
 "/v1/sources/status?range=7d","/v1/sources/status?range=30d",
 "/v1/techint/discovery?range=30D","/v1/techint/convergence?range=30D&limit=100",
] as const;
const samples=3;
const sleep=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
function percentile(values:number[],p:number):number{
 const sorted=[...values].sort((a,b)=>a-b);const index=Math.min(sorted.length-1,Math.max(0,Math.ceil(p*sorted.length)-1));return sorted[index]??0;
}
const results=[];
for(const path of endpoints){
 const timings:number[]=[];const statuses:number[]=[];
 for(let i=0;i<samples;i++){
  const controller=new AbortController();const timeout=setTimeout(()=>controller.abort(),10_000);const start=performance.now();
  try{
   const response=await fetch(`${baseUrl}${path}`,{headers:{authorization:`Bearer ${token}`,accept:"application/json"},signal:controller.signal});
   await response.arrayBuffer();timings.push(performance.now()-start);statuses.push(response.status);
  }catch{timings.push(performance.now()-start);statuses.push(0);}
  finally{clearTimeout(timeout);}
  await sleep(25);
 }
 results.push({path,statuses,p50Ms:percentile(timings,.5),p95Ms:percentile(timings,.95),samples:timings.length});
}
console.log(JSON.stringify({schemaVersion:"NODE8P_API_PERFORMANCE_V1",baseUrlRedacted:new URL(baseUrl).origin,results},null,2));
