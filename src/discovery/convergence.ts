import { observeHandledWorkerError, observeCommittedQueueTransition, observeCommittedClaim } from "../runtime/worker-telemetry.js";
import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { pool, withTransaction } from "../db/pool.js";
import { canonicalJsonStringify } from "../runtime/raw-record.js";
import { activityCandidateSql, type ActivityCandidateVariant } from "./activity-candidate-sql.js";
import { classifyQueueFailure } from "../runtime/queue-retry.js";
import {
  classifyNode7Convergence,
  type Node7FindingType,
} from "./contracts.js";

function sha256(value: unknown): string {
  return createHash("sha256").update(canonicalJsonStringify(value)).digest("hex");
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

export async function queuePendingConvergenceJobs(limit = 500, activityVariant: ActivityCandidateVariant = "legacy"): Promise<number> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 5_000) throw new Error("Invalid NODE-7 convergence queue limit");
  const result = await pool.query<PendingActivityRow>(
    activityCandidateSql("convergence", activityVariant),
    [limit],
  );

  let queued = 0;
  for (const row of result.rows) {
    const idempotencyKey = sha256({
      projectionKind: "CONVERGENCE",
      activityRevisionId: row.activity_revision_id,
      policyRevisionId: row.policy_revision_id,
    });
    const inserted = await pool.query(
      `INSERT INTO node7_projection_jobs(
         projection_kind,subject_type,subject_key,resolution,window_start,window_end,
         policy_revision_id,trigger_activity_bucket_revision_id,idempotency_key
       ) VALUES ('CONVERGENCE',$1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (idempotency_key) DO NOTHING`,
      [
        row.entity_type,
        row.entity_key,
        row.resolution,
        row.bucket_start.toISOString(),
        row.bucket_end.toISOString(),
        row.policy_revision_id,
        row.activity_revision_id,
        idempotencyKey,
      ],
    );
    queued += inserted.rowCount ?? 0;
    observeCommittedQueueTransition("committedEnqueued", inserted.rowCount ?? 0);
  }
  return queued;
}

interface ConvergenceJobRow {
  attempt_count: number;
  max_attempts: number;
  id: string;
  subject_type: string;
  subject_key: string;
  resolution: "HOUR" | "DAY";
  window_start: Date;
  window_end: Date;
  policy_revision_id: string;
  trigger_activity_bucket_revision_id: string;
}

async function claimConvergenceJob(client: PoolClient, workerId: string, policyId: string | null = null): Promise<ConvergenceJobRow | null> {
  const claimed = await client.query<ConvergenceJobRow>(
    `WITH candidate AS (
       SELECT id FROM node7_projection_jobs
       WHERE projection_kind='CONVERGENCE'
         AND (state IN ('QUEUED','FAILED') OR (state='RUNNING' AND lease_expires_at<now()))
         AND ($2::uuid IS NULL OR policy_revision_id=$2)
         AND available_at <= now()
         AND (lease_expires_at IS NULL OR lease_expires_at < now())
       ORDER BY created_at,id
       FOR UPDATE SKIP LOCKED
       LIMIT 1
     )
     UPDATE node7_projection_jobs job
     SET state='RUNNING',lease_owner=$1,lease_expires_at=now()+interval '2 minutes',
         attempt_count=attempt_count+1,started_at=COALESCE(started_at,now()),updated_at=now(),
         failure_code=NULL,failure_message=NULL
     FROM candidate
     WHERE job.id=candidate.id
     RETURNING job.id,job.attempt_count,job.max_attempts,job.subject_type,job.subject_key,job.resolution,
               job.window_start,job.window_end,job.policy_revision_id,
               job.trigger_activity_bucket_revision_id`,
    [workerId, policyId],
  );
  return claimed.rows[0] ?? null;
}

interface ActivityRevisionRow {
  id: string;
  state: "ACTIVE" | "EMPTY";
  observation_count: number;
  source_definition_count: number;
  upstream_origin_count: number;
  source_class_count: number;
  instant_observation_count: number;
  date_observation_count: number;
}

interface ObservationTimeRow {
  time_precision: "INSTANT" | "DATE";
  observed_time: Date | null;
  observed_date: string | null;
}

function findingKey(input: {
  findingType: Node7FindingType;
  entityType: string;
  entityKey: string;
  resolution: "HOUR" | "DAY";
  windowStart: string;
  policyRevisionId: string;
}): string {
  return sha256(input);
}

async function appendFindingRevision(input: {
  client: PoolClient;
  job: ConvergenceJobRow;
  activity: ActivityRevisionRow;
  findingType: Node7FindingType;
  state: "ACTIVE" | "RETRACTED";
  timePrecision: "INSTANT" | "DATE" | "MIXED";
  firstObservedTime: string | null;
  lastObservedTime: string | null;
  firstObservedDate: string | null;
  lastObservedDate: string | null;
  observationSpanSeconds: number | null;
}): Promise<void> {
  const key = findingKey({
    findingType: input.findingType,
    entityType: input.job.subject_type,
    entityKey: input.job.subject_key,
    resolution: input.job.resolution,
    windowStart: input.job.window_start.toISOString(),
    policyRevisionId: input.job.policy_revision_id,
  });

  const prior = await input.client.query<{
    current_revision_id: string;
    revision_number: number;
    state: "ACTIVE" | "RETRACTED";
    input_fingerprint: string;
  }>(
    `SELECT head.current_revision_id,revision.revision_number,revision.state,revision.input_fingerprint
     FROM convergence_finding_heads head
     JOIN convergence_finding_revisions revision ON revision.id=head.current_revision_id
     WHERE head.finding_key=$1
     FOR UPDATE OF head`,
    [key],
  );
  const previous = prior.rows[0];
  const fingerprint = sha256({
    findingType: input.findingType,
    state: input.state,
    activityRevisionId: input.activity.id,
    policyRevisionId: input.job.policy_revision_id,
  });
  if (previous?.input_fingerprint === fingerprint) return;

  const inserted = await input.client.query<{ id: string }>(
    `INSERT INTO convergence_finding_revisions(
       finding_key,revision_number,state,finding_type,entity_type,entity_key,resolution,
       window_start,window_end,time_precision,source_definition_count,upstream_origin_count,
       source_class_count,observation_count,first_observed_time,last_observed_time,
       first_observed_date,last_observed_date,observation_span_seconds,policy_revision_id,
       input_fingerprint,supersedes_id
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)
     RETURNING id`,
    [
      key,
      (previous?.revision_number ?? 0) + 1,
      input.state,
      input.findingType,
      input.job.subject_type,
      input.job.subject_key,
      input.job.resolution,
      input.job.window_start.toISOString(),
      input.job.window_end.toISOString(),
      input.timePrecision,
      input.activity.source_definition_count,
      input.activity.upstream_origin_count,
      input.activity.source_class_count,
      input.activity.observation_count,
      input.firstObservedTime,
      input.lastObservedTime,
      input.firstObservedDate,
      input.lastObservedDate,
      input.observationSpanSeconds,
      input.job.policy_revision_id,
      fingerprint,
      previous?.current_revision_id ?? null,
    ],
  );
  const revisionId = inserted.rows[0]?.id;
  if (!revisionId) throw new Error("NODE-7 convergence revision insert failed");

  await input.client.query(
    `INSERT INTO convergence_finding_inputs(finding_revision_id,activity_bucket_revision_id)
     VALUES ($1,$2)`,
    [revisionId, input.activity.id],
  );

  await input.client.query(
    `INSERT INTO convergence_finding_heads(
       finding_key,current_revision_id,state,finding_type,entity_type,entity_key,resolution,
       window_start,window_end,updated_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,now())
     ON CONFLICT (finding_key) DO UPDATE SET
       current_revision_id=EXCLUDED.current_revision_id,
       state=EXCLUDED.state,
       finding_type=EXCLUDED.finding_type,
       entity_type=EXCLUDED.entity_type,
       entity_key=EXCLUDED.entity_key,
       resolution=EXCLUDED.resolution,
       window_start=EXCLUDED.window_start,
       window_end=EXCLUDED.window_end,
       updated_at=now()`,
    [
      key,
      revisionId,
      input.state,
      input.findingType,
      input.job.subject_type,
      input.job.subject_key,
      input.job.resolution,
      input.job.window_start.toISOString(),
      input.job.window_end.toISOString(),
    ],
  );
}

async function recomputeConvergence(client: PoolClient, job: ConvergenceJobRow): Promise<void> {
  await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, [
    `node7:convergence:${job.subject_type}:${job.subject_key}:${job.resolution}:${job.window_start.toISOString()}`,
  ]);

  const activityResult = await client.query<ActivityRevisionRow>(
    `SELECT id,state,observation_count,source_definition_count,upstream_origin_count,
            source_class_count,instant_observation_count,date_observation_count
     FROM entity_activity_bucket_revisions WHERE id=$1`,
    [job.trigger_activity_bucket_revision_id],
  );
  const activity = activityResult.rows[0];
  if (!activity) throw new Error("NODE-7 convergence activity input missing");

  const observationTimes = await client.query<ObservationTimeRow>(
    `SELECT observation.time_precision,observation.observed_time,observation.observed_date::text
     FROM entity_activity_bucket_inputs input
     JOIN entity_observation_revisions observation ON observation.id=input.entity_observation_revision_id
     WHERE input.bucket_revision_id=$1
     ORDER BY COALESCE(observation.observed_time,observation.observed_date::timestamptz), observation.id`,
    [activity.id],
  );
  const rows = observationTimes.rows;
  const allInstant = rows.length > 0 && rows.every((row) => row.time_precision === "INSTANT");
  const allDate = rows.length > 0 && rows.every((row) => row.time_precision === "DATE");
  const timePrecision: "INSTANT" | "DATE" | "MIXED" = allInstant ? "INSTANT" : allDate ? "DATE" : "MIXED";

  const instants = rows.flatMap((row) => row.observed_time ? [row.observed_time] : []).sort((a, b) => a.getTime() - b.getTime());
  const dates = rows.flatMap((row) => row.observed_date ? [row.observed_date] : []).sort();
  const firstObservedTime = allInstant ? instants[0]?.toISOString() ?? null : null;
  const lastObservedTime = allInstant ? instants.at(-1)?.toISOString() ?? null : null;
  const firstObservedDate = allDate ? dates[0] ?? null : null;
  const lastObservedDate = allDate ? dates.at(-1) ?? null : null;
  const observationSpanSeconds = allInstant && instants[0] && instants.at(-1)
    ? Math.max(0, Math.floor(((instants.at(-1) as Date).getTime() - instants[0].getTime()) / 1_000))
    : null;

  const policy = await client.query<{ config: unknown }>(
    `SELECT revision.config FROM node7_derivation_policy_revisions revision WHERE revision.id=$1`,
    [job.policy_revision_id],
  );
  const config = policy.rows[0]?.config;
  const concurrentWindowValue = typeof config === "object" && config !== null && !Array.isArray(config)
    ? (config as Record<string, unknown>).concurrentWindowHours
    : undefined;
  const concurrentWindowHours = typeof concurrentWindowValue === "number" && Number.isFinite(concurrentWindowValue)
    ? concurrentWindowValue
    : 6;

  const classification = activity.state === "ACTIVE"
    ? classifyNode7Convergence({
        sourceDefinitionCount: activity.source_definition_count,
        upstreamOriginCount: activity.upstream_origin_count,
        sourceClassCount: activity.source_class_count,
        timePrecision: timePrecision === "INSTANT" ? "INSTANT" : "DATE",
        observationSpanSeconds,
        concurrentWindowSeconds: Math.round(concurrentWindowHours * 3_600),
      })
    : { findingTypes: [] as Node7FindingType[], concurrentEligible: false };
  const expected = new Set(classification.findingTypes);
  const allTypes: Node7FindingType[] = [
    "SOURCE_SYSTEM_OVERLAP",
    "MULTI_ORIGIN_CONVERGENCE",
    "CROSS_CLASS_CONVERGENCE",
    "CONCURRENT_MOVEMENT",
  ];

  for (const findingType of allTypes) {
    const key = findingKey({
      findingType,
      entityType: job.subject_type,
      entityKey: job.subject_key,
      resolution: job.resolution,
      windowStart: job.window_start.toISOString(),
      policyRevisionId: job.policy_revision_id,
    });
    const current = await client.query<{ state: "ACTIVE" | "RETRACTED" }>(
      `SELECT state FROM convergence_finding_heads WHERE finding_key=$1`,
      [key],
    );
    const shouldBeActive = expected.has(findingType);
    if (!shouldBeActive && current.rows[0]?.state !== "ACTIVE") continue;
    await appendFindingRevision({
      client,
      job,
      activity,
      findingType,
      state: shouldBeActive ? "ACTIVE" : "RETRACTED",
      timePrecision,
      firstObservedTime,
      lastObservedTime,
      firstObservedDate,
      lastObservedDate,
      observationSpanSeconds,
    });
  }

  await client.query(
    `INSERT INTO convergence_projection_receipts(activity_bucket_revision_id,policy_revision_id)
     VALUES ($1,$2) ON CONFLICT DO NOTHING`,
    [activity.id, job.policy_revision_id],
  );
  await client.query(
    `UPDATE node7_projection_jobs
     SET state='SUCCEEDED',lease_owner=NULL,lease_expires_at=NULL,finished_at=now(),updated_at=now()
     WHERE id=$1`,
    [job.id],
  );
}

interface PendingConvergenceOutboxRow {
  activity_revision_id: string;
}

interface ConvergenceReplayRow {
  activity_revision_id: string;
  entity_type: string;
  entity_key: string;
  resolution: "HOUR" | "DAY";
  bucket_start: Date;
  bucket_end: Date;
  policy_revision_id: string;
}

async function enqueueConvergenceRows(client: PoolClient, rows: ConvergenceReplayRow[]): Promise<number> {
  let queued = 0;
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.activity_revision_id)) continue;
    seen.add(row.activity_revision_id);
    const idempotencyKey = sha256({
      projectionKind: "CONVERGENCE",
      activityRevisionId: row.activity_revision_id,
      policyRevisionId: row.policy_revision_id,
    });
    const inserted = await client.query(
      `INSERT INTO node7_projection_jobs(
         projection_kind,subject_type,subject_key,resolution,window_start,window_end,
         policy_revision_id,trigger_activity_bucket_revision_id,idempotency_key
       ) VALUES ('CONVERGENCE',$1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (idempotency_key) DO NOTHING`,
      [row.entity_type,row.entity_key,row.resolution,row.bucket_start,row.bucket_end,
       row.policy_revision_id,row.activity_revision_id,idempotencyKey],
    );
    queued += inserted.rowCount ?? 0;
  }
  return queued;
}

async function currentConvergenceRows(
  client: PoolClient,
  revisionIds: string[],
  policyId: string,
): Promise<ConvergenceReplayRow[]> {
  if (revisionIds.length === 0) return [];
  const result = await client.query<ConvergenceReplayRow>(
    `SELECT head.current_revision_id AS activity_revision_id, head.entity_type,head.entity_key,
            head.resolution,head.bucket_start,head.bucket_end,$2::uuid AS policy_revision_id
     FROM entity_activity_bucket_revisions revision
     JOIN entity_activity_bucket_heads head
       ON head.entity_type=revision.entity_type AND head.entity_key=revision.entity_key
      AND head.resolution=revision.resolution AND head.bucket_start=revision.bucket_start
     WHERE revision.id=ANY($1::uuid[])
     ORDER BY head.current_revision_id`,
    [revisionIds,policyId],
  );
  return result.rows;
}

export async function drainConvergenceOutboxTransaction(
  client: PoolClient,
  limit: number,
): Promise<{processed:number;queued:number}> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 250) throw new Error("Invalid convergence outbox limit");
  const policyId = (await client.query<{current_revision_id:string}>(
    "SELECT current_revision_id FROM node7_derivation_policy_heads WHERE policy_key='CONVERGENCE' FOR SHARE",
  )).rows[0]?.current_revision_id;
  if (!policyId) return {processed:0,queued:0};
  await client.query("SELECT entity_type FROM node7_entity_capabilities ORDER BY entity_type FOR SHARE");
  const events = await client.query<PendingConvergenceOutboxRow>(
    `SELECT entity_activity_revision_id AS activity_revision_id
     FROM entity_convergence_outbox
     WHERE processed_at IS NULL
     ORDER BY created_at,entity_activity_revision_id
     LIMIT $1 FOR UPDATE SKIP LOCKED`,
    [limit],
  );
  const ids = events.rows.map(row => row.activity_revision_id);
  const rows = await currentConvergenceRows(client,ids,policyId);
  const queued = await enqueueConvergenceRows(client,rows);
  const ack = await client.query(
    "UPDATE entity_convergence_outbox SET processed_at=GREATEST(clock_timestamp(),created_at) WHERE entity_activity_revision_id=ANY($1::uuid[]) AND processed_at IS NULL",
    [ids],
  );
  if ((ack.rowCount ?? 0) !== ids.length) throw new Error("Convergence outbox acknowledgement mismatch");
  return {processed:ids.length,queued};
}

export async function reconcileConvergenceTransaction(
  client: PoolClient,
  limit: number,
): Promise<{queued:number;complete:boolean;generation:string}> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 250) throw new Error("Invalid convergence reconciliation limit");
  const policyId = (await client.query<{current_revision_id:string}>(
    "SELECT current_revision_id FROM node7_derivation_policy_heads WHERE policy_key='CONVERGENCE' FOR SHARE",
  )).rows[0]?.current_revision_id;
  if (!policyId) return {queued:0,complete:false,generation:"0"};
  const caps = await client.query<{entity_type:string;convergence_enabled:boolean}>(
    "SELECT entity_type,convergence_enabled FROM node7_entity_capabilities ORDER BY entity_type FOR SHARE",
  );
  const signature = sha256(caps.rows);
  await client.query(
    `INSERT INTO entity_convergence_reconciliation(singleton,policy_revision_id,capability_sha256)
     VALUES(true,$1,$2) ON CONFLICT(singleton) DO NOTHING`,
    [policyId,signature],
  );
  const state = (await client.query<{
    policy_revision_id:string; capability_sha256:string; cursor_activity_revision_id:string|null;
    complete:boolean; generation:string;
  }>(
    `SELECT policy_revision_id,capability_sha256,cursor_activity_revision_id,complete,generation::text
     FROM entity_convergence_reconciliation WHERE singleton FOR UPDATE`,
  )).rows[0];
  if (!state) throw new Error("Missing convergence reconciliation state");
  const changed = state.policy_revision_id !== policyId || state.capability_sha256 !== signature;
  if (!changed && state.complete) return {queued:0,complete:true,generation:state.generation};
  const page = await client.query<ConvergenceReplayRow>(
    `SELECT head.current_revision_id AS activity_revision_id,head.entity_type,head.entity_key,
            head.resolution,head.bucket_start,head.bucket_end,$3::uuid AS policy_revision_id
     FROM entity_activity_bucket_revisions revision
     JOIN entity_activity_bucket_heads head
       ON head.current_revision_id=revision.id
     JOIN node7_entity_capabilities capability
       ON capability.entity_type=head.entity_type AND capability.convergence_enabled=true
     WHERE ${state.cursor_activity_revision_id === null ? "$1::uuid IS NULL" : "revision.id>$1::uuid"}
     ORDER BY revision.id LIMIT $2`,
    [state.cursor_activity_revision_id,limit,policyId],
  );
  const queued = await enqueueConvergenceRows(client,page.rows);
  const nextCursor = page.rows.at(-1)?.activity_revision_id ?? state.cursor_activity_revision_id;
  const complete = page.rows.length < limit;
  const updated = await client.query<{generation:string}>(
    `UPDATE entity_convergence_reconciliation
     SET policy_revision_id=$1,capability_sha256=$2,cursor_activity_revision_id=$3,
         complete=$4,generation=generation+CASE WHEN $5 THEN 1 ELSE 0 END,updated_at=now()
     WHERE singleton RETURNING generation::text`,
    [policyId,signature,nextCursor,complete,changed],
  );
  return {queued,complete,generation:updated.rows[0]!.generation};
}

export async function processConvergenceJobTransaction(
  client: PoolClient,
  workerId: string,
  activeOnly = false,
): Promise<{succeeded:boolean;attemptCount:number|null}> {
  if (!workerId.trim()) throw new Error("NODE-7 convergence worker requires a worker id");
  let policyId: string|null = null;
  if (activeOnly) {
    policyId = (await client.query<{current_revision_id:string}>(
      "SELECT current_revision_id FROM node7_derivation_policy_heads WHERE policy_key='CONVERGENCE' FOR SHARE",
    )).rows[0]?.current_revision_id ?? null;
    if (!policyId) return {succeeded:false,attemptCount:null};
  }
  const job = await claimConvergenceJob(client,workerId,policyId);
  if (!job) return {succeeded:false,attemptCount:null};
  try {
    await recomputeConvergence(client,job);
    return {succeeded:true,attemptCount:job.attempt_count};
  } catch (error) {
    observeHandledWorkerError(error);
    const message = error instanceof Error ? error.message.slice(0,500) : "Unknown NODE-7 convergence error";
    const decision=classifyQueueFailure(error,job.attempt_count,job.max_attempts,"CONVERGENCE_PROJECTION");
    await client.query(`UPDATE node7_projection_jobs SET state=$2,lease_owner=NULL,lease_expires_at=NULL,
      available_at=now()+make_interval(secs=>$3),failure_code=$4,failure_message=$5,finished_at=now(),updated_at=now() WHERE id=$1`,
      [job.id,decision.state,decision.delaySeconds,decision.failureCode,decision.message]);
    return {succeeded:false,attemptCount:job.attempt_count};
  }
}

export async function processNextConvergenceJob(workerId: string, activeOnly = false): Promise<boolean> {
  let attemptCount: number|null = null;
  const succeeded = await withTransaction(async client => {
    const result = await processConvergenceJobTransaction(client,workerId,activeOnly);
    attemptCount = result.attemptCount;
    return result.succeeded;
  });
  if (attemptCount !== null) observeCommittedClaim(attemptCount);
  if (succeeded) observeCommittedQueueTransition("committedSucceeded",1);
  return succeeded;
}

export async function processNode7ConvergenceBatch(input: {
  workerId: string;
  queueLimit?: number;
  processLimit?: number;
  activityCandidateVariant?: ActivityCandidateVariant;
  incremental?: boolean;
}): Promise<{ queued: number; processed: number }> {
  let queued: number;
  if (input.incremental) {
    const limit = Math.min(input.queueLimit ?? 250,250);
    const outbox = await withTransaction(client => drainConvergenceOutboxTransaction(client,limit));
    const replay = await withTransaction(client => reconcileConvergenceTransaction(client,limit));
    queued = outbox.queued + replay.queued;
  } else {
    queued = await queuePendingConvergenceJobs(input.queueLimit ?? 500, input.activityCandidateVariant);
  }
  const processLimit = input.processLimit ?? 100;
  if (!Number.isInteger(processLimit) || processLimit < 1 || processLimit > 1_000) throw new Error("Invalid NODE-7 convergence process limit");
  let processed = 0;
  for (let index = 0; index < processLimit; index += 1) {
    if (!(await processNextConvergenceJob(input.workerId,input.incremental===true))) break;
    processed += 1;
  }
  return { queued, processed };
}
