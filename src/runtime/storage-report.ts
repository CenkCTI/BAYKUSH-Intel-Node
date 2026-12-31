import type { Client } from "pg";

export interface StorageRelationReport {
  relation: string;
  estimatedRows: number;
  totalBytes: number;
  heapBytes: number;
  indexBytes: number;
  otherBytes: number;
}
export interface FingerprintDuplicationReport {
  relation: string;
  totalRows: number;
  distinctFingerprints: number;
  duplicateRows: number;
}
const RELATIONS = [
  "raw_source_records","canonical_evidence_records","entity_history_revisions",
  "entity_observation_revisions","entity_activity_bucket_revisions","node7_projection_jobs",
  "discovery_finding_revisions","measurement_fact_revisions",
] as const;
const FINGERPRINT_TABLES = [
  "entity_history_revisions","entity_observation_revisions",
  "entity_activity_bucket_revisions","discovery_finding_revisions","measurement_fact_revisions",
] as const;

export async function collectStorageAmplification(client: Pick<Client,"query">): Promise<{
  relations: StorageRelationReport[];
  fingerprintDuplication: FingerprintDuplicationReport[];
}> {
  const relations: StorageRelationReport[]=[];
  for(const relation of RELATIONS){
    const row=(await client.query<{
      estimatedRows:string; totalBytes:string; heapBytes:string; indexBytes:string;
    }>(`SELECT c.reltuples::bigint AS "estimatedRows",
       pg_total_relation_size(c.oid)::bigint AS "totalBytes",
       pg_table_size(c.oid)::bigint AS "heapBytes",
       pg_indexes_size(c.oid)::bigint AS "indexBytes"
       FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
       WHERE n.nspname='public' AND c.relname=$1`,[relation])).rows[0];
    if(!row)continue;
    const totalBytes=Number(row.totalBytes),heapBytes=Number(row.heapBytes),indexBytes=Number(row.indexBytes);
    relations.push({relation,estimatedRows:Number(row.estimatedRows),totalBytes,heapBytes,indexBytes,otherBytes:Math.max(0,totalBytes-heapBytes-indexBytes)});
  }
  const fingerprintDuplication:FingerprintDuplicationReport[]=[];
  for(const relation of FINGERPRINT_TABLES){
    const row=(await client.query<{totalRows:string;distinctFingerprints:string}>(`SELECT count(*)::bigint AS "totalRows",
      count(DISTINCT input_fingerprint)::bigint AS "distinctFingerprints" FROM public.${relation}`)).rows[0];
    if(!row)continue;
    const totalRows=Number(row.totalRows),distinctFingerprints=Number(row.distinctFingerprints);
    fingerprintDuplication.push({relation,totalRows,distinctFingerprints,duplicateRows:Math.max(0,totalRows-distinctFingerprints)});
  }
  return{relations,fingerprintDuplication};
}
