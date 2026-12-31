import { observeHandledWorkerError, observeCommittedQueueTransition, observeCommittedClaim } from "../runtime/worker-telemetry.js";
import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { withTransaction } from "../db/pool.js";
import { canonicalJsonStringify } from "../runtime/raw-record.js";

export type Node7ActivityResolution = "HOUR" | "DAY";

export interface ActivityWindow {
  resolution: Node7ActivityResolution;
  start: string;
  end: string;
}

function sha256(value: unknown): string {
  return createHash("sha256").update(canonicalJsonStringify(value)).digest("hex");
}

function floorHour(date: Date): Date {
  return new Date(Date.UTC(
    date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), date.getUTCHours(), 0, 0, 0,
  ));
}

function floorDay(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), 0, 0, 0, 0));
}

export function activityWindowsForObservation(input: {
  observedTime: string | null;
  observedDate: string | null;
  timePrecision: "INSTANT" | "DATE";
}): ActivityWindow[] {
  if (input.timePrecision === "DATE") {
    if (!input.observedDate || input.observedTime) throw new Error("DATE observation requires observedDate only");
    const day = new Date(`${input.observedDate}T00:00:00.000Z`);
    if (!Number.isFinite(day.getTime())) throw new Error("Invalid observedDate");
    return [{
      resolution: "DAY",
      start: day.toISOString(),
      end: new Date(day.getTime() + 86_400_000).toISOString(),
    }];
  }

  if (!input.observedTime || input.observedDate) throw new Error("INSTANT observation requires observedTime only");
  const instant = new Date(input.observedTime);
  if (!Number.isFinite(instant.getTime())) throw new Error("Invalid observedTime");
  const hour = floorHour(instant);
  const day = floorDay(instant);
  return [
    {
      resolution: "HOUR",
      start: hour.toISOString(),
      end: new Date(hour.getTime() + 3_600_000).toISOString(),
    },
    {
      resolution: "DAY",
      start: day.toISOString(),
      end: new Date(day.getTime() + 86_400_000).toISOString(),
    },
  ];
}

interface PendingObservationRow {
  revision_id: string;
  entity_type: string;
  entity_key: string;
  observed_time: Date | null;
  observed_date: string | null;
  time_precision: "INSTANT" | "DATE";
  policy_revision_id: string;
}

export async function queuePendingActivityProjectionJobs(limit = 500): Promise<number> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 5_000) throw new Error("Invalid NODE-7 activity queue limit");

  const queued = await withTransaction(client => queuePendingActivityProjectionJobsTransaction(client,limit));
  observeCommittedQueueTransition("committedEnqueued",queued);
  return queued;
}

export async function queuePendingActivityProjectionJobsTransaction(client:PoolClient,limit:number):Promise<number>{
  if (!Number.isInteger(limit) || limit < 1 || limit > 5_000) throw new Error("Invalid NODE-7 activity queue limit");
  const result = await client.query<PendingObservationRow>(
    `SELECT revision.id AS revision_id, revision.entity_type, revision.entity_key,
            revision.observed_time, revision.observed_date::text, revision.time_precision,
            policy.current_revision_id AS policy_revision_id
     FROM entity_observation_revisions revision
     JOIN node7_entity_capabilities capability
       ON capability.entity_type=revision.entity_type AND capability.convergence_enabled=true
     JOIN node7_derivation_policy_heads policy ON policy.policy_key='CONVERGENCE'
     WHERE NOT EXISTS (
       SELECT 1 FROM node7_projection_receipts receipt
       WHERE receipt.entity_observation_revision_id=revision.id
         AND receipt.policy_revision_id=policy.current_revision_id
         AND receipt.projection_kind='ENTITY_ACTIVITY'
     )
     ORDER BY revision.created_at, revision.id
     LIMIT $1`,
    [limit],
  );

  return enqueueActivityRows(client,result.rows);
}

async function enqueueActivityRows(client: PoolClient, rows: PendingObservationRow[], includePrevious=false): Promise<number> {
  const previous = includePrevious && rows.length ? await client.query<PendingObservationRow & {trigger_id:string}>(`SELECT child.id AS trigger_id, prior.id AS revision_id,prior.entity_type,prior.entity_key,prior.observed_time,prior.observed_date::text,prior.time_precision,$2::uuid AS policy_revision_id FROM entity_observation_revisions child JOIN entity_observation_revisions prior ON prior.id=child.supersedes_id WHERE child.id=ANY($1::uuid[])`,[rows.map(row=>row.revision_id),rows[0]?.policy_revision_id]) : null;
  const predecessors=new Map(previous?.rows.map(row=>[row.trigger_id,row])??[]);
  let queued = 0;
  for (const row of (includePrevious ? [...rows].sort((a,b)=>a.revision_id<b.revision_id?-1:a.revision_id>b.revision_id?1:0) : rows)) {
    const windows = activityWindowsForObservation({
      observedTime: row.observed_time?.toISOString() ?? null,
      observedDate: row.observed_date,
      timePrecision: row.time_precision,
    });
    const prior=predecessors.get(row.revision_id);
    if(prior){
      if(prior.entity_type!==row.entity_type||prior.entity_key!==row.entity_key)throw new Error("Activity predecessor identity changed");
      for(const window of activityWindowsForObservation({observedTime:prior.observed_time?.toISOString()??null,observedDate:prior.observed_date,timePrecision:prior.time_precision})){
        if(!windows.some(w=>w.resolution===window.resolution&&w.start===window.start))windows.push(window);
      }
    }
    if(includePrevious) windows.sort((a,b)=>`${a.resolution}:${a.start}`.localeCompare(`${b.resolution}:${b.start}`));
    for (const window of windows) {
      const scope = `${window.resolution}:${window.start}`;
      const idempotencyKey = sha256({
        projectionKind: "ENTITY_ACTIVITY",
        revisionId: row.revision_id,
        policyRevisionId: row.policy_revision_id,
        entityType: row.entity_type,
        entityKey: row.entity_key,
        scope,
      });
      const inserted = await client.query(
        `INSERT INTO node7_projection_jobs(
           projection_kind,subject_type,subject_key,resolution,window_start,window_end,
           policy_revision_id,trigger_observation_revision_id,idempotency_key
         ) VALUES ('ENTITY_ACTIVITY',$1,$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT (idempotency_key) DO NOTHING`,
        [
          row.entity_type,
          row.entity_key,
          window.resolution,
          window.start,
          window.end,
          row.policy_revision_id,
          row.revision_id,
          idempotencyKey,
        ],
      );
      queued += inserted.rowCount ?? 0;

    }
  }
  return queued;
}


export async function drainActivityOutboxTransaction(client: PoolClient, limit: number): Promise<{processed:number;queued:number}> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 250) throw new Error("Invalid activity outbox limit");
  const policy = await client.query<{current_revision_id:string}>("SELECT current_revision_id FROM node7_derivation_policy_heads WHERE policy_key='CONVERGENCE' FOR SHARE");
  const policyId = policy.rows[0]?.current_revision_id;
  if (!policyId) return {processed:0,queued:0};
  await client.query("SELECT entity_type FROM node7_entity_capabilities ORDER BY entity_type FOR SHARE");
  const events = await client.query<PendingObservationRow>(`SELECT revision.id AS revision_id, revision.entity_type, revision.entity_key,
    revision.observed_time, revision.observed_date::text, revision.time_precision, $2::uuid AS policy_revision_id
    FROM entity_activity_outbox event JOIN entity_observation_revisions revision ON revision.id=event.entity_observation_revision_id
    JOIN node7_entity_capabilities capability ON capability.entity_type=revision.entity_type AND capability.convergence_enabled=true
    WHERE event.processed_at IS NULL ORDER BY event.created_at,event.entity_observation_revision_id
    LIMIT $1 FOR UPDATE OF event SKIP LOCKED`,[limit,policyId]);
  const queued=await enqueueActivityRows(client,events.rows,true);
  const ack=await client.query("UPDATE entity_activity_outbox SET processed_at=GREATEST(clock_timestamp(),created_at) WHERE entity_observation_revision_id=ANY($1::uuid[]) AND processed_at IS NULL",[events.rows.map(row=>row.revision_id)]);
  if(ack.rowCount!==events.rows.length) throw new Error("Activity outbox acknowledgement mismatch");
  return {processed:events.rows.length,queued};
}

interface ActivityJobRow {
  attempt_count: number;
  max_attempts: number;
  id: string;
  subject_type: string;
  subject_key: string;
  resolution: Node7ActivityResolution;
  window_start: Date;
  window_end: Date;
  policy_revision_id: string;
  trigger_observation_revision_id: string;
}

interface ActivityObservationRow {
  revision_id: string;
  source_definition_id: string;
  source_key: string;
  upstream_origin_key: string;
  source_class: string;
  observation_basis: string;
  time_precision: "INSTANT" | "DATE";
  observed_time: Date | null;
  observed_date: string | null;
}

async function claimActivityJob(client: PoolClient, workerId: string, policyId:string|null=null): Promise<ActivityJobRow | null> {
  const claimed = await client.query<ActivityJobRow>(
    `WITH candidate AS (
       SELECT id FROM node7_projection_jobs
       WHERE projection_kind='ENTITY_ACTIVITY'
         AND (state IN ('QUEUED','FAILED') OR (state='RUNNING' AND lease_expires_at<now()))
         AND ($2::uuid IS NULL OR policy_revision_id=$2)
         AND available_at <= now()
         AND (lease_expires_at IS NULL OR lease_expires_at < now())
       ORDER BY created_at, id
       FOR UPDATE SKIP LOCKED
       LIMIT 1
     )
     UPDATE node7_projection_jobs job
     SET state='RUNNING', lease_owner=$1, lease_expires_at=now()+interval '2 minutes',
         attempt_count=attempt_count+1, started_at=COALESCE(started_at,now()), updated_at=now(),
         failure_code=NULL, failure_message=NULL
     FROM candidate
     WHERE job.id=candidate.id
     RETURNING job.id,job.attempt_count,job.max_attempts,job.subject_type,job.subject_key,job.resolution,
               job.window_start,job.window_end,job.policy_revision_id,
               job.trigger_observation_revision_id`,
    [workerId,policyId],
  );
  return claimed.rows[0] ?? null;
}

function activityFingerprint(input: {
  policyRevisionId: string;
  entityType: string;
  entityKey: string;
  resolution: Node7ActivityResolution;
  windowStart: string;
  windowEnd: string;
  revisionIds: string[];
}): string {
  return sha256({
    ...input,
    revisionIds: [...input.revisionIds].sort(),
  });
}

async function recomputeActivityBucket(client: PoolClient, job: ActivityJobRow): Promise<void> {
  await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, [
    `node7:${job.subject_type}:${job.subject_key}:${job.resolution}:${job.window_start.toISOString()}`,
  ]);

  const observations = await client.query<ActivityObservationRow>(
    `SELECT revision.id AS revision_id, head.source_definition_id,
            source.source_key, source.upstream_origin_key, source.source_class,
            revision.observation_basis, revision.time_precision,
            revision.observed_time, revision.observed_date::text
     FROM entity_observation_heads head
     JOIN entity_observation_revisions revision ON revision.id=head.current_revision_id
     JOIN source_definitions source ON source.id=head.source_definition_id
     WHERE head.entity_type=$1 AND head.entity_key=$2 AND head.state='ACTIVE'
       AND (
         ($3='HOUR' AND head.observed_time >= $4 AND head.observed_time < $5)
         OR
         ($3='DAY' AND (
           (head.observed_time >= $4 AND head.observed_time < $5)
           OR (head.observed_date >= $4::timestamptz::date AND head.observed_date < $5::timestamptz::date)
         ))
       )
     ORDER BY revision.id`,
    [job.subject_type, job.subject_key, job.resolution, job.window_start.toISOString(), job.window_end.toISOString()],
  );

  const rows = observations.rows;
  const fingerprint = activityFingerprint({
    policyRevisionId: job.policy_revision_id,
    entityType: job.subject_type,
    entityKey: job.subject_key,
    resolution: job.resolution,
    windowStart: job.window_start.toISOString(),
    windowEnd: job.window_end.toISOString(),
    revisionIds: rows.map((row) => row.revision_id),
  });

  const prior = await client.query<{
    current_revision_id: string;
    revision_number: number;
    input_fingerprint: string;
  }>(
    `SELECT head.current_revision_id, revision.revision_number, revision.input_fingerprint
     FROM entity_activity_bucket_heads head
     JOIN entity_activity_bucket_revisions revision ON revision.id=head.current_revision_id
     WHERE head.entity_type=$1 AND head.entity_key=$2 AND head.resolution=$3 AND head.bucket_start=$4
     FOR UPDATE OF head`,
    [job.subject_type, job.subject_key, job.resolution, job.window_start.toISOString()],
  );
  const previous = prior.rows[0];

  if (previous?.input_fingerprint !== fingerprint) {
    const sources = new Set(rows.map((row) => row.source_definition_id));
    const origins = new Set(rows.map((row) => row.upstream_origin_key));
    const classes = new Set(rows.map((row) => row.source_class));
    const instantCount = rows.filter((row) => row.time_precision === "INSTANT").length;
    const dateCount = rows.filter((row) => row.time_precision === "DATE").length;

    const inserted = await client.query<{ id: string }>(
      `INSERT INTO entity_activity_bucket_revisions(
         entity_type,entity_key,resolution,bucket_start,bucket_end,state,
         observation_count,source_definition_count,upstream_origin_count,source_class_count,
         instant_observation_count,date_observation_count,policy_revision_id,input_fingerprint,
         revision_number,supersedes_id
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
       RETURNING id`,
      [
        job.subject_type,
        job.subject_key,
        job.resolution,
        job.window_start.toISOString(),
        job.window_end.toISOString(),
        rows.length === 0 ? "EMPTY" : "ACTIVE",
        rows.length,
        sources.size,
        origins.size,
        classes.size,
        instantCount,
        dateCount,
        job.policy_revision_id,
        fingerprint,
        (previous?.revision_number ?? 0) + 1,
        previous?.current_revision_id ?? null,
      ],
    );
    const revisionId = inserted.rows[0]?.id;
    if (!revisionId) throw new Error("NODE-7 activity revision insert failed");

    const grouped = new Map<string, ActivityObservationRow[]>();
    for (const row of rows) {
      const list = grouped.get(row.source_definition_id) ?? [];
      list.push(row);
      grouped.set(row.source_definition_id, list);
    }

    for (const [sourceDefinitionId, members] of grouped) {
      const first = members[0];
      if (!first) continue;
      const instantMembers = members.filter((member) => member.time_precision === "INSTANT" && member.observed_time);
      const dateMembers = members.filter((member) => member.time_precision === "DATE" && member.observed_date);
      const homogeneousInstant = instantMembers.length === members.length;
      const homogeneousDate = dateMembers.length === members.length;
      const instantTimes = instantMembers.map((member) => member.observed_time as Date).sort((a, b) => a.getTime() - b.getTime());
      const dates = dateMembers.map((member) => member.observed_date as string).sort();

      await client.query(
        `INSERT INTO entity_activity_bucket_members(
           bucket_revision_id,source_definition_id,source_key,upstream_origin_key,source_class,
           observation_basis,observation_count,instant_observation_count,date_observation_count,
           first_observed_time,last_observed_time,first_observed_date,last_observed_date
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [
          revisionId,
          sourceDefinitionId,
          first.source_key,
          first.upstream_origin_key,
          first.source_class,
          first.observation_basis,
          members.length,
          instantMembers.length,
          dateMembers.length,
          homogeneousInstant ? instantTimes[0]?.toISOString() ?? null : null,
          homogeneousInstant ? instantTimes.at(-1)?.toISOString() ?? null : null,
          homogeneousDate ? dates[0] ?? null : null,
          homogeneousDate ? dates.at(-1) ?? null : null,
        ],
      );
    }

    for (const row of rows) {
      await client.query(
        `INSERT INTO entity_activity_bucket_inputs(bucket_revision_id,entity_observation_revision_id)
         VALUES ($1,$2) ON CONFLICT DO NOTHING`,
        [revisionId, row.revision_id],
      );
    }

    await client.query(
      `INSERT INTO entity_activity_bucket_heads(
         entity_type,entity_key,resolution,bucket_start,bucket_end,state,current_revision_id,updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,now())
       ON CONFLICT (entity_type,entity_key,resolution,bucket_start) DO UPDATE SET
         bucket_end=EXCLUDED.bucket_end,
         state=EXCLUDED.state,
         current_revision_id=EXCLUDED.current_revision_id,
         updated_at=now()`,
      [
        job.subject_type,
        job.subject_key,
        job.resolution,
        job.window_start.toISOString(),
        job.window_end.toISOString(),
        rows.length === 0 ? "EMPTY" : "ACTIVE",
        revisionId,
      ],
    );
  }

  const scope = `${job.resolution}:${job.window_start.toISOString()}`;
  await client.query(
    `INSERT INTO node7_projection_receipts(
       entity_observation_revision_id,policy_revision_id,projection_kind,projection_scope
     ) VALUES ($1,$2,'ENTITY_ACTIVITY',$3)
     ON CONFLICT DO NOTHING`,
    [job.trigger_observation_revision_id, job.policy_revision_id, scope],
  );

  await client.query(
    `UPDATE node7_projection_jobs
     SET state='SUCCEEDED',lease_owner=NULL,lease_expires_at=NULL,finished_at=now(),updated_at=now()
     WHERE id=$1`,
    [job.id],
  );
}

export async function processActivityJobTransaction(client:PoolClient,workerId:string,activeOnly=false):Promise<{succeeded:boolean;attemptCount:number|null}>{
  if(!workerId.trim()) throw new Error("NODE-7 activity worker requires a worker id");
  let policyId:string|null=null;
  if(activeOnly){
    policyId=(await client.query<{current_revision_id:string}>("SELECT current_revision_id FROM node7_derivation_policy_heads WHERE policy_key='CONVERGENCE' FOR SHARE")).rows[0]?.current_revision_id??null;
    if(!policyId)return {succeeded:false,attemptCount:null};
  }
  const job=await claimActivityJob(client,workerId,policyId);
  if(!job)return {succeeded:false,attemptCount:null};
  await client.query("SAVEPOINT node8p_activity_job");
  try{
    await recomputeActivityBucket(client,job);
    await client.query("RELEASE SAVEPOINT node8p_activity_job");
    return {succeeded:true,attemptCount:job.attempt_count};
  }catch(error){
    await client.query("ROLLBACK TO SAVEPOINT node8p_activity_job");
    await client.query("RELEASE SAVEPOINT node8p_activity_job");
    observeHandledWorkerError(error);
    const message=error instanceof Error?error.message.slice(0,500):"Unknown NODE-7 activity projection error";
    const decision=classifyQueueFailure(error,job.attempt_count,job.max_attempts,"ACTIVITY_PROJECTION");
    await client.query(`UPDATE node7_projection_jobs SET state=$2,lease_owner=NULL,lease_expires_at=NULL,
      available_at=now()+make_interval(secs=>$3),failure_code=$4,failure_message=$5,finished_at=now(),updated_at=now() WHERE id=$1`,
      [job.id,decision.state,decision.delaySeconds,decision.failureCode,decision.message]);
    return {succeeded:false,attemptCount:job.attempt_count};
  }
}

export async function processNextActivityProjectionJob(workerId:string,activeOnly=false):Promise<boolean>{
  const result=await withTransaction(client=>processActivityJobTransaction(client,workerId,activeOnly));
  if(result.attemptCount!==null)observeCommittedClaim(result.attemptCount);
  if(result.succeeded)observeCommittedQueueTransition("committedSucceeded",1);
  return result.succeeded;
}

export async function processNode7ActivityBatch(input: {
  workerId: string;
  queueLimit?: number;
  processLimit?: number;
  incremental?: boolean;
}): Promise<{ queued: number; processed: number }> {
  let queued:number;
  if(input.incremental){
    const limit=Math.min(input.queueLimit??250,250);
    const outbox=await withTransaction(client=>drainActivityOutboxTransaction(client,limit));
    const replay=await withTransaction(client=>reconcileActivityTransaction(client,limit));
    queued=outbox.queued+replay.queued;
    observeCommittedQueueTransition("committedEnqueued",queued);
  }else queued=await queuePendingActivityProjectionJobs(input.queueLimit??500);
  const processLimit = input.processLimit ?? 100;
  if (!Number.isInteger(processLimit) || processLimit < 1 || processLimit > 1_000) throw new Error("Invalid NODE-7 process limit");
  let processed = 0;
  for (let index = 0; index < processLimit; index += 1) {
    if (!(await processNextActivityProjectionJob(input.workerId,input.incremental===true))) break;
    processed += 1;
  }
  return { queued, processed };
}

/** Staged historical reconciliation. Adopt cursor only after transaction commit.
 * Restart from null on policy/capability changes or unknown commit outcome. */
export async function replayActivityPage(client: PoolClient, cursor: string | null, limit: number, expectedPolicyId: string): Promise<{cursor:string|null;complete:boolean;queued:number}> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 250) throw new Error("Invalid activity replay limit");
  const policy=await client.query<{current_revision_id:string}>("SELECT current_revision_id FROM node7_derivation_policy_heads WHERE policy_key='CONVERGENCE' FOR SHARE");
  if(policy.rows[0]?.current_revision_id!==expectedPolicyId) throw new Error("Activity replay policy changed");
  const eligible=await client.query<{entity_type:string;convergence_enabled:boolean}>("SELECT entity_type,convergence_enabled FROM node7_entity_capabilities ORDER BY entity_type FOR SHARE");
  const page=await client.query<PendingObservationRow>(`SELECT revision.id AS revision_id, revision.entity_type, revision.entity_key,
    revision.observed_time,revision.observed_date::text,revision.time_precision,$3::uuid AS policy_revision_id
    FROM entity_observation_revisions revision WHERE ${cursor===null?"$1::uuid IS NULL":"revision.id>$1::uuid"}
    ORDER BY revision.id LIMIT $2`,[cursor,limit,expectedPolicyId]);
  const types=new Set(eligible.rows.filter(row=>row.convergence_enabled).map(row=>row.entity_type));
  const queued=await enqueueActivityRows(client,page.rows.filter(row=>types.has(row.entity_type)),true);
  return {cursor:page.rows.at(-1)?.revision_id??cursor,complete:page.rows.length<limit,queued};
}

/** A single durable cursor per active policy and capability set. No history
 * scan after completion; durable events cover inserts behind the cursor. */
export async function reconcileActivityTransaction(client:PoolClient,limit:number):Promise<{queued:number;complete:boolean;generation:string}>{
  if(!Number.isInteger(limit)||limit<1||limit>250)throw new Error("Invalid activity reconciliation limit");
  const policyId=(await client.query<{current_revision_id:string}>("SELECT current_revision_id FROM node7_derivation_policy_heads WHERE policy_key='CONVERGENCE' FOR SHARE")).rows[0]?.current_revision_id;
  if(!policyId)return {queued:0,complete:false,generation:"0"};
  const caps=await client.query<{entity_type:string;convergence_enabled:boolean}>("SELECT entity_type,convergence_enabled FROM node7_entity_capabilities ORDER BY entity_type FOR SHARE");
  const signature=sha256(caps.rows);
  await client.query(`INSERT INTO entity_activity_reconciliation(singleton,policy_revision_id,capability_sha256) VALUES(true,$1,$2) ON CONFLICT(singleton) DO NOTHING`,[policyId,signature]);
  const state=(await client.query<{policy_revision_id:string;capability_sha256:string;cursor_revision_id:string|null;complete:boolean;generation:string}>(`SELECT policy_revision_id,capability_sha256,cursor_revision_id,complete,generation::text FROM entity_activity_reconciliation WHERE singleton FOR UPDATE`)).rows[0];
  if(!state)throw new Error("Missing activity reconciliation state");
  const changed=state.policy_revision_id!==policyId||state.capability_sha256!==signature;
  if(!changed&&state.complete)return {queued:0,complete:true,generation:state.generation};
  const page=await replayActivityPage(client,changed?null:state.cursor_revision_id,limit,policyId);
  const updated=await client.query<{generation:string}>(`UPDATE entity_activity_reconciliation SET policy_revision_id=$1,capability_sha256=$2,cursor_revision_id=$3,complete=$4,generation=generation+CASE WHEN $5 THEN 1 ELSE 0 END,updated_at=now() WHERE singleton RETURNING generation::text`,[policyId,signature,page.cursor,page.complete,changed]);
  return {queued:page.queued,complete:page.complete,generation:updated.rows[0]!.generation};
}
