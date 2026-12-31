import type { Client } from "pg";

export interface ResourceBudgetReport {
  settings: Record<string,{setting:string;unit:string|null;source:string|null}>;
  database: Record<string,number>;
  relationEstimates: Array<{relation:string;estimatedRows:number}>;
  operatorBudget: {hostMemoryGiB:number|null;postgresMemoryGiB:number|null};
}
const SETTING_NAMES=["shared_buffers","effective_cache_size","work_mem","maintenance_work_mem","max_connections","statement_timeout","max_parallel_workers","max_parallel_workers_per_gather"] as const;
const RELATIONS=["measurement_bucket_revisions","measurement_projection_jobs","node7_projection_jobs","discovery_finding_revisions"] as const;
export async function collectResourceBudget(client:Pick<Client,"query">,env:NodeJS.ProcessEnv=process.env):Promise<ResourceBudgetReport>{
 const rows=await client.query<{name:string;setting:string;unit:string|null;source:string|null}>(`SELECT name,setting,unit,source FROM pg_settings WHERE name=ANY($1::text[])`,[SETTING_NAMES]);
 const settings:ResourceBudgetReport["settings"]={};
 for(const row of rows.rows)settings[row.name]={setting:row.setting,unit:row.unit,source:row.source};
 const db=(await client.query<Record<string,number>>(`SELECT numbackends,xact_commit,xact_rollback,blks_read,blks_hit,temp_files,temp_bytes
   FROM pg_stat_database WHERE datname=current_database()`)).rows[0]??{};
 const relationEstimates:ResourceBudgetReport["relationEstimates"]=[];
 for(const relation of RELATIONS){
  const row=(await client.query<{estimatedRows:string}>(`SELECT c.reltuples::bigint AS "estimatedRows" FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname=$1`,[relation])).rows[0];
  if(row)relationEstimates.push({relation,estimatedRows:Number(row.estimatedRows)});
 }
 const toGiB=(v:string|undefined)=>{const n=v===undefined?NaN:Number(v);return Number.isFinite(n)&&n>0?n:null;};
 return{settings,database:db,relationEstimates,operatorBudget:{hostMemoryGiB:toGiB(env.NODE8P_HOST_MEMORY_GIB),postgresMemoryGiB:toGiB(env.NODE8P_POSTGRES_MEMORY_GIB)}};
}
