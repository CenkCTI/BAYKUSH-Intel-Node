import type { PoolClient } from "pg";
import { withTransaction } from "../../db/pool.js";
import { observeCommittedQueueTransition } from "../../runtime/worker-telemetry.js";

export const MAX_COVERAGE_OUTBOX_BATCH = 250;

/** Same terminal-run identity as legacy coverage discovery. No requeue on conflict. */
export async function enqueueCoverageIdentities(client: Pick<PoolClient, "query">, ids: readonly string[]): Promise<number> {
  if (ids.length > MAX_COVERAGE_OUTBOX_BATCH) throw new Error("Coverage enqueue batch exceeds bound");
  if (ids.some(id => !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(id))) throw new Error("Invalid coverage identity");
  if (!ids.length) return 0;
  const inserted = await client.query(
    `INSERT INTO coverage_reconciliation_jobs(collection_run_id,source_definition_id,state)
     SELECT id,source_definition_id,'QUEUED' FROM collection_runs
     WHERE id=ANY($1::uuid[]) AND state IN ('SUCCEEDED','FAILED','PARTIAL','CANCELLED')
     ON CONFLICT (collection_run_id) DO NOTHING`, [[...new Set(ids.map(id=>id.toLowerCase()))]]);
  return inserted.rowCount ?? 0;
}

// Staged consumer: do not activate until role, parity and reopening acceptance.
export async function drainCoverageOutboxTransaction(
  client: Pick<PoolClient, "query">, limit: number,
): Promise<{ processed: number; enqueued: number }> {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_COVERAGE_OUTBOX_BATCH) {
    throw new Error("Invalid coverage outbox batch");
  }
  const claimed = await client.query<{ collection_run_id: string }>(
    `SELECT event.collection_run_id
     FROM coverage_run_outbox event
     JOIN collection_runs run ON run.id=event.collection_run_id
     WHERE event.processed_at IS NULL
       AND run.state IN ('SUCCEEDED','FAILED','PARTIAL','CANCELLED')
     ORDER BY event.created_at,event.collection_run_id
     LIMIT $1 FOR UPDATE OF event SKIP LOCKED`, [limit],
  );
  const ids = claimed.rows.map(row => row.collection_run_id);
  if (!ids.length) return { processed: 0, enqueued: 0 };
  const enqueued = await enqueueCoverageIdentities(client,ids);
  const acknowledged = await client.query(
    `UPDATE coverage_run_outbox event
     SET processed_at=GREATEST(clock_timestamp(),event.created_at)
     FROM collection_runs run
     WHERE event.collection_run_id=run.id
       AND event.collection_run_id=ANY($1::uuid[])
       AND event.processed_at IS NULL
       AND run.state IN ('SUCCEEDED','FAILED','PARTIAL','CANCELLED')
       AND EXISTS (SELECT 1 FROM coverage_reconciliation_jobs job
                   WHERE job.collection_run_id=event.collection_run_id)`, [ids],
  );
  return { processed: acknowledged.rowCount ?? 0, enqueued };
}

export async function drainCoverageOutbox(limit: number): Promise<number> {
  const result = await withTransaction(client => drainCoverageOutboxTransaction(client, limit));
  observeCommittedQueueTransition("committedEnqueued", result.enqueued);
  return result.processed;
}
