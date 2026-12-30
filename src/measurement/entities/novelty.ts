import type { PoolClient } from "pg";
import { NOVELTY_RECONCILIATION_HEADS_FIRST_SQL, NOVELTY_RECONCILIATION_HEADS_AFTER_SQL } from "./novelty-sql.js";
import { pool, withTransaction } from "../../db/pool.js";
import { applyMeasurementFactCandidate, DirtyBucketAccumulator } from "../projection/runtime.js";
import { makeCandidate } from "../projection/utils.js";

interface NoveltyRow {
  history_revision_id: string;
  entity_key: string;
  entity_type: string;
  first_seen_time: Date | null;
  first_seen_date: string | null;
  first_source_definition_id: string;
  first_source_key: string;
  revision_acquisition_basis:
    | "LIVE_INCREMENTAL"
    | "INITIAL_BOOTSTRAP"
    | "RECOVERY"
    | "HISTORICAL_BACKFILL"
    | "RESYNC"
    | "REPAIR"
    | "SNAPSHOT_RECONSTRUCTION";
  input_fingerprint: string;
  measurement_key:
    | "ioc.threatfox.first_seen_indicators"
    | "malware.malwarebazaar.first_seen_hashes";
  calculation_id: string;
}

async function selectLegacyNoveltyRows(client:Pick<PoolClient,"query">,limit:number):Promise<NoveltyRow[]> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 1_000) {
    throw new Error("Invalid novelty batch limit");
  }

  const rows = await client.query<NoveltyRow>(
    `SELECT h.current_revision_id AS history_revision_id,
            h.entity_key,h.entity_type,h.first_seen_time,h.first_seen_date::text,
            h.first_source_definition_id,source.source_key AS first_source_key,
            h.revision_acquisition_basis,history.input_fingerprint,
            CASE
              WHEN source.source_key='THREATFOX'
                AND h.entity_type IN ('IP','DOMAIN','URL','HASH')
                THEN 'ioc.threatfox.first_seen_indicators'
              WHEN source.source_key='MALWAREBAZAAR'
                AND h.entity_type='HASH'
                AND h.entity_key LIKE 'sha256:%'
                THEN 'malware.malwarebazaar.first_seen_hashes'
              ELSE NULL
            END AS measurement_key,
            CASE
              WHEN source.source_key='THREATFOX' THEN tf_head.active_calculation_id
              WHEN source.source_key='MALWAREBAZAAR' THEN mb_head.active_calculation_id
              ELSE NULL
            END AS calculation_id
     FROM entity_history_heads h
     JOIN entity_history_revisions history ON history.id=h.current_revision_id
     JOIN source_definitions source ON source.id=h.first_source_definition_id
     LEFT JOIN measurement_definition_heads tf_head
       ON tf_head.measurement_key='ioc.threatfox.first_seen_indicators'
     LEFT JOIN measurement_definition_heads mb_head
       ON mb_head.measurement_key='malware.malwarebazaar.first_seen_hashes'
     WHERE (
       (source.source_key='THREATFOX' AND h.entity_type IN ('IP','DOMAIN','URL','HASH'))
       OR (
         source.source_key='MALWAREBAZAAR'
         AND h.entity_type='HASH'
         AND h.entity_key LIKE 'sha256:%'
       )
     )
       AND NOT EXISTS (
         SELECT 1
         FROM entity_history_measurement_receipts receipt
         WHERE receipt.entity_history_revision_id=h.current_revision_id
           AND receipt.measurement_calculation_id=CASE
             WHEN source.source_key='THREATFOX' THEN tf_head.active_calculation_id
             ELSE mb_head.active_calculation_id
           END
       )
     ORDER BY history.calculated_at
     LIMIT $1`,
    [limit],
  );

  return rows.rows;
}

async function applyLegacyNoveltyIfCurrent(client:PoolClient,row:NoveltyRow):Promise<boolean> {
      const active = await client.query(`
        SELECT 1 FROM measurement_definition_heads
        WHERE measurement_key=$1 AND active_calculation_id=$2 FOR SHARE`,
        [row.measurement_key, row.calculation_id]);
      if (!active.rowCount) return false;
      const current = await client.query(`
        SELECT 1 FROM entity_history_heads
        WHERE entity_type=$1 AND entity_key=$2 AND current_revision_id=$3 FOR UPDATE`,
        [row.entity_type, row.entity_key, row.history_revision_id]);
      if (!current.rowCount) return false;
      const receipt = await client.query(`
        SELECT 1 FROM entity_history_measurement_receipts
        WHERE entity_history_revision_id=$1 AND measurement_calculation_id=$2`,
        [row.history_revision_id, row.calculation_id]);
      if (receipt.rowCount) return false;
      const dirtyBuckets = new DirtyBucketAccumulator(false);
      await applyNoveltyRow(client, row, dirtyBuckets);
      await dirtyBuckets.flush(client);
      return true;
}

export async function syncNoveltyFacts(limit = 100): Promise<number> {
  const rows=await selectLegacyNoveltyRows(pool,limit);
  let processed=0;
  for(const row of rows){
    if (!row.measurement_key || !row.calculation_id) continue;
    if(await withTransaction(client=>applyLegacyNoveltyIfCurrent(client,row)))processed+=1;
  }
  return processed;
}

/** Isolated acceptance only: identical legacy selector and row mutation under a caller savepoint. */
export async function syncNoveltyFactsAcceptanceTransaction(client:PoolClient,limit:number):Promise<number> {
  if(process.env.NODE3_ACCEPTANCE_CONFIRMED!=="true")throw new Error("Explicit NODE3 acceptance confirmation required");
  const rows=await selectLegacyNoveltyRows(client,limit);
  let processed=0;
  for(const row of rows){
    if (!row.measurement_key || !row.calculation_id) continue;
    if(await applyLegacyNoveltyIfCurrent(client,row))processed+=1;
  }
  return processed;
}

export async function applyNoveltyRow(client: PoolClient, row: NoveltyRow, dirtyBuckets?: DirtyBucketAccumulator): Promise<void> {
    const candidate = makeCandidate({
      measurementKey: row.measurement_key,
      identity: { entityType: row.entity_type, entityKey: row.entity_key },
      factKind: "EVENT",
      eventTime: row.first_seen_time?.toISOString() ?? null,
      eventDate: row.first_seen_date,
      timePrecision: row.first_seen_date ? "DATE" : "INSTANT",
      numericValue: 1,
      entityKey: row.entity_key,
      entityType: row.entity_type,
      dimensions: {},
      acquisitionBasis: row.revision_acquisition_basis,
      sourceModelVersion: null,
      inputRole: "ENTITY_HISTORY",
      fingerprintMaterial: row.input_fingerprint,
    });

      await applyMeasurementFactCandidate({
        client,
        calculationId: row.calculation_id,
        sourceDefinitionId: row.first_source_definition_id,
        candidate,
        reason: "ENTITY_HISTORY_CHANGED",
        ...(dirtyBuckets ? { dirtyBuckets } : {}),
      });

      const head = await client.query<{ current_fact_id: string }>(
        `SELECT current_fact_id
         FROM measurement_fact_heads
         WHERE measurement_calculation_id=$1 AND fact_key=$2`,
        [row.calculation_id, candidate.factKey],
      );
      const factId = head.rows[0]?.current_fact_id;
      if (!factId) throw new Error("Novelty fact head missing after projection");

      await client.query(
        `INSERT INTO measurement_fact_inputs(
           measurement_fact_id,input_role,entity_history_revision_id
         ) VALUES ($1,'ENTITY_HISTORY',$2)
         ON CONFLICT DO NOTHING`,
        [factId, row.history_revision_id],
      );

      await client.query(
        `INSERT INTO entity_history_measurement_receipts(
           entity_history_revision_id,measurement_calculation_id
         ) VALUES ($1,$2)
         ON CONFLICT DO NOTHING`,
        [row.history_revision_id, row.calculation_id],
      );
}

/** Staged consumer; do not wire into worker until concurrency and activation gates pass. */
export async function drainNoveltyOutboxTransaction(client: PoolClient, limit: number, coalesce = false): Promise<number> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new Error("Invalid novelty outbox batch limit");
  }
  // Acquire calculation locks before event and history locks.
  const definitionLocks = await client.query<{measurement_key:string}>(`
    SELECT measurement_key FROM measurement_definition_heads
    WHERE measurement_key IN ('ioc.threatfox.first_seen_indicators','malware.malwarebazaar.first_seen_hashes')
    ORDER BY measurement_key FOR SHARE`);
  const activeKeys = new Set(definitionLocks.rows.map(row => row.measurement_key));
  const claimed = await client.query<{entity_history_revision_id: string}>(`
    SELECT event.entity_history_revision_id FROM entity_novelty_outbox event
    WHERE event.processed_at IS NULL
      -- A missing calculation must not occupy every bounded claim indefinitely.
      -- Obsolete and ineligible events are still claimable for acknowledgement.
      AND (($2::boolean AND $3::boolean) OR NOT EXISTS (
        SELECT 1 FROM entity_history_heads h
        JOIN source_definitions s ON s.id=h.first_source_definition_id
        WHERE h.current_revision_id=event.entity_history_revision_id
          AND (
            (s.source_key='THREATFOX' AND h.entity_type IN ('IP','DOMAIN','URL','HASH')
              AND NOT $2::boolean)
            OR (s.source_key='MALWAREBAZAAR' AND h.entity_type='HASH' AND h.entity_key LIKE 'sha256:%'
              AND NOT $3::boolean)
          )
      ))
    ORDER BY event.created_at, event.entity_history_revision_id
    LIMIT $1 FOR UPDATE OF event SKIP LOCKED`, [limit,activeKeys.has('ioc.threatfox.first_seen_indicators'),activeKeys.has('malware.malwarebazaar.first_seen_hashes')]);
  const dirtyBuckets = new DirtyBucketAccumulator(coalesce);
  // Claim FIFO, but acquire all current history locks in the same entity
  // ordering as writers and reconciliation before touching facts or buckets.
  const ordered = claimed.rows.length > 1 ? (await client.query<{entity_history_revision_id:string}>(`
    SELECT id AS entity_history_revision_id FROM entity_history_revisions
    WHERE id=ANY($1::uuid[]) ORDER BY entity_type,entity_key,id`,
    [claimed.rows.map(row=>row.entity_history_revision_id)])).rows : claimed.rows;
  const currentIds=new Set<string>();
  for (const event of ordered) {
    const head = await client.query(`
      SELECT current_revision_id FROM entity_history_heads
      WHERE current_revision_id=$1 FOR UPDATE`, [event.entity_history_revision_id]);
    if (head.rowCount) currentIds.add(event.entity_history_revision_id);
  }
  let processed = 0;
  for (const event of claimed.rows) {
    // Missing current revision is obsolete; history revisions are immutable.
    if (currentIds.has(event.entity_history_revision_id)) {
      const rows = await client.query<NoveltyRow>(`SELECT h.current_revision_id AS history_revision_id,
            h.entity_key,h.entity_type,h.first_seen_time,h.first_seen_date::text,
            h.first_source_definition_id,source.source_key AS first_source_key,
            h.revision_acquisition_basis,history.input_fingerprint,
            CASE
              WHEN source.source_key='THREATFOX'
                AND h.entity_type IN ('IP','DOMAIN','URL','HASH')
                THEN 'ioc.threatfox.first_seen_indicators'
              WHEN source.source_key='MALWAREBAZAAR'
                AND h.entity_type='HASH'
                AND h.entity_key LIKE 'sha256:%'
                THEN 'malware.malwarebazaar.first_seen_hashes'
              ELSE NULL
            END AS measurement_key,
            CASE
              WHEN source.source_key='THREATFOX' THEN tf_head.active_calculation_id
              WHEN source.source_key='MALWAREBAZAAR' THEN mb_head.active_calculation_id
              ELSE NULL
            END AS calculation_id
     FROM entity_history_heads h
     JOIN entity_history_revisions history ON history.id=h.current_revision_id
     JOIN source_definitions source ON source.id=h.first_source_definition_id
     LEFT JOIN measurement_definition_heads tf_head
       ON tf_head.measurement_key='ioc.threatfox.first_seen_indicators'
     LEFT JOIN measurement_definition_heads mb_head
       ON mb_head.measurement_key='malware.malwarebazaar.first_seen_hashes'
     WHERE (
       (source.source_key='THREATFOX' AND h.entity_type IN ('IP','DOMAIN','URL','HASH'))
       OR (
         source.source_key='MALWAREBAZAAR'
         AND h.entity_type='HASH'
         AND h.entity_key LIKE 'sha256:%'
       )
     )
       AND h.current_revision_id=$1
`, [event.entity_history_revision_id]);

      const row = rows.rows[0];
      // No eligible source/type: acknowledge. Eligible but no calculation: defer.
      if (row?.measurement_key) {
        if (!row.calculation_id) continue;
        const active = await client.query(`
          SELECT active_calculation_id FROM measurement_definition_heads
          WHERE measurement_key=$1 AND active_calculation_id=$2`,
          [row.measurement_key, row.calculation_id]);
        if (!active.rowCount) continue;
        const receipt = await client.query(`
          SELECT 1 FROM entity_history_measurement_receipts
          WHERE entity_history_revision_id=$1 AND measurement_calculation_id=$2`,
          [row.history_revision_id, row.calculation_id]);
        if (!receipt.rowCount) await applyNoveltyRow(client, row, dirtyBuckets);
      }
    }
    const ack = await client.query(`
      UPDATE entity_novelty_outbox SET processed_at=GREATEST(clock_timestamp(),created_at)
      WHERE entity_history_revision_id=$1 AND processed_at IS NULL`,
      [event.entity_history_revision_id]);
    if (ack.rowCount !== 1) throw new Error("Novelty outbox acknowledgement mismatch");
    processed += 1;
  }
  await dirtyBuckets.flush(client);
  return processed;
}

/** Staged reconciliation; activation requires concurrency and parity acceptance. */
export async function reconcileNoveltyCalculationTransaction(client: PoolClient, limit: number): Promise<number> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error("Invalid novelty reconciliation limit");
  // Match registry ordering: calculation head before reconciliation row.
  const selected = await client.query<{measurement_calculation_id:string;measurement_key:NoveltyRow["measurement_key"]}>(`
    SELECT r.measurement_calculation_id,d.measurement_key
    FROM novelty_calculation_reconciliation r
    JOIN measurement_definition_heads d ON d.active_calculation_id=r.measurement_calculation_id
    WHERE r.state IN ('PENDING','RUNNING')
      AND d.measurement_key IN ('ioc.threatfox.first_seen_indicators','malware.malwarebazaar.first_seen_hashes')
    ORDER BY r.updated_at,r.measurement_calculation_id LIMIT 1 FOR SHARE OF d SKIP LOCKED`);
  const selection=selected.rows[0];
  if (!selection) return 0;
  const claimed=await client.query<{cursor_entity_type:string|null;cursor_entity_key:string|null}>(`
    SELECT cursor_entity_type,cursor_entity_key FROM novelty_calculation_reconciliation
    WHERE measurement_calculation_id=$1 AND state IN ('PENDING','RUNNING')
    FOR UPDATE SKIP LOCKED`,[selection.measurement_calculation_id]);
  if (!claimed.rows[0]) return 0;
  const job={...selection,...claimed.rows[0]};
  // Lock only the current head identities first. Joining immutable revisions
  // before waiting for a head lock can retain an obsolete join snapshot.
  const sourceKey=job.measurement_key==="ioc.threatfox.first_seen_indicators"?"THREATFOX":"MALWAREBAZAAR";
  const types=sourceKey==="THREATFOX"?["DOMAIN","HASH","IP","URL"]:["HASH"];
  const firstType=job.cursor_entity_type===null?0:types.indexOf(job.cursor_entity_type);
  if(firstType<0) throw new Error("Invalid novelty reconciliation cursor entity type");
  const selectedHeads:{entity_type:string;entity_key:string}[]=[];
  // Visit eligible types in PK order. A full batch pauses at the last key;
  // an exhausted type advances to the next without ever re-scanning its prefix.
  for(const type of types.slice(firstType)){
    const remaining=limit-selectedHeads.length;
    if(remaining===0) break;
    const after=type===job.cursor_entity_type?job.cursor_entity_key:null;
    const rows=await client.query<{entity_type:string;entity_key:string}>(
      after===null?NOVELTY_RECONCILIATION_HEADS_FIRST_SQL:NOVELTY_RECONCILIATION_HEADS_AFTER_SQL,
      after===null?[type,sourceKey,remaining]:[type,sourceKey,remaining,after]);
    selectedHeads.push(...rows.rows);
  }
  const dirtyBuckets = new DirtyBucketAccumulator(false);
  for (const entity of selectedHeads) {
    // Read under the acquired lock using a fresh READ COMMITTED statement.
    const rows=await client.query<NoveltyRow>(`
      SELECT h.current_revision_id AS history_revision_id,h.entity_key,h.entity_type,
        h.first_seen_time,h.first_seen_date::text,h.first_source_definition_id,
        s.source_key AS first_source_key,h.revision_acquisition_basis,r.input_fingerprint,
        $3::text AS measurement_key,$4::uuid AS calculation_id
      FROM entity_history_heads h JOIN entity_history_revisions r ON r.id=h.current_revision_id
      JOIN source_definitions s ON s.id=h.first_source_definition_id
      WHERE h.entity_type=$1 AND h.entity_key=$2
        AND (($3='ioc.threatfox.first_seen_indicators' AND s.source_key='THREATFOX' AND h.entity_type IN ('IP','DOMAIN','URL','HASH'))
        OR ($3='malware.malwarebazaar.first_seen_hashes' AND s.source_key='MALWAREBAZAAR' AND h.entity_type='HASH' AND h.entity_key LIKE 'sha256:%'))`,
      [entity.entity_type,entity.entity_key,job.measurement_key,job.measurement_calculation_id]);
    const row=rows.rows[0];
    if (!row) continue;
    const receipt=await client.query(`SELECT 1 FROM entity_history_measurement_receipts WHERE entity_history_revision_id=$1 AND measurement_calculation_id=$2`,[row.history_revision_id,row.calculation_id]);
    if (!receipt.rowCount) await applyNoveltyRow(client,row,dirtyBuckets);
  }
  await dirtyBuckets.flush(client);
  const last=selectedHeads[selectedHeads.length-1];
  await client.query(`UPDATE novelty_calculation_reconciliation SET
    state=CASE WHEN $4 THEN 'COMPLETE' ELSE 'RUNNING' END,
    cursor_entity_type=$2,cursor_entity_key=$3,updated_at=now(),
    completed_at=CASE WHEN $4 THEN now() ELSE NULL END
    WHERE measurement_calculation_id=$1`,
    [job.measurement_calculation_id,last?.entity_type??job.cursor_entity_type,last?.entity_key??job.cursor_entity_key,selectedHeads.length<limit]);
  return selectedHeads.length;
}
