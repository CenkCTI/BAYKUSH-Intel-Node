import { observeHandledWorkerError, observeCommittedQueueTransition, observeCommittedClaim } from "../runtime/worker-telemetry.js";
import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { pool, withTransaction } from "../db/pool.js";
import { canonicalJsonStringify } from "../runtime/raw-record.js";
import { classifyNode7NoveltyBasis } from "./contracts.js";
import { activityCandidateSql, type ActivityCandidateVariant } from "./activity-candidate-sql.js";

function sha256(value: unknown): string {
  return createHash("sha256").update(canonicalJsonStringify(value)).digest("hex");
}

function dayWindow(value: Date): { start: string; end: string } {
  const start = new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate()));
  return { start: start.toISOString(), end: new Date(start.getTime() + 86_400_000).toISOString() };
}

interface PendingHistoryRow {
  history_revision_id: string;
  entity_type: string;
  entity_key: string;
  first_seen_time: Date | null;
  first_seen_date: string | null;
  calculated_at: Date;
  policy_revision_id: string;
}

interface PendingActivityRow {
  activity_revision_id: string;
  entity_type: string;
  entity_key: string;
  resolution: "HOUR" | "DAY";
  bucket_start: Date;
  bucket_end: Date;
  policy_revision_id: string;
}

export async function queuePendingDiscoveryJobs(limit = 500, activityVariant: ActivityCandidateVariant = "legacy"): Promise<number> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 5_000) throw new Error("Invalid NODE-7 discovery queue limit");
  const history = await pool.query<PendingHistoryRow>(
    `SELECT revision.id AS history_revision_id,revision.entity_type,revision.entity_key,
            revision.first_seen_time,revision.first_seen_date::text,revision.calculated_at,
            policy.current_revision_id AS policy_revision_id
     FROM entity_history_revisions revision
     JOIN node7_entity_capabilities capability
       ON capability.entity_type=revision.entity_type AND capability.novelty_enabled=true
     JOIN node7_derivation_policy_heads policy ON policy.policy_key='DISCOVERY'
     WHERE NOT EXISTS (
       SELECT 1 FROM discovery_history_projection_receipts receipt
       WHERE receipt.entity_history_revision_id=revision.id
         AND receipt.policy_revision_id=policy.current_revision_id
     )
     ORDER BY revision.calculated_at,revision.id LIMIT $1`,
    [limit],
  );

  const activity = await pool.query<PendingActivityRow>(
    activityCandidateSql("composition", activityVariant),
    [limit],
  );

  let queued = 0;
  for (const row of history.rows) {
    const effective = row.first_seen_time
      ?? (row.first_seen_date ? new Date(`${row.first_seen_date}T00:00:00.000Z`) : row.calculated_at);
    const window = dayWindow(effective);
    const key = sha256({ projectionKind: "DISCOVERY", inputKind: "HISTORY", inputId: row.history_revision_id, policyRevisionId: row.policy_revision_id });
    const inserted = await pool.query(
      `INSERT INTO node7_projection_jobs(
         projection_kind,subject_type,subject_key,window_start,window_end,policy_revision_id,
         trigger_entity_history_revision_id,idempotency_key
       ) VALUES ('DISCOVERY',$1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (idempotency_key) DO NOTHING`,
      [row.entity_type,row.entity_key,window.start,window.end,row.policy_revision_id,row.history_revision_id,key],
    );
    queued += inserted.rowCount ?? 0;
    observeCommittedQueueTransition("committedEnqueued", inserted.rowCount ?? 0);
  }
  for (const row of activity.rows) {
    const key = sha256({ projectionKind: "DISCOVERY", inputKind: "ACTIVITY", inputId: row.activity_revision_id, policyRevisionId: row.policy_revision_id });
    const inserted = await pool.query(
      `INSERT INTO node7_projection_jobs(
         projection_kind,subject_type,subject_key,resolution,window_start,window_end,policy_revision_id,
         trigger_activity_bucket_revision_id,idempotency_key
       ) VALUES ('DISCOVERY',$1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (idempotency_key) DO NOTHING`,
      [row.entity_type,row.entity_key,row.resolution,row.bucket_start.toISOString(),row.bucket_end.toISOString(),row.policy_revision_id,row.activity_revision_id,key],
    );
    queued += inserted.rowCount ?? 0;
    observeCommittedQueueTransition("committedEnqueued", inserted.rowCount ?? 0);
  }
  return queued;
}

async function queuePendingCompositionJobs(limit = 500, activityVariant: ActivityCandidateVariant = "legacy"): Promise<number> {
  const rows = await pool.query<PendingActivityRow>(activityCandidateSql("composition", activityVariant), [limit]);
  let queued = 0;
  for (const row of rows.rows) {
    const key = sha256({ projectionKind:"DISCOVERY",inputKind:"ACTIVITY",inputId:row.activity_revision_id,policyRevisionId:row.policy_revision_id });
    const inserted = await pool.query(
      `INSERT INTO node7_projection_jobs(
         projection_kind,subject_type,subject_key,resolution,window_start,window_end,policy_revision_id,
         trigger_activity_bucket_revision_id,idempotency_key
       ) VALUES ('DISCOVERY',$1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (idempotency_key) DO NOTHING`,
      [row.entity_type,row.entity_key,row.resolution,row.bucket_start.toISOString(),row.bucket_end.toISOString(),row.policy_revision_id,row.activity_revision_id,key],
    );
    queued += inserted.rowCount ?? 0;
    observeCommittedQueueTransition("committedEnqueued",inserted.rowCount ?? 0);
  }
  return queued;
}

interface DiscoveryJobRow {
  attempt_count: number;
  id: string;
  subject_type: string;
  subject_key: string;
  resolution: "HOUR" | "DAY" | null;
  window_start: Date;
  window_end: Date;
  policy_revision_id: string;
  trigger_entity_history_revision_id: string | null;
  trigger_activity_bucket_revision_id: string | null;
}

async function claimDiscoveryJob(client: PoolClient, workerId: string, policyId: string | null = null): Promise<DiscoveryJobRow | null> {
  const result = await client.query<DiscoveryJobRow>(
    `WITH candidate AS (
       SELECT id FROM node7_projection_jobs
       WHERE projection_kind='DISCOVERY' AND state IN ('QUEUED','FAILED')
         AND ($2::uuid IS NULL OR policy_revision_id=$2)
         AND available_at<=now() AND (lease_expires_at IS NULL OR lease_expires_at<now())
       ORDER BY created_at,id FOR UPDATE SKIP LOCKED LIMIT 1
     )
     UPDATE node7_projection_jobs job
     SET state='RUNNING',lease_owner=$1,lease_expires_at=now()+interval '2 minutes',
         attempt_count=attempt_count+1,started_at=COALESCE(started_at,now()),updated_at=now(),
         failure_code=NULL,failure_message=NULL
     FROM candidate WHERE job.id=candidate.id
     RETURNING job.id,job.attempt_count,job.subject_type,job.subject_key,job.resolution,job.window_start,job.window_end,
               job.policy_revision_id,job.trigger_entity_history_revision_id,job.trigger_activity_bucket_revision_id`,
    [workerId,policyId],
  );
  return result.rows[0] ?? null;
}

async function upsertDiscoveryHead(input: {
  client: PoolClient;
  findingKey: string;
  findingType: "NEW_ENTITY" | "HISTORICAL_DISCOVERY" | "COMPOSITION_EXPANSION";
  state: "ACTIVE" | "RETRACTED";
  entityType: string;
  entityKey: string;
  windowStart: string | null;
  windowEnd: string | null;
  effectiveFirstSeenTime: string | null;
  effectiveFirstSeenDate: string | null;
  timePrecision: "INSTANT" | "DATE" | null;
  nodeDiscoveredAt: string;
  newSourceDefinitionKeys: string[];
  newUpstreamOriginKeys: string[];
  newSourceClasses: string[];
  acquisitionBasis: string | null;
  policyRevisionId: string;
  inputFingerprint: string;
  historyRevisionId: string | null;
  currentActivityRevisionId: string | null;
  previousActivityRevisionId: string | null;
}): Promise<void> {
  const prior = await input.client.query<{ current_revision_id: string; revision_number: number; input_fingerprint: string }>(
    `SELECT head.current_revision_id,revision.revision_number,revision.input_fingerprint
     FROM discovery_finding_heads head JOIN discovery_finding_revisions revision ON revision.id=head.current_revision_id
     WHERE head.finding_key=$1 FOR UPDATE OF head`, [input.findingKey],
  );
  const previous = prior.rows[0];
  if (previous?.input_fingerprint === input.inputFingerprint) return;
  const inserted = await input.client.query<{ id: string }>(
    `INSERT INTO discovery_finding_revisions(
       finding_key,revision_number,state,finding_type,entity_type,entity_key,window_start,window_end,
       effective_first_seen_time,effective_first_seen_date,time_precision,node_discovered_at,
       new_source_definition_count,new_upstream_origin_count,new_source_class_count,
       new_source_definition_keys,new_upstream_origin_keys,new_source_classes,acquisition_basis,
       policy_revision_id,input_fingerprint,supersedes_id
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16::jsonb,$17::jsonb,$18::jsonb,$19,$20,$21,$22)
     RETURNING id`,
    [
      input.findingKey,(previous?.revision_number ?? 0)+1,input.state,input.findingType,input.entityType,input.entityKey,
      input.windowStart,input.windowEnd,input.effectiveFirstSeenTime,input.effectiveFirstSeenDate,input.timePrecision,input.nodeDiscoveredAt,
      input.newSourceDefinitionKeys.length,input.newUpstreamOriginKeys.length,input.newSourceClasses.length,
      JSON.stringify(input.newSourceDefinitionKeys),JSON.stringify(input.newUpstreamOriginKeys),JSON.stringify(input.newSourceClasses),
      input.acquisitionBasis,input.policyRevisionId,input.inputFingerprint,previous?.current_revision_id ?? null,
    ],
  );
  const revisionId = inserted.rows[0]?.id;
  if (!revisionId) throw new Error("NODE-7 discovery revision insert failed");
  await input.client.query(
    `INSERT INTO discovery_finding_inputs(
       finding_revision_id,entity_history_revision_id,current_activity_bucket_revision_id,previous_activity_bucket_revision_id
     ) VALUES ($1,$2,$3,$4)`,
    [revisionId,input.historyRevisionId,input.currentActivityRevisionId,input.previousActivityRevisionId],
  );
  await input.client.query(
    `INSERT INTO discovery_finding_heads(
       finding_key,current_revision_id,state,finding_type,entity_type,entity_key,window_start,window_end,updated_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now())
     ON CONFLICT (finding_key) DO UPDATE SET
       current_revision_id=EXCLUDED.current_revision_id,state=EXCLUDED.state,finding_type=EXCLUDED.finding_type,
       entity_type=EXCLUDED.entity_type,entity_key=EXCLUDED.entity_key,window_start=EXCLUDED.window_start,
       window_end=EXCLUDED.window_end,updated_at=now()`,
    [input.findingKey,revisionId,input.state,input.findingType,input.entityType,input.entityKey,input.windowStart,input.windowEnd],
  );
}

async function projectHistoryDiscovery(client: PoolClient, job: DiscoveryJobRow): Promise<void> {
  if (!job.trigger_entity_history_revision_id) return;
  const result = await client.query<{
    id: string;
    entity_type: string;
    entity_key: string;
    first_seen_time: Date | null;
    first_seen_date: string | null;
    revision_acquisition_basis: "LIVE_INCREMENTAL" | "INITIAL_BOOTSTRAP" | "RECOVERY" | "HISTORICAL_BACKFILL" | "RESYNC" | "REPAIR" | "SNAPSHOT_RECONSTRUCTION";
    input_fingerprint: string;
    calculated_at: Date;
  }>(`SELECT id,entity_type,entity_key,first_seen_time,first_seen_date::text,revision_acquisition_basis,input_fingerprint,calculated_at
      FROM entity_history_revisions WHERE id=$1`, [job.trigger_entity_history_revision_id]);
  const history = result.rows[0];
  if (!history) throw new Error("NODE-7 discovery history input missing");
  const classed = classifyNode7NoveltyBasis(history.revision_acquisition_basis);
  const findingType = classed === "CURRENT" ? "NEW_ENTITY" : "HISTORICAL_DISCOVERY";
  const findingKey = sha256({ kind: "NOVELTY", entityType: history.entity_type, entityKey: history.entity_key, policyRevisionId: job.policy_revision_id });
  const fingerprint = sha256({ historyRevisionId: history.id, findingType, policyRevisionId: job.policy_revision_id, historyFingerprint: history.input_fingerprint });
  await upsertDiscoveryHead({
    client,
    findingKey,
    findingType,
    state: "ACTIVE",
    entityType: history.entity_type,
    entityKey: history.entity_key,
    windowStart: null,
    windowEnd: null,
    effectiveFirstSeenTime: history.first_seen_time?.toISOString() ?? null,
    effectiveFirstSeenDate: history.first_seen_date,
    timePrecision: history.first_seen_time ? "INSTANT" : "DATE",
    nodeDiscoveredAt: history.calculated_at.toISOString(),
    newSourceDefinitionKeys: [],newUpstreamOriginKeys: [],newSourceClasses: [],
    acquisitionBasis: history.revision_acquisition_basis,
    policyRevisionId: job.policy_revision_id,
    inputFingerprint: fingerprint,
    historyRevisionId: history.id,
    currentActivityRevisionId: null,
    previousActivityRevisionId: null,
  });
  await client.query(
    `INSERT INTO discovery_history_projection_receipts(entity_history_revision_id,policy_revision_id)
     VALUES ($1,$2) ON CONFLICT DO NOTHING`, [history.id,job.policy_revision_id],
  );
}

interface MemberRow { source_key: string; upstream_origin_key: string; source_class: string }

async function projectCompositionDiscovery(client: PoolClient, job: DiscoveryJobRow): Promise<void> {
  if (!job.trigger_activity_bucket_revision_id || !job.resolution) return;
  const currentResult = await client.query<{ id:string; state:"ACTIVE"|"EMPTY"; bucket_start:Date; bucket_end:Date }>(
    `SELECT id,state,bucket_start,bucket_end FROM entity_activity_bucket_revisions WHERE id=$1`, [job.trigger_activity_bucket_revision_id],
  );
  const current = currentResult.rows[0];
  if (!current) throw new Error("NODE-7 composition activity input missing");
  const previousStart = new Date(current.bucket_start.getTime() - (job.resolution === "HOUR" ? 3_600_000 : 86_400_000));
  const previous = await client.query<{ current_revision_id:string }>(
    `SELECT current_revision_id FROM entity_activity_bucket_heads
     WHERE entity_type=$1 AND entity_key=$2 AND resolution=$3 AND bucket_start=$4`,
    [job.subject_type,job.subject_key,job.resolution,previousStart.toISOString()],
  );
  const previousRevisionId = previous.rows[0]?.current_revision_id ?? null;
  const currentMembers = current.state === "ACTIVE"
    ? await client.query<MemberRow>(`SELECT source_key,upstream_origin_key,source_class FROM entity_activity_bucket_members WHERE bucket_revision_id=$1`, [current.id])
    : { rows: [] as MemberRow[] };
  const previousMembers = previousRevisionId
    ? await client.query<MemberRow>(`SELECT source_key,upstream_origin_key,source_class FROM entity_activity_bucket_members WHERE bucket_revision_id=$1`, [previousRevisionId])
    : { rows: [] as MemberRow[] };

  const priorSources = new Set(previousMembers.rows.map((row) => row.source_key));
  const priorOrigins = new Set(previousMembers.rows.map((row) => row.upstream_origin_key));
  const priorClasses = new Set(previousMembers.rows.map((row) => row.source_class));
  const newSources = [...new Set(currentMembers.rows.map((row) => row.source_key).filter((value) => !priorSources.has(value)))].sort();
  const newOrigins = [...new Set(currentMembers.rows.map((row) => row.upstream_origin_key).filter((value) => !priorOrigins.has(value)))].sort();
  const newClasses = [...new Set(currentMembers.rows.map((row) => row.source_class).filter((value) => !priorClasses.has(value)))].sort();
  const active = newSources.length + newOrigins.length + newClasses.length > 0;
  const findingKey = sha256({ kind:"COMPOSITION_EXPANSION",entityType:job.subject_type,entityKey:job.subject_key,resolution:job.resolution,windowStart:current.bucket_start.toISOString(),policyRevisionId:job.policy_revision_id });
  const fingerprint = sha256({ currentRevisionId:current.id,previousRevisionId,newSources,newOrigins,newClasses,state:active?"ACTIVE":"RETRACTED",policyRevisionId:job.policy_revision_id });
  const existing = await client.query<{ state:"ACTIVE"|"RETRACTED" }>(`SELECT state FROM discovery_finding_heads WHERE finding_key=$1`, [findingKey]);
  if (active || existing.rows[0]?.state === "ACTIVE") {
    await upsertDiscoveryHead({
      client,findingKey,findingType:"COMPOSITION_EXPANSION",state:active?"ACTIVE":"RETRACTED",
      entityType:job.subject_type,entityKey:job.subject_key,windowStart:current.bucket_start.toISOString(),windowEnd:current.bucket_end.toISOString(),
      effectiveFirstSeenTime:null,effectiveFirstSeenDate:null,timePrecision:null,nodeDiscoveredAt:new Date().toISOString(),
      newSourceDefinitionKeys:newSources,newUpstreamOriginKeys:newOrigins,newSourceClasses:newClasses,acquisitionBasis:null,
      policyRevisionId:job.policy_revision_id,inputFingerprint:fingerprint,historyRevisionId:null,
      currentActivityRevisionId:current.id,previousActivityRevisionId:previousRevisionId,
    });
  }
  await client.query(
    `INSERT INTO discovery_activity_projection_receipts(activity_bucket_revision_id,policy_revision_id)
     VALUES ($1,$2) ON CONFLICT DO NOTHING`, [current.id,job.policy_revision_id],
  );
}

interface PendingNoveltyOutboxRow { history_revision_id: string; }
interface NoveltyReplayRow {
  history_revision_id: string;
  entity_type: string;
  entity_key: string;
  first_seen_time: Date | null;
  first_seen_date: string | null;
  calculated_at: Date;
  policy_revision_id: string;
}
async function enqueueNoveltyRows(client: PoolClient, rows: NoveltyReplayRow[]): Promise<number> {
  let queued=0; const seen=new Set<string>();
  for(const row of rows){
    if(seen.has(row.history_revision_id))continue; seen.add(row.history_revision_id);
    const effective=row.first_seen_time ?? (row.first_seen_date ? new Date(`${row.first_seen_date}T00:00:00.000Z`) : row.calculated_at);
    const window=dayWindow(effective);
    const key=sha256({projectionKind:"DISCOVERY",inputKind:"HISTORY",inputId:row.history_revision_id,policyRevisionId:row.policy_revision_id});
    const inserted=await client.query(
      `INSERT INTO node7_projection_jobs(projection_kind,subject_type,subject_key,window_start,window_end,policy_revision_id,trigger_entity_history_revision_id,idempotency_key)
       VALUES ('DISCOVERY',$1,$2,$3,$4,$5,$6,$7) ON CONFLICT (idempotency_key) DO NOTHING`,
      [row.entity_type,row.entity_key,window.start,window.end,row.policy_revision_id,row.history_revision_id,key]);
    queued+=inserted.rowCount??0;
  }
  return queued;
}
export async function drainNoveltyOutboxTransaction(client:PoolClient,limit:number):Promise<{processed:number;queued:number}>{
  if(!Number.isInteger(limit)||limit<1||limit>250)throw new Error("Invalid novelty outbox limit");
  const policyId=(await client.query<{current_revision_id:string}>("SELECT current_revision_id FROM node7_derivation_policy_heads WHERE policy_key='DISCOVERY' FOR SHARE")).rows[0]?.current_revision_id;
  if(!policyId)return{processed:0,queued:0};
  await client.query("SELECT entity_type FROM node7_entity_capabilities ORDER BY entity_type FOR SHARE");
  const events=await client.query<PendingNoveltyOutboxRow>(`SELECT entity_history_revision_id AS history_revision_id
    FROM entity_novelty_outbox
    WHERE processed_at IS NULL
    ORDER BY created_at,entity_history_revision_id LIMIT $1 FOR UPDATE SKIP LOCKED`,[limit]);
  const rows=await client.query<NoveltyReplayRow>(`SELECT revision.id AS history_revision_id,revision.entity_type,revision.entity_key,revision.first_seen_time,revision.first_seen_date::text,revision.calculated_at,$2::uuid AS policy_revision_id
    FROM entity_history_revisions revision JOIN node7_entity_capabilities capability ON capability.entity_type=revision.entity_type AND capability.novelty_enabled=true
    WHERE revision.id=ANY($1::uuid[]) ORDER BY revision.id`,[events.rows.map(row=>row.history_revision_id),policyId]);
  const queued=await enqueueNoveltyRows(client,rows.rows);
  const ack=await client.query("UPDATE entity_novelty_outbox SET processed_at=GREATEST(clock_timestamp(),created_at) WHERE entity_history_revision_id=ANY($1::uuid[]) AND processed_at IS NULL",[events.rows.map(row=>row.history_revision_id)]);
  if((ack.rowCount??0)!==events.rows.length)throw new Error("Novelty outbox acknowledgement mismatch");
  return{processed:events.rows.length,queued};
}
export async function reconcileNoveltyTransaction(client:PoolClient,limit:number):Promise<{queued:number;complete:boolean;generation:string}>{
  if(!Number.isInteger(limit)||limit<1||limit>250)throw new Error("Invalid novelty reconciliation limit");
  const policyId=(await client.query<{current_revision_id:string}>("SELECT current_revision_id FROM node7_derivation_policy_heads WHERE policy_key='DISCOVERY' FOR SHARE")).rows[0]?.current_revision_id;
  if(!policyId)return{queued:0,complete:false,generation:"0"};
  const caps=await client.query<{entity_type:string;novelty_enabled:boolean}>("SELECT entity_type,novelty_enabled FROM node7_entity_capabilities ORDER BY entity_type FOR SHARE");
  const signature=sha256(caps.rows);
  await client.query(`INSERT INTO entity_novelty_reconciliation(singleton,policy_revision_id,capability_sha256) VALUES(true,$1,$2) ON CONFLICT(singleton) DO NOTHING`,[policyId,signature]);
  const state=(await client.query<{policy_revision_id:string;capability_sha256:string;cursor_history_revision_id:string|null;complete:boolean;generation:string}>(`SELECT policy_revision_id,capability_sha256,cursor_history_revision_id,complete,generation::text FROM entity_novelty_reconciliation WHERE singleton FOR UPDATE`)).rows[0];
  if(!state)throw new Error("Missing novelty reconciliation state");
  const changed=state.policy_revision_id!==policyId||state.capability_sha256!==signature;
  if(!changed&&state.complete)return{queued:0,complete:true,generation:state.generation};
  const page=await client.query<NoveltyReplayRow>(`SELECT revision.id AS history_revision_id,revision.entity_type,revision.entity_key,revision.first_seen_time,revision.first_seen_date::text,revision.calculated_at,$3::uuid AS policy_revision_id
    FROM entity_history_revisions revision JOIN node7_entity_capabilities capability ON capability.entity_type=revision.entity_type AND capability.novelty_enabled=true
    WHERE ${state.cursor_history_revision_id===null?"$1::uuid IS NULL":"revision.id>$1::uuid"}
    ORDER BY revision.id LIMIT $2`,[state.cursor_history_revision_id,limit,policyId]);
  const queued=await enqueueNoveltyRows(client,page.rows);
  const cursor=page.rows.at(-1)?.history_revision_id??state.cursor_history_revision_id;
  const complete=page.rows.length<limit;
  const updated=await client.query<{generation:string}>(`UPDATE entity_novelty_reconciliation SET policy_revision_id=$1,capability_sha256=$2,cursor_history_revision_id=$3,complete=$4,generation=generation+CASE WHEN $5 THEN 1 ELSE 0 END,updated_at=now() WHERE singleton RETURNING generation::text`,[policyId,signature,cursor,complete,changed]);
  return{queued,complete,generation:updated.rows[0]!.generation};
}

interface PendingCompositionOutboxRow { activity_revision_id: string; }
interface CompositionReplayRow {
  activity_revision_id: string;
  entity_type: string;
  entity_key: string;
  resolution: "HOUR" | "DAY";
  bucket_start: Date;
  bucket_end: Date;
  policy_revision_id: string;
}

async function enqueueCompositionRows(client: PoolClient, rows: CompositionReplayRow[]): Promise<number> {
  let queued = 0;
  for (const row of rows) {
    const key = sha256({ projectionKind: "DISCOVERY", inputKind: "ACTIVITY", inputId: row.activity_revision_id, policyRevisionId: row.policy_revision_id });
    const inserted = await client.query(
      `INSERT INTO node7_projection_jobs(
         projection_kind,subject_type,subject_key,resolution,window_start,window_end,policy_revision_id,
         trigger_activity_bucket_revision_id,idempotency_key
       ) VALUES ('DISCOVERY',$1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (idempotency_key) DO NOTHING`,
      [row.entity_type,row.entity_key,row.resolution,row.bucket_start.toISOString(),row.bucket_end.toISOString(),row.policy_revision_id,row.activity_revision_id,key],
    );
    queued += inserted.rowCount ?? 0;
    observeCommittedQueueTransition("committedEnqueued", inserted.rowCount ?? 0);
  }
  return queued;
}

export async function drainCompositionOutboxTransaction(client: PoolClient, limit: number): Promise<{processed:number;queued:number}> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 250) throw new Error("Invalid composition outbox limit");
  const policyId = (await client.query<{current_revision_id:string}>(
    "SELECT current_revision_id FROM node7_derivation_policy_heads WHERE policy_key='DISCOVERY' FOR SHARE",
  )).rows[0]?.current_revision_id;
  if (!policyId) return { processed: 0, queued: 0 };
  const events = await client.query<PendingCompositionOutboxRow>(`SELECT entity_activity_revision_id AS activity_revision_id
    FROM entity_composition_outbox
    WHERE processed_at IS NULL
    ORDER BY created_at,entity_activity_revision_id LIMIT $1 FOR UPDATE SKIP LOCKED`, [limit]);
  if (events.rows.length === 0) return { processed: 0, queued: 0 };
  const ids = events.rows.map(row => row.activity_revision_id);
  const rows = await client.query<CompositionReplayRow>(`SELECT head.current_revision_id AS activity_revision_id,
      revision.entity_type,revision.entity_key,revision.resolution,revision.bucket_start,revision.bucket_end,
      $2::uuid AS policy_revision_id
    FROM entity_composition_outbox outbox
    JOIN entity_activity_bucket_revisions event ON event.id=outbox.entity_activity_revision_id
    JOIN entity_activity_bucket_heads head
      ON head.entity_type=event.entity_type AND head.entity_key=event.entity_key
     AND head.resolution=event.resolution AND head.bucket_start=event.bucket_start
    JOIN entity_activity_bucket_revisions revision ON revision.id=head.current_revision_id
    JOIN node7_entity_capabilities capability
      ON capability.entity_type=revision.entity_type AND capability.composition_enabled=true
    WHERE outbox.entity_activity_revision_id=ANY($1::uuid[])
    ORDER BY revision.calculated_at,revision.id`, [ids, policyId]);
  const queued = await enqueueCompositionRows(client, rows.rows);
  const ack = await client.query(
    "UPDATE entity_composition_outbox SET processed_at=GREATEST(clock_timestamp(),created_at) WHERE entity_activity_revision_id=ANY($1::uuid[]) AND processed_at IS NULL",
    [ids],
  );
  if ((ack.rowCount ?? 0) !== events.rows.length) throw new Error("Composition outbox acknowledgement mismatch");
  return { processed: events.rows.length, queued };
}

export async function reconcileCompositionTransaction(client: PoolClient, limit: number): Promise<{queued:number;complete:boolean;generation:string}> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 250) throw new Error("Invalid composition reconciliation limit");
  const policyId = (await client.query<{current_revision_id:string}>(
    "SELECT current_revision_id FROM node7_derivation_policy_heads WHERE policy_key='DISCOVERY' FOR SHARE",
  )).rows[0]?.current_revision_id;
  if (!policyId) return { queued: 0, complete: false, generation: "0" };
  const caps = await client.query<{entity_type:string;composition_enabled:boolean}>(
    "SELECT entity_type,composition_enabled FROM node7_entity_capabilities ORDER BY entity_type FOR SHARE",
  );
  const signature = sha256(caps.rows);
  await client.query(
    `INSERT INTO entity_composition_reconciliation(singleton,policy_revision_id,capability_sha256)
     VALUES(true,$1,$2) ON CONFLICT(singleton) DO NOTHING`, [policyId, signature],
  );
  const state = (await client.query<{policy_revision_id:string;capability_sha256:string;cursor_activity_revision_id:string|null;complete:boolean;generation:string}>(
    `SELECT policy_revision_id,capability_sha256,cursor_activity_revision_id,complete,generation::text
     FROM entity_composition_reconciliation WHERE singleton FOR UPDATE`,
  )).rows[0];
  if (!state) throw new Error("Missing composition reconciliation state");
  const changed = state.policy_revision_id !== policyId || state.capability_sha256 !== signature;
  if (!changed && state.complete) return { queued: 0, complete: true, generation: state.generation };
  const cursor = changed ? null : state.cursor_activity_revision_id;
  const page = await client.query<CompositionReplayRow>(`SELECT revision.id AS activity_revision_id,
      revision.entity_type,revision.entity_key,revision.resolution,revision.bucket_start,revision.bucket_end,
      $3::uuid AS policy_revision_id
    FROM entity_activity_bucket_heads head
    JOIN entity_activity_bucket_revisions revision ON revision.id=head.current_revision_id
    JOIN node7_entity_capabilities capability
      ON capability.entity_type=revision.entity_type AND capability.composition_enabled=true
    WHERE ($1::uuid IS NULL OR revision.id>$1::uuid)
    ORDER BY revision.id LIMIT $2`, [cursor, limit, policyId]);
  const queued = await enqueueCompositionRows(client, page.rows);
  const nextCursor = page.rows.at(-1)?.activity_revision_id ?? cursor;
  const complete = page.rows.length < limit;
  const updated = await client.query<{generation:string}>(
    `UPDATE entity_composition_reconciliation
     SET policy_revision_id=$1,capability_sha256=$2,cursor_activity_revision_id=$3,complete=$4,
         generation=generation+CASE WHEN $5 THEN 1 ELSE 0 END,updated_at=now()
     WHERE singleton RETURNING generation::text`,
    [policyId, signature, nextCursor, complete, changed],
  );
  return { queued, complete, generation: updated.rows[0]!.generation };
}

export async function processDiscoveryJobTransaction(client:PoolClient,workerId:string,activeOnly=false):Promise<{succeeded:boolean;attemptCount:number|null}>{
  if(!workerId.trim())throw new Error("NODE-7 discovery worker requires a worker id");
  let policyId:string|null=null;
  if(activeOnly)policyId=(await client.query<{current_revision_id:string}>("SELECT current_revision_id FROM node7_derivation_policy_heads WHERE policy_key='DISCOVERY' FOR SHARE")).rows[0]?.current_revision_id??null;
  if(activeOnly&&!policyId)return{succeeded:false,attemptCount:null};
  const job=await claimDiscoveryJob(client,workerId,policyId);
  if(!job)return{succeeded:false,attemptCount:null};
  try{
    if(job.trigger_entity_history_revision_id)await projectHistoryDiscovery(client,job);
    if(job.trigger_activity_bucket_revision_id)await projectCompositionDiscovery(client,job);
    await client.query(`UPDATE node7_projection_jobs SET state='SUCCEEDED',lease_owner=NULL,lease_expires_at=NULL,finished_at=now(),updated_at=now() WHERE id=$1`,[job.id]);
    return{succeeded:true,attemptCount:job.attempt_count};
  }catch(error){
    observeHandledWorkerError(error);
    const message=error instanceof Error?error.message.slice(0,500):"Unknown NODE-7 discovery error";
    await client.query(`UPDATE node7_projection_jobs SET state='FAILED',lease_owner=NULL,lease_expires_at=NULL,available_at=now()+interval '30 seconds',failure_code='DISCOVERY_PROJECTION_FAILED',failure_message=$2,finished_at=now(),updated_at=now() WHERE id=$1`,[job.id,message]);
    return{succeeded:false,attemptCount:job.attempt_count};
  }
}
export async function processNextDiscoveryJob(workerId:string,activeOnly=false):Promise<boolean>{
  let attemptCount:number|null=null;
  const succeeded=await withTransaction(async client=>{const result=await processDiscoveryJobTransaction(client,workerId,activeOnly);attemptCount=result.attemptCount;return result.succeeded;});
  if(attemptCount!==null)observeCommittedClaim(attemptCount);if(succeeded)observeCommittedQueueTransition("committedSucceeded",1);return succeeded;
}

export async function processNode7DiscoveryBatch(input:{workerId:string;queueLimit?:number;processLimit?:number;activityCandidateVariant?:ActivityCandidateVariant;incremental?:boolean}):Promise<{queued:number;processed:number}>{
  let queued:number;
  if(input.incremental){
    const limit=Math.min(input.queueLimit??250,250);
    const noveltyOutbox=await withTransaction(client=>drainNoveltyOutboxTransaction(client,limit));
    const noveltyReplay=await withTransaction(client=>reconcileNoveltyTransaction(client,limit));
    const compositionOutbox=await withTransaction(client=>drainCompositionOutboxTransaction(client,limit));
    const compositionReplay=await withTransaction(client=>reconcileCompositionTransaction(client,limit));
    queued=noveltyOutbox.queued+noveltyReplay.queued+compositionOutbox.queued+compositionReplay.queued;
  }else queued=await queuePendingDiscoveryJobs(input.queueLimit??500,input.activityCandidateVariant);
  const processLimit=input.processLimit??100;
  if(!Number.isInteger(processLimit)||processLimit<1||processLimit>1_000)throw new Error("Invalid NODE-7 discovery process limit");
  let processed=0;for(let index=0;index<processLimit;index+=1){if(!(await processNextDiscoveryJob(input.workerId,input.incremental===true)))break;processed+=1;}
  return{queued,processed};
}
