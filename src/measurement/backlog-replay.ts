import type { PoolClient } from "pg";
import { enqueueCanonicalIdentities, MAX_CANONICAL_ENQUEUE_IDS } from "./projection/incremental-canonical.js";
import { enqueueRawIdentities, MAX_RAW_ENQUEUE_IDS } from "./projection/incremental-raw.js";
import { enqueueCoverageIdentities, MAX_COVERAGE_OUTBOX_BATCH } from "./coverage/incremental.js";

type Transaction = Pick<PoolClient,"query">;
export type BacklogTarget = "canonical"|"raw"|"coverage";
export interface BacklogCursor { after: string|null; complete: boolean }
export interface BacklogPage { cursor:BacklogCursor; inspected:number; enqueued:number }
const targets = {
  canonical:{ table:"canonical_evidence_records",max:MAX_CANONICAL_ENQUEUE_IDS },
  raw:{ table:"raw_source_records",max:MAX_RAW_ENQUEUE_IDS },
  coverage:{ table:"collection_runs",max:MAX_COVERAGE_OUTBOX_BATCH },
} as const;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
export function initialBacklogCursor():BacklogCursor {return {after:null,complete:false};}

/**
 * Staged bounded historical replay. Caller controls its isolated transaction
 * and only adopts the returned cursor after commit. Restart from null on a
 * source/calculation activation, interruption with unknown commit outcome, or
 * explicit parity failure. New/changed inputs behind the cursor need durable
 * outbox delivery or a repeated reconciliation. No runtime cutover wiring.
 */
export async function replayMeasurementBacklogPage(
  client:Transaction,target:BacklogTarget,cursor:BacklogCursor,limit:number,
):Promise<BacklogPage> {
  if(!Object.hasOwn(targets,target))throw new Error("Unknown backlog target");
  const config=targets[target];
  if(!Number.isInteger(limit)||limit<1||limit>config.max)throw new Error("Invalid backlog replay bound");
  if(cursor.after!==null&&!uuid.test(cursor.after))throw new Error("Invalid backlog replay cursor");
  if(cursor.complete)return {cursor:{...cursor},inspected:0,enqueued:0};
  // Separate first/after statements permit a primary-key seek, not an OR scan.
  // Inspect *all* bounded input IDs, even if disabled or ineligible; eligibility
  // is evaluated in the same transaction by the shared insert primitive.
  const selected=await client.query<{id:string}>(
    cursor.after===null?
      `SELECT id FROM ${config.table} ORDER BY id LIMIT $1`:
      `SELECT id FROM ${config.table} WHERE id>$2::uuid ORDER BY id LIMIT $1`,
    cursor.after===null?[limit]:[limit,cursor.after]);
  const ids=selected.rows.map(row=>row.id);
  const query=(sql:string,values:unknown[])=>client.query(sql,values);
  const enqueued=target==="canonical"?await enqueueCanonicalIdentities(query,ids):
    target==="raw"?await enqueueRawIdentities(query,ids):
    await enqueueCoverageIdentities(client,ids);
  return {cursor:{after:ids[ids.length-1]??cursor.after,complete:ids.length<limit},inspected:ids.length,enqueued};
}
