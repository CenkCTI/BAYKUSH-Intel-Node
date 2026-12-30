import type { PoolClient } from "pg";
import { withTransaction } from "../../db/pool.js";
import { observeCommittedQueueTransition } from "../../runtime/worker-telemetry.js";
import type { ProjectionInsertExecutor } from "./candidate-sql.js";

// Staged primitive; caller must use an authorized transaction. Legacy discovery
// remains the reconciliation path for historical inputs and calculation changes.
export const MAX_CANONICAL_ENQUEUE_IDS = 250;
export const INCREMENTAL_CANONICAL_INSERT = `INSERT INTO measurement_projection_jobs(
  measurement_calculation_id,target_kind,canonical_record_id,source_definition_id,projector_key,state
)
SELECT heads.active_calculation_id,'CANONICAL_RECORD',canonical.id,
  canonical.source_definition_id,calculation.projector_key,'QUEUED'
FROM canonical_evidence_records canonical
JOIN source_definitions source ON source.id=canonical.source_definition_id
CROSS JOIN measurement_definition_heads heads
JOIN measurement_definitions definition ON definition.id=heads.active_definition_id
JOIN measurement_calculation_versions calculation ON calculation.id=heads.active_calculation_id
WHERE canonical.id=ANY($1::uuid[])
  AND source.enabled=true
  AND definition.source_scope ? source.source_key
  AND definition.record_kind_scope ? canonical.record_kind
ON CONFLICT DO NOTHING`;

export async function enqueueCanonicalIdentities(query: ProjectionInsertExecutor, ids: readonly string[]): Promise<number> {
  if (ids.length > MAX_CANONICAL_ENQUEUE_IDS) throw new Error("Canonical enqueue batch exceeds bound");
  if (ids.some(id => !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(id))) {
    throw new Error("Invalid canonical identity");
  }
  if (ids.length === 0) return 0;
  const result = await query(INCREMENTAL_CANONICAL_INSERT, [[...new Set(ids.map(id => id.toLowerCase()))]]);
  return result.rowCount ?? 0;
}

export async function drainCanonicalOutboxTransaction(client: Pick<PoolClient, "query">, limit: number): Promise<{processed:number;enqueued:number}> {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_CANONICAL_ENQUEUE_IDS) {
    throw new Error("Invalid canonical outbox limit");
  }
    const pending = await client.query<{ canonical_record_id: string }>(
      `SELECT canonical_record_id FROM canonical_measurement_outbox
       WHERE processed_at IS NULL
       ORDER BY created_at, canonical_record_id
       LIMIT $1 FOR UPDATE SKIP LOCKED`, [limit]);
    const ids = pending.rows.map(row => row.canonical_record_id);
    if (!ids.length) return { processed: 0, enqueued: 0 };
    const enqueued = await enqueueCanonicalIdentities((sql, values) => client.query(sql, values), ids);
    const acknowledged = await client.query(
      `UPDATE canonical_measurement_outbox SET processed_at=GREATEST(clock_timestamp(),created_at)
       WHERE canonical_record_id=ANY($1::uuid[]) AND processed_at IS NULL`, [ids]);
    if (acknowledged.rowCount !== ids.length) throw new Error("Canonical outbox acknowledgement mismatch");
    return { processed: ids.length, enqueued };
}

export async function drainCanonicalOutbox(limit = MAX_CANONICAL_ENQUEUE_IDS): Promise<number> {
  const result = await withTransaction(client => drainCanonicalOutboxTransaction(client,limit));
  observeCommittedQueueTransition("committedEnqueued", result.enqueued);
  return result.processed;
}
